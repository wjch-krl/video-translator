#!/usr/bin/env node

import { access } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";

import { Command } from "commander";

import { loadConfig } from "./config.js";
import { VideoDubber } from "./pipeline/video-dubber.js";
import { GoogleSpeechToTextProvider } from "./providers/google-speech-to-text.js";
import { GeminiTranslationProvider } from "./providers/gemini-translation.js";
import { GoogleTextToSpeechProvider } from "./providers/google-text-to-speech.js";
import { probeDurationMs } from "./media/probe.js";
import { copyFileEnsured } from "./util/fs.js";
import type { CostLineItem, RunCostSummary } from "./types.js";

const program = new Command();
const reportProgress = (message: string) => {
  console.log(`[progress] ${message}`);
};

program.name("video-translator").description("Translate and dub a video into a target language.");

program
  .command("dub")
  .argument("<input-video>", "path to the source video")
  .requiredOption("--to <bcp47>", "target language, e.g. pl-PL")
  .option("--out <output-video>", "optional extra copy path for the final video")
  .option("--from <bcp47>", "source language; omit or use auto for detection")
  .option("--keep-temp", "preserve extracted and synthesized intermediates", false)
  .option("--manifest <path>", "optional extra copy path for the manifest")
  .option("--original-volume <number>", "volume to keep for original audio under dubbing", parseFloat)
  .option("--dry-run", "stop after transcription/translation and manifest generation", false)
  .action(async (inputVideo, options) => {
    await ensureReadableFile(inputVideo);
    reportProgress(`Loading config for ${inputVideo}.`);
    const config = await loadConfig(options.originalVolume);
    const workspaceDir = resolveWorkspaceDir(inputVideo);
    const workspaceOutputPath = path.join(workspaceDir, "result.mp4");
    const workspaceManifestPath = path.join(workspaceDir, "manifest.json");
    const costCollector = createCostCollector();

    const dubber = new VideoDubber({
      speechToTextProvider: new GoogleSpeechToTextProvider({
        project: config.googleCloudProject,
        location: config.googleCloudLocation,
        recognizer: config.googleSpeechRecognizer,
        model: config.googleSpeechModel,
        costRecorder: costCollector.recordCost,
        progressReporter: reportProgress,
      }),
      translationProvider: new GeminiTranslationProvider({
        apiKey: config.geminiApiKey,
        model: config.geminiModel,
        costRecorder: costCollector.recordCost,
        progressReporter: reportProgress,
      }),
      speechSynthesisProvider: new GoogleTextToSpeechProvider({
        costRecorder: costCollector.recordCost,
        probeDurationMs,
      }),
      getCostSummary: costCollector.getSummary,
      progressReporter: reportProgress,
    });

    const manifest = await dubber.dub({
      inputVideoPath: inputVideo,
      outputVideoPath: workspaceOutputPath,
      targetLanguage: options.to,
      sourceLanguage:
        options.from === undefined || options.from === "auto" ? undefined : options.from,
      manifestPath: workspaceManifestPath,
      workspaceDir,
      keepTemp: options.keepTemp,
      originalVolume: options.originalVolume ?? config.originalVolume,
      dryRun: options.dryRun,
    });

    if (options.out && path.resolve(options.out) !== workspaceOutputPath) {
      await copyFileEnsured(workspaceOutputPath, path.resolve(options.out));
      reportProgress(`Copied final video to ${path.resolve(options.out)}.`);
    }

    if (options.manifest && path.resolve(options.manifest) !== workspaceManifestPath) {
      await copyFileEnsured(workspaceManifestPath, path.resolve(options.manifest));
      reportProgress(`Copied manifest to ${path.resolve(options.manifest)}.`);
    }

    reportProgress("Dub completed.");
    reportProgress(
      `Estimated run cost: $${(manifest.costSummary?.estimatedTotalUsd ?? 0).toFixed(4)}.`,
    );
    console.log(JSON.stringify(manifest, null, 2));
  });

program.parseAsync(process.argv).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

async function ensureReadableFile(filePath: string): Promise<void> {
  await access(filePath, constants.R_OK);
}

function resolveWorkspaceDir(inputVideoPath: string): string {
  const resolvedInputPath = path.resolve(inputVideoPath);
  return path.join(
    path.dirname(resolvedInputPath),
    path.basename(resolvedInputPath, path.extname(resolvedInputPath)),
  );
}

function createCostCollector(): {
  getSummary: () => RunCostSummary;
  recordCost: (lineItem: CostLineItem) => void;
} {
  const lineItems = new Map<string, CostLineItem>();

  return {
    recordCost(lineItem) {
      const key = [
        lineItem.service,
        lineItem.model,
        lineItem.operation,
        lineItem.unit,
        lineItem.unitPriceUsd,
      ].join("|");
      const existing = lineItems.get(key);
      if (existing) {
        existing.quantity += lineItem.quantity;
        existing.estimatedCostUsd += lineItem.estimatedCostUsd;
        return;
      }

      lineItems.set(key, { ...lineItem });
    },
    getSummary() {
      const items = [...lineItems.values()].sort((left, right) =>
        left.service.localeCompare(right.service),
      );
      return {
        currency: "USD",
        estimatedTotalUsd: items.reduce((sum, item) => sum + item.estimatedCostUsd, 0),
        lineItems: items,
      };
    },
  };
}
