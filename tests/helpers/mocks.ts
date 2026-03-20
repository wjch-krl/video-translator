import path from "node:path";
import { writeFile } from "node:fs/promises";

import type {
  SpeechSynthesisProvider,
  SpeechToTextProvider,
  SynthesizedClip,
  TranscriptSegment,
  TranslatedSegment,
  TranslationContext,
  TranslationProvider,
  VoiceProfile,
} from "../../src/types.js";
import type { MediaAdapter } from "../../src/pipeline/video-dubber.js";
import { ensureDir } from "../../src/util/fs.js";

export class MockSpeechToTextProvider implements SpeechToTextProvider {
  constructor(private readonly segments: TranscriptSegment[], private readonly sourceLanguage = "en-US") {}

  async transcribe(): Promise<{ sourceLanguage: string; segments: TranscriptSegment[] }> {
    return {
      sourceLanguage: this.sourceLanguage,
      segments: this.segments,
    };
  }
}

export class MockTranslationProvider implements TranslationProvider {
  public readonly calls: TranslationContext[] = [];

  constructor(
    private readonly translator: (
      segments: TranscriptSegment[],
      context: TranslationContext,
    ) => TranslatedSegment[],
  ) {}

  async translate(
    segments: TranscriptSegment[],
    _targetLanguage: string,
    context: TranslationContext,
  ): Promise<TranslatedSegment[]> {
    this.calls.push(context);
    return this.translator(segments, context);
  }
}

export class MockSpeechSynthesisProvider implements SpeechSynthesisProvider {
  public readonly durations = new Map<string, number>();

  constructor(
    private readonly durationForText: (text: string) => number,
  ) {}

  async synthesize(
    segment: TranscriptSegment,
    translation: TranslatedSegment,
    voiceProfile: VoiceProfile,
    options: { outputDir: string },
  ): Promise<SynthesizedClip> {
    await ensureDir(options.outputDir);
    const audioPath = path.join(options.outputDir, `${segment.id}.wav`);
    await writeFile(audioPath, translation.translatedText);
    const actualDurationMs = this.durationForText(translation.translatedText);
    this.durations.set(audioPath, actualDurationMs);

    return {
      segmentId: segment.id,
      audioPath,
      actualDurationMs,
      speakingRate: voiceProfile.speakingRate,
      voiceName: voiceProfile.voiceName,
    };
  }
}

export class MockMediaAdapter implements MediaAdapter {
  public readonly mixedOutputs: Array<{
    synthesizedClips: Array<{ audioPath: string; startMs: number }>;
    duckingWindows: Array<{ startMs: number; endMs: number }>;
    outputAudioPath: string;
  }> = [];

  public readonly muxOutputs: string[] = [];

  constructor(private readonly audioDurations = new Map<string, number>()) {}

  async ensureDependencies(): Promise<void> {}

  async extractMonoAudio(_inputVideoPath: string, outputDir: string): Promise<string> {
    await ensureDir(outputDir);
    const audioPath = path.join(outputDir, "source.wav");
    await writeFile(audioPath, "audio");
    this.audioDurations.set(audioPath, 1000);
    return audioPath;
  }

  async probeDurationMs(filePath: string): Promise<number> {
    return this.audioDurations.get(filePath) ?? 1000;
  }

  async changeAudioTempo(
    _inputAudioPath: string,
    outputAudioPath: string,
    speedMultiplier: number,
  ): Promise<void> {
    await writeFile(outputAudioPath, "tempo");
    const currentDuration = this.audioDurations.get(_inputAudioPath) ?? 1000;
    this.audioDurations.set(outputAudioPath, Math.round(currentDuration / speedMultiplier));
  }

  async mixDubbedAudio(params: {
    originalAudioPath: string;
    synthesizedClips: Array<{ audioPath: string; startMs: number }>;
    duckingWindows: Array<{ startMs: number; endMs: number }>;
    outputAudioPath: string;
    originalVolume: number;
  }): Promise<void> {
    await writeFile(params.outputAudioPath, "mixed");
    this.mixedOutputs.push({
      synthesizedClips: params.synthesizedClips,
      duckingWindows: params.duckingWindows,
      outputAudioPath: params.outputAudioPath,
    });
    this.audioDurations.set(params.outputAudioPath, 2000);
  }

  async muxVideoWithAudio(params: {
    inputVideoPath: string;
    mixedAudioPath: string;
    outputVideoPath: string;
  }): Promise<void> {
    await writeFile(params.outputVideoPath, "video");
    this.muxOutputs.push(params.outputVideoPath);
  }
}

export function makeTranscriptSegment(overrides: Partial<TranscriptSegment> = {}): TranscriptSegment {
  return {
    id: "segment-1",
    speakerId: "speaker-1",
    startMs: 0,
    endMs: 1000,
    sourceText: "Hello there.",
    languageCode: "en-US",
    confidence: 0.98,
    words: [
      {
        text: "Hello",
        startMs: 0,
        endMs: 400,
        speakerId: "speaker-1",
      },
      {
        text: "there.",
        startMs: 450,
        endMs: 900,
        speakerId: "speaker-1",
      },
    ],
    ...overrides,
  };
}
