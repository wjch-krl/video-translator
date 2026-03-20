import path from "node:path";

import { probeDurationMs } from "./probe.js";
import { ensureDir } from "../util/fs.js";
import { runCommand } from "../util/command.js";
import { msToSeconds } from "../util/time.js";

const DUBBED_AUDIO_GAIN = 1.5;

export async function extractMonoAudio(
  inputVideoPath: string,
  outputDir: string,
): Promise<string> {
  await ensureDir(outputDir);
  const audioPath = path.join(outputDir, "source-audio.wav");

  await runCommand("ffmpeg", [
    "-y",
    "-i",
    inputVideoPath,
    "-vn",
    "-ac",
    "1",
    "-ar",
    "16000",
    "-c:a",
    "pcm_s16le",
    audioPath,
  ]);

  return audioPath;
}

export async function splitAudioForRecognition(
  inputAudioPath: string,
  outputDir: string,
  chunkDurationMs: number,
): Promise<Array<{ audioPath: string; startMs: number; durationMs: number }>> {
  await ensureDir(outputDir);

  const totalDurationMs = await probeDurationMs(inputAudioPath);
  const chunks: Array<{ audioPath: string; startMs: number; durationMs: number }> = [];

  for (let startMs = 0, index = 0; startMs < totalDurationMs; startMs += chunkDurationMs, index += 1) {
    const chunkPath = path.join(outputDir, `recognition-${String(index + 1).padStart(3, "0")}.wav`);
    const durationMs = Math.min(chunkDurationMs, totalDurationMs - startMs);

    await runCommand("ffmpeg", [
      "-y",
      "-ss",
      msToSeconds(startMs),
      "-i",
      inputAudioPath,
      "-t",
      msToSeconds(durationMs),
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "pcm_s16le",
      chunkPath,
    ]);

    chunks.push({ audioPath: chunkPath, startMs, durationMs });
  }

  return chunks;
}

export async function mixDubbedAudio(params: {
  originalAudioPath: string;
  synthesizedClips: Array<{ audioPath: string; startMs: number }>;
  duckingWindows: Array<{ startMs: number; endMs: number }>;
  outputAudioPath: string;
  originalVolume: number;
}): Promise<void> {
  const {
    originalAudioPath,
    synthesizedClips,
    duckingWindows,
    outputAudioPath,
    originalVolume,
  } = params;

  if (synthesizedClips.length === 0) {
    await runCommand("ffmpeg", ["-y", "-i", originalAudioPath, outputAudioPath]);
    return;
  }

  const inputs = ["-i", originalAudioPath];
  const duckExpression =
    duckingWindows.length === 0
      ? "1"
      : `if(gt(${duckingWindows
          .map(
            (window) =>
              `between(t,${msToSeconds(window.startMs)},${msToSeconds(window.endMs)})`,
          )
          .join("+")},0),${originalVolume},1)`;
  const filterParts: string[] = [`[0:a]volume=${escapeFilterExpression(duckExpression)}[base]`];
  const mixInputs = ["[base]"];

  synthesizedClips.forEach((clip, index) => {
    inputs.push("-i", clip.audioPath);
    filterParts.push(
      `[${index + 1}:a]volume=${DUBBED_AUDIO_GAIN},adelay=${clip.startMs}|${clip.startMs}[dub${index}]`,
    );
    mixInputs.push(`[dub${index}]`);
  });

  filterParts.push(
    `${mixInputs.join("")}amix=inputs=${mixInputs.length}:normalize=0[mix]`,
  );

  await runCommand("ffmpeg", [
    "-y",
    ...inputs,
    "-filter_complex",
    filterParts.join(";"),
    "-map",
    "[mix]",
    outputAudioPath,
  ]);
}

function escapeFilterExpression(expression: string): string {
  return expression.replaceAll(",", "\\,");
}

export async function muxVideoWithAudio(params: {
  inputVideoPath: string;
  mixedAudioPath: string;
  outputVideoPath: string;
}): Promise<void> {
  await ensureDir(path.dirname(params.outputVideoPath));

  await runCommand("ffmpeg", [
    "-y",
    "-i",
    params.inputVideoPath,
    "-i",
    params.mixedAudioPath,
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-shortest",
    params.outputVideoPath,
  ]);
}

export async function changeAudioTempo(
  inputAudioPath: string,
  outputAudioPath: string,
  speedMultiplier: number,
): Promise<void> {
  await runCommand("ffmpeg", [
    "-y",
    "-i",
    inputAudioPath,
    "-filter:a",
    `atempo=${speedMultiplier.toFixed(3)}`,
    outputAudioPath,
  ]);
}
