import path from "node:path";

import type {
  DubArtifacts,
  DubManifest,
  DubbedSegment,
  ProgressReporter,
  RunCostSummary,
  SpeechSynthesisProvider,
  SpeechToTextProvider,
  TranscriptSegment,
  TranscriptionResult,
  TranslatedSegment,
  TranslationProvider,
  VoiceProfile,
} from "../types.js";
import { PipelineError } from "../errors.js";
import {
  changeAudioTempo,
  extractMonoAudio,
  mixDubbedAudio,
  muxVideoWithAudio,
} from "../media/ffmpeg.js";
import { buildDuckingWindows } from "../media/timeline.js";
import { writeManifest } from "../manifest.js";
import { decideFitStrategy } from "../fit/policy.js";
import { regroupTranscript } from "../segmentation/regroup.js";
import { assignVoices } from "../voices/assign.js";
import {
  cleanupDir,
  createTempDir,
  ensureDir,
  pathExists,
  readJsonFileIfExists,
  writeJsonFile,
} from "../util/fs.js";
import { ensureCommandExists } from "../util/command.js";
import { probeDurationMs } from "../media/probe.js";

export interface DubJobOptions {
  inputVideoPath: string;
  outputVideoPath: string;
  targetLanguage: string;
  sourceLanguage?: string;
  manifestPath?: string;
  workspaceDir?: string;
  keepTemp?: boolean;
  originalVolume: number;
  dryRun?: boolean;
}

export interface MediaAdapter {
  ensureDependencies(): Promise<void>;
  extractMonoAudio(inputVideoPath: string, outputDir: string): Promise<string>;
  probeDurationMs(filePath: string): Promise<number>;
  changeAudioTempo(
    inputAudioPath: string,
    outputAudioPath: string,
    speedMultiplier: number,
  ): Promise<void>;
  mixDubbedAudio(params: {
    originalAudioPath: string;
    synthesizedClips: Array<{ audioPath: string; startMs: number }>;
    duckingWindows: Array<{ startMs: number; endMs: number }>;
    outputAudioPath: string;
    originalVolume: number;
  }): Promise<void>;
  muxVideoWithAudio(params: {
    inputVideoPath: string;
    mixedAudioPath: string;
    outputVideoPath: string;
  }): Promise<void>;
}

export const ffmpegMediaAdapter: MediaAdapter = {
  async ensureDependencies() {
    await Promise.all([ensureCommandExists("ffmpeg"), ensureCommandExists("ffprobe")]);
  },
  extractMonoAudio,
  probeDurationMs,
  changeAudioTempo,
  mixDubbedAudio,
  muxVideoWithAudio,
};

const MAX_TEMPO_FIT_MULTIPLIER = 1.5;
const MAX_SHORT_SEGMENT_TEMPO_FIT_MULTIPLIER = 2.25;
const MAX_INTERJECTION_TEMPO_FIT_MULTIPLIER = 12;
const MAX_LAST_CHANCE_TEMPO_FIT_MULTIPLIER = 30;
const MICRO_SEGMENT_THRESHOLD_MS = 120;
const SHORT_INTERJECTION_THRESHOLD_MS = 200;
const SHORT_SEGMENT_THRESHOLD_MS = 1000;
const FALLBACK_SEGMENT_DURATION_MS = 300;
const TRANSLATION_CHECKPOINT_BATCH_SIZE = 150;
const SILENCE_FIT_TOLERANCE_MS = 25;

interface VideoDubberDependencies {
  speechToTextProvider: SpeechToTextProvider;
  translationProvider: TranslationProvider;
  speechSynthesisProvider: SpeechSynthesisProvider;
  mediaAdapter?: MediaAdapter;
  createTempDir?: (prefix: string) => Promise<string>;
  cleanupDir?: (dirPath: string) => Promise<void>;
  getCostSummary?: () => RunCostSummary;
  now?: () => Date;
  progressReporter?: ProgressReporter;
}

interface TranslationCache {
  sourceLanguage: string;
  targetLanguage: string;
  segments: TranslatedSegment[];
}

export class VideoDubber {
  private readonly mediaAdapter: MediaAdapter;
  private readonly createTempDirFn: (prefix: string) => Promise<string>;
  private readonly cleanupDirFn: (dirPath: string) => Promise<void>;
  private readonly getCostSummary: (() => RunCostSummary) | undefined;
  private readonly nowFn: () => Date;
  private readonly progressReporter: ProgressReporter | undefined;

  constructor(private readonly dependencies: VideoDubberDependencies) {
    this.mediaAdapter = dependencies.mediaAdapter ?? ffmpegMediaAdapter;
    this.createTempDirFn = dependencies.createTempDir ?? createTempDir;
    this.cleanupDirFn = dependencies.cleanupDir ?? cleanupDir;
    this.getCostSummary = dependencies.getCostSummary;
    this.nowFn = dependencies.now ?? (() => new Date());
    this.progressReporter = dependencies.progressReporter;
  }

  async dub(options: DubJobOptions): Promise<DubManifest> {
    this.progressReporter?.("Checking ffmpeg dependencies.");
    await this.mediaAdapter.ensureDependencies();
    await ensureDir(path.dirname(options.outputVideoPath));

    const persistentWorkspace = options.workspaceDir !== undefined;
    const workDir = options.workspaceDir ?? (await this.createTempDirFn("video-translator"));
    await ensureDir(workDir);
    this.progressReporter?.(
      persistentWorkspace
        ? `Using workspace directory ${workDir}.`
        : `Created working directory ${workDir}.`,
    );

    const synthesizedDir = path.join(workDir, "synthesized");
    const extractedAudioPath = path.join(workDir, "source-audio.wav");
    const transcriptPath = path.join(workDir, "transcript.json");
    const translationsPath = path.join(workDir, "translations.json");
    const segmentsStatePath = path.join(workDir, "segments.json");
    const defaultManifestPath = options.manifestPath ?? path.join(workDir, "manifest.json");
    const mixedAudioPath = path.join(workDir, "dubbed-track.wav");

    const artifacts: DubArtifacts = {
      workspaceDir: workDir,
      extractedAudioPath,
      transcriptPath,
      translationsPath,
      segmentsStatePath,
      manifestPath: defaultManifestPath,
      synthesizedClipPaths: [],
      outputVideoPath: options.outputVideoPath,
      ...(options.dryRun ? {} : { mixedAudioPath }),
    };

    try {
      if (await pathExists(extractedAudioPath)) {
        this.progressReporter?.("Reusing extracted mono audio track.");
      } else {
        this.progressReporter?.("Extracting mono audio track.");
        await this.mediaAdapter.extractMonoAudio(options.inputVideoPath, workDir);
      }

      const cachedTranscript = await readJsonFileIfExists<TranscriptionResult>(transcriptPath);
      const transcription =
        cachedTranscript ??
        (await (async () => {
          this.progressReporter?.("Starting transcription.");
          return this.dependencies.speechToTextProvider.transcribe(
            artifacts.extractedAudioPath,
            options.sourceLanguage,
          );
        })());
      const regroupedSegments =
        cachedTranscript?.segments ?? regroupTranscript(transcription.segments);

      if (cachedTranscript) {
        this.progressReporter?.(
          `Reusing transcript with ${regroupedSegments.length} regrouped segments.`,
        );
      } else {
        this.progressReporter?.(
          `Transcription produced ${regroupedSegments.length} regrouped segments.`,
        );
        await writeJsonFile(transcriptPath, {
          sourceLanguage: transcription.sourceLanguage,
          segments: regroupedSegments,
        });
      }

      const cachedTranslations = await readJsonFileIfExists<TranslationCache>(translationsPath);
      const cachedTranslationById = new Map<string, TranslatedSegment>();
      const canReuseCachedTranslations =
        cachedTranslations !== null &&
        cachedTranslations.sourceLanguage === transcription.sourceLanguage &&
        cachedTranslations.targetLanguage === options.targetLanguage;

      if (canReuseCachedTranslations) {
        const expectedIds = new Set(regroupedSegments.map((segment) => segment.id));
        for (const segment of cachedTranslations.segments) {
          if (expectedIds.has(segment.id)) {
            cachedTranslationById.set(segment.id, segment);
          }
        }
      }

      const remainingSegments = regroupedSegments.filter(
        (segment) => !cachedTranslationById.has(segment.id),
      );

      if (remainingSegments.length === 0) {
        this.progressReporter?.(
          `Reusing ${cachedTranslationById.size} translated segment${cachedTranslationById.size === 1 ? "" : "s"}.`,
        );
      } else {
        this.progressReporter?.(
          cachedTranslationById.size === 0
            ? "Starting translation pass."
            : `Reusing ${cachedTranslationById.size} translated segment${cachedTranslationById.size === 1 ? "" : "s"} and translating the remaining ${remainingSegments.length}.`,
        );

        for (const batch of chunkItems(
          remainingSegments,
          TRANSLATION_CHECKPOINT_BATCH_SIZE,
        )) {
          const translatedBatch = await this.dependencies.translationProvider.translate(
            batch,
            options.targetLanguage,
            {
              sourceLanguage: transcription.sourceLanguage,
              targetLanguage: options.targetLanguage,
              mode: "normal",
            },
          );

          for (const translatedSegment of translatedBatch) {
            cachedTranslationById.set(translatedSegment.id, translatedSegment);
          }

          await writeJsonFile(translationsPath, {
            sourceLanguage: transcription.sourceLanguage,
            targetLanguage: options.targetLanguage,
            segments: regroupedSegments
              .filter((segment) => cachedTranslationById.has(segment.id))
              .map((segment) => cachedTranslationById.get(segment.id) as TranslatedSegment),
          } satisfies TranslationCache);
        }
      }

      const translations = regroupedSegments.map((segment) => {
        const translated = cachedTranslationById.get(segment.id);
        if (!translated) {
          throw new PipelineError(
            `Missing translation for ${segment.id} after translation pass.`,
          );
        }

        return translated;
      });

      if (remainingSegments.length > 0) {
        await writeJsonFile(translationsPath, {
          sourceLanguage: transcription.sourceLanguage,
          targetLanguage: options.targetLanguage,
          segments: translations,
        } satisfies TranslationCache);
      }

      const voiceMap = assignVoices(regroupedSegments, options.targetLanguage);
      this.progressReporter?.(
        `Assigned voices for ${Object.keys(voiceMap).length} speaker${Object.keys(voiceMap).length === 1 ? "" : "s"}.`,
      );

      const segments = await this.buildDubbedSegments({
        regroupedSegments,
        translations,
        voiceMap,
        synthesizedDir,
        targetLanguage: options.targetLanguage,
        sourceLanguage: transcription.sourceLanguage,
        dryRun: options.dryRun ?? false,
        artifacts,
        segmentsStatePath,
      });

      if (!options.dryRun) {
        if (await pathExists(mixedAudioPath)) {
          this.progressReporter?.("Reusing mixed dubbed audio.");
        } else {
          this.progressReporter?.("Mixing dubbed audio.");
          await this.mediaAdapter.mixDubbedAudio({
            originalAudioPath: artifacts.extractedAudioPath,
            synthesizedClips: segments
              .filter(
                (
                  segment,
                ): segment is DubbedSegment & {
                  synthesizedClip: NonNullable<DubbedSegment["synthesizedClip"]>;
                } => segment.synthesizedClip !== undefined,
              )
              .map((segment) => ({
                audioPath: segment.synthesizedClip.audioPath,
                startMs: segment.transcript.startMs,
              })),
            duckingWindows: buildDuckingWindows(segments),
            outputAudioPath: mixedAudioPath,
            originalVolume: options.originalVolume,
          });
        }

        if (await pathExists(options.outputVideoPath)) {
          this.progressReporter?.("Reusing final video output.");
        } else {
          this.progressReporter?.("Muxing final video.");
          await this.mediaAdapter.muxVideoWithAudio({
            inputVideoPath: options.inputVideoPath,
            mixedAudioPath,
            outputVideoPath: options.outputVideoPath,
          });
        }
      }

      const manifest: DubManifest = {
        inputVideoPath: options.inputVideoPath,
        outputVideoPath: options.outputVideoPath,
        sourceLanguage: transcription.sourceLanguage,
        targetLanguage: options.targetLanguage,
        createdAt: this.nowFn().toISOString(),
        segments,
        voiceMap,
        artifacts,
        ...(this.getCostSummary ? { costSummary: this.getCostSummary() } : {}),
        warnings: options.dryRun
          ? ["Dry run mode skips synthesis, mixing, and output video generation."]
          : [],
      };

      this.progressReporter?.("Writing manifest.");
      await writeManifest(defaultManifestPath, manifest);
      if (manifest.costSummary) {
        this.progressReporter?.(
          `Estimated run cost so far: $${manifest.costSummary.estimatedTotalUsd.toFixed(4)}.`,
        );
      }
      return manifest;
    } finally {
      if (!persistentWorkspace && !options.keepTemp) {
        this.progressReporter?.(`Cleaning up ${workDir}.`);
        await this.cleanupDirFn(workDir);
      }
    }
  }

  private async buildDubbedSegments(params: {
    regroupedSegments: TranscriptSegment[];
    translations: TranslatedSegment[];
    voiceMap: Record<string, VoiceProfile>;
    synthesizedDir: string;
    targetLanguage: string;
    sourceLanguage: string;
    dryRun: boolean;
    artifacts: DubArtifacts;
    segmentsStatePath: string;
  }): Promise<DubbedSegment[]> {
    const segments: DubbedSegment[] = [];
    const cachedSegments = await readJsonFileIfExists<DubbedSegment[]>(params.segmentsStatePath);
    const cachedSegmentsById = new Map(
      (cachedSegments ?? []).map((segment) => [segment.transcript.id, segment]),
    );

    for (let index = 0; index < params.regroupedSegments.length; index += 1) {
      const rawTranscript = params.regroupedSegments[index]!;
      const nextSegment = this.findNextChronologicalSegment(
        params.regroupedSegments,
        rawTranscript,
      );
      const transcript = this.resolveTranscriptTiming(rawTranscript, nextSegment);
      this.progressReporter?.(
        `Processing segment ${index + 1}/${params.regroupedSegments.length} (${transcript.id}).`,
      );

      let translation = params.translations[index];
      if (!translation) {
        throw new PipelineError(`Missing translation for segment ${transcript.id}`);
      }

      const voiceProfile = params.voiceMap[transcript.speakerId];
      if (!voiceProfile) {
        throw new PipelineError(`Missing voice profile for ${transcript.speakerId}`);
      }

      const cachedSegment = cachedSegmentsById.get(transcript.id);
      if (cachedSegment && (await this.canReuseSegment(cachedSegment, transcript, params.dryRun))) {
        const hydratedSegment = {
          ...cachedSegment,
          transcript,
        };
        segments.push(hydratedSegment);
        if (hydratedSegment.synthesizedClip) {
          params.artifacts.synthesizedClipPaths.push(hydratedSegment.synthesizedClip.audioPath);
        }
        this.progressReporter?.(
          `Reused cached segment ${index + 1}/${params.regroupedSegments.length}.`,
        );
        continue;
      }

      if (params.dryRun) {
        const decision = decideFitStrategy(
          transcript,
          translation,
          nextSegment,
        );
        translation = {
          ...translation,
          fitStrategy: decision.fitStrategy,
        };

        segments.push({
          transcript,
          translation,
          voiceProfile,
        });
        await writeJsonFile(params.segmentsStatePath, segments);
        this.progressReporter?.(
          `Prepared dry-run segment ${index + 1}/${params.regroupedSegments.length}.`,
        );
        continue;
      }

      const fitted = await this.synthesizeFittingSegment({
        transcript,
        translation,
        ...(nextSegment ? { nextSegment } : {}),
        voiceProfile,
        synthesizedDir: params.synthesizedDir,
        targetLanguage: params.targetLanguage,
        sourceLanguage: params.sourceLanguage,
      });
      params.artifacts.synthesizedClipPaths.push(fitted.clip.audioPath);

      segments.push({
        transcript,
        translation: fitted.translation,
        voiceProfile,
        synthesizedClip: fitted.clip,
      });
      await writeJsonFile(params.segmentsStatePath, segments);
      this.progressReporter?.(
        `Finished segment ${index + 1}/${params.regroupedSegments.length}.`,
      );
    }

    return segments;
  }

  private async synthesizeFittingSegment(params: {
    transcript: TranscriptSegment;
    translation: TranslatedSegment;
    nextSegment?: TranscriptSegment;
    voiceProfile: VoiceProfile;
    synthesizedDir: string;
    targetLanguage: string;
    sourceLanguage: string;
  }): Promise<{ translation: TranslatedSegment; clip: NonNullable<DubbedSegment["synthesizedClip"]> }> {
    const synthesisOptions = { outputDir: params.synthesizedDir };
    let translation = params.translation;
    let clip = await this.dependencies.speechSynthesisProvider.synthesize(
      params.transcript,
      translation,
      params.voiceProfile,
      synthesisOptions,
    );
    let decision = decideFitStrategy(
      params.transcript,
      { ...translation, targetDurationMs: clip.actualDurationMs },
      params.nextSegment,
    );

    if (decision.fitStrategy === "condense") {
      const rescued = await this.tryTempoRescue({
        transcript: params.transcript,
        translation,
        clip,
        ...(params.nextSegment ? { nextSegment: params.nextSegment } : {}),
        synthesizedDir: params.synthesizedDir,
      });
      clip = rescued.clip;
      decision = rescued.decision;
    }

    if (decision.fitStrategy === "condense") {
      this.progressReporter?.(`Condensing ${params.transcript.id} to fit its slot.`);
      const [condensed] = await this.dependencies.translationProvider.translate(
        [params.transcript],
        params.targetLanguage,
        {
          sourceLanguage: params.sourceLanguage,
          targetLanguage: params.targetLanguage,
          mode: "condense",
        },
      );

      if (condensed) {
        translation = condensed;
        clip = await this.dependencies.speechSynthesisProvider.synthesize(
          params.transcript,
          translation,
          params.voiceProfile,
          synthesisOptions,
        );
        decision = decideFitStrategy(
          params.transcript,
          { ...translation, targetDurationMs: clip.actualDurationMs },
          params.nextSegment,
        );
      }
    }

    if (decision.fitStrategy === "pace-up" && decision.speakingRate > 1) {
      this.progressReporter?.(
        `Tempo-adjusting ${params.transcript.id} to ${decision.speakingRate.toFixed(3)}x.`,
      );
      clip = await this.applyTempoAdjustment(
        clip,
        params.synthesizedDir,
        params.transcript.id,
        decision.speakingRate,
      );
      decision = decideFitStrategy(
        params.transcript,
        { ...translation, targetDurationMs: clip.actualDurationMs },
        params.nextSegment,
      );
    }

    if (decision.fitStrategy === "condense") {
      const rescued = await this.tryTempoRescue({
        transcript: params.transcript,
        translation,
        clip,
        ...(params.nextSegment ? { nextSegment: params.nextSegment } : {}),
        synthesizedDir: params.synthesizedDir,
      });
      clip = rescued.clip;
      decision = rescued.decision;
    }

    if (decision.fitStrategy === "condense") {
      const rescued = await this.tryLastChanceTempoFit({
        transcript: params.transcript,
        translation,
        clip,
        ...(params.nextSegment ? { nextSegment: params.nextSegment } : {}),
        synthesizedDir: params.synthesizedDir,
      });
      clip = rescued.clip;
      decision = rescued.decision;
    }

    if (decision.fitStrategy === "condense") {
      throw new PipelineError(
        `Segment ${params.transcript.id} still exceeds the available slot after condensation.`,
      );
    }

    return {
      translation: {
        ...translation,
        fitStrategy: decision.fitStrategy,
        targetDurationMs: clip.actualDurationMs,
      },
      clip,
    };
  }

  private async tryTempoRescue(params: {
    transcript: TranscriptSegment;
    translation: TranslatedSegment;
    clip: NonNullable<DubbedSegment["synthesizedClip"]>;
    nextSegment?: TranscriptSegment;
    synthesizedDir: string;
  }): Promise<{
    clip: NonNullable<DubbedSegment["synthesizedClip"]>;
    decision: ReturnType<typeof decideFitStrategy>;
  }> {
    let clip = params.clip;
    let decision = decideFitStrategy(
      params.transcript,
      { ...params.translation, targetDurationMs: clip.actualDurationMs },
      params.nextSegment,
    );

    if (decision.fitStrategy !== "condense") {
      return {
        clip,
        decision,
      };
    }

    const slotDurationMs = params.transcript.endMs - params.transcript.startMs;
    const silenceGapMs = params.nextSegment
      ? Math.max(0, params.nextSegment.startMs - params.transcript.endMs)
      : 300;
    const maxTempoFitMultiplier =
      this.qualifiesForInterjectionTempoCap(slotDurationMs, params.translation.translatedText)
        ? MAX_INTERJECTION_TEMPO_FIT_MULTIPLIER
        : slotDurationMs <= SHORT_SEGMENT_THRESHOLD_MS
        ? MAX_SHORT_SEGMENT_TEMPO_FIT_MULTIPLIER
        : MAX_TEMPO_FIT_MULTIPLIER;

    const spillDurationMs = slotDurationMs + silenceGapMs;
    const requiredSpillRate = Number((clip.actualDurationMs / spillDurationMs).toFixed(3));
    if (
      silenceGapMs > 0 &&
      requiredSpillRate > 1 &&
      requiredSpillRate <= maxTempoFitMultiplier
    ) {
      this.progressReporter?.(
        `Applying spill rescue to ${params.transcript.id} at ${requiredSpillRate.toFixed(3)}x.`,
      );
      clip = await this.applyTempoAdjustment(
        clip,
        params.synthesizedDir,
        params.transcript.id,
        requiredSpillRate,
      );
      decision = decideFitStrategy(
        params.transcript,
        { ...params.translation, targetDurationMs: clip.actualDurationMs },
        params.nextSegment,
      );
    }

    if (decision.fitStrategy === "condense") {
      const requiredSpeakingRate = Number((clip.actualDurationMs / slotDurationMs).toFixed(3));
      if (requiredSpeakingRate > 1 && requiredSpeakingRate <= maxTempoFitMultiplier) {
        this.progressReporter?.(
          `Applying final tempo rescue to ${params.transcript.id} at ${requiredSpeakingRate.toFixed(3)}x.`,
        );
        clip = await this.applyTempoAdjustment(
          clip,
          params.synthesizedDir,
          params.transcript.id,
          requiredSpeakingRate,
        );
        decision = decideFitStrategy(
          params.transcript,
          { ...params.translation, targetDurationMs: clip.actualDurationMs },
          params.nextSegment,
        );
      }
    }

    return {
      clip,
      decision,
    };
  }

  private async tryLastChanceTempoFit(params: {
    transcript: TranscriptSegment;
    translation: TranslatedSegment;
    clip: NonNullable<DubbedSegment["synthesizedClip"]>;
    nextSegment?: TranscriptSegment;
    synthesizedDir: string;
  }): Promise<{
    clip: NonNullable<DubbedSegment["synthesizedClip"]>;
    decision: ReturnType<typeof decideFitStrategy>;
  }> {
    let clip = params.clip;
    let decision = decideFitStrategy(
      params.transcript,
      { ...params.translation, targetDurationMs: clip.actualDurationMs },
      params.nextSegment,
    );

    if (decision.fitStrategy !== "condense") {
      return {
        clip,
        decision,
      };
    }

    const slotDurationMs = params.transcript.endMs - params.transcript.startMs;
    const silenceGapMs = params.nextSegment
      ? Math.max(0, params.nextSegment.startMs - params.transcript.endMs)
      : 300;
    const maximumAllowedDurationMs = slotDurationMs + silenceGapMs;
    if (clip.actualDurationMs <= maximumAllowedDurationMs + SILENCE_FIT_TOLERANCE_MS) {
      return {
        clip,
        decision: {
          fitStrategy:
            clip.actualDurationMs <= slotDurationMs + SILENCE_FIT_TOLERANCE_MS
              ? "preserve"
              : "spill-into-silence",
          speakingRate: clip.speakingRate,
          overflowMs: Math.max(0, clip.actualDurationMs - slotDurationMs),
        },
      };
    }

    const requiredSpeakingRate = Number(
      (clip.actualDurationMs / maximumAllowedDurationMs).toFixed(3),
    );

    if (
      requiredSpeakingRate > 1 &&
      requiredSpeakingRate <= MAX_LAST_CHANCE_TEMPO_FIT_MULTIPLIER
    ) {
      this.progressReporter?.(
        `Applying last-chance tempo fit to ${params.transcript.id} at ${requiredSpeakingRate.toFixed(3)}x.`,
      );
      clip = await this.applyTempoAdjustment(
        clip,
        params.synthesizedDir,
        params.transcript.id,
        requiredSpeakingRate,
      );
      decision = decideFitStrategy(
        params.transcript,
        { ...params.translation, targetDurationMs: clip.actualDurationMs },
        params.nextSegment,
      );
    }

    return {
      clip,
      decision,
    };
  }

  private async applyTempoAdjustment(
    clip: NonNullable<DubbedSegment["synthesizedClip"]>,
    synthesizedDir: string,
    segmentId: string,
    speakingRate: number,
  ): Promise<NonNullable<DubbedSegment["synthesizedClip"]>> {
    const currentBaseName = path.parse(clip.audioPath).name;
    const tempoPass = this.getNextTempoPass(segmentId, currentBaseName);
    const tempoAdjustedPath = path.join(
      synthesizedDir,
      `${segmentId}-tempo-${tempoPass}.wav`,
    );
    await this.mediaAdapter.changeAudioTempo(
      clip.audioPath,
      tempoAdjustedPath,
      speakingRate,
    );

    return {
      ...clip,
      audioPath: tempoAdjustedPath,
      actualDurationMs: await this.mediaAdapter.probeDurationMs(tempoAdjustedPath),
      speakingRate,
    };
  }

  private getNextTempoPass(segmentId: string, currentBaseName: string): number {
    if (currentBaseName === segmentId) {
      return 1;
    }

    if (currentBaseName === `${segmentId}-tempo`) {
      return 2;
    }

    const match = currentBaseName.match(
      new RegExp(`^${segmentId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-tempo-(\\d+)$`),
    );
    if (!match) {
      return 1;
    }

    return Number.parseInt(match[1]!, 10) + 1;
  }

  private findNextChronologicalSegment(
    segments: TranscriptSegment[],
    transcript: TranscriptSegment,
  ): TranscriptSegment | undefined {
    return segments
      .filter(
        (candidate) =>
          candidate.id !== transcript.id && candidate.startMs > transcript.startMs,
      )
      .sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs)[0];
  }

  private resolveTranscriptTiming(
    transcript: TranscriptSegment,
    nextSegment?: TranscriptSegment,
  ): TranscriptSegment {
    if (transcript.endMs > transcript.startMs) {
      return transcript;
    }

    const fallbackEndMs =
      nextSegment !== undefined && nextSegment.startMs > transcript.startMs
        ? nextSegment.startMs
        : transcript.startMs + FALLBACK_SEGMENT_DURATION_MS;

    return {
      ...transcript,
      endMs: fallbackEndMs,
    };
  }

  private qualifiesForInterjectionTempoCap(
    slotDurationMs: number,
    translatedText: string,
  ): boolean {
    if (slotDurationMs <= MICRO_SEGMENT_THRESHOLD_MS) {
      return true;
    }

    if (slotDurationMs > SHORT_INTERJECTION_THRESHOLD_MS) {
      return false;
    }

    return translatedText.trim().split(/\s+/).length <= 2;
  }

  private async canReuseSegment(
    segment: DubbedSegment,
    transcript: TranscriptSegment,
    dryRun: boolean,
  ): Promise<boolean> {
    if (
      segment.transcript.id !== transcript.id ||
      segment.transcript.sourceText !== transcript.sourceText
    ) {
      return false;
    }

    if (dryRun) {
      return true;
    }

    if (!segment.synthesizedClip) {
      return false;
    }

    return pathExists(segment.synthesizedClip.audioPath);
  }
}

function chunkItems<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];

  for (let index = 0; index < items.length; index += size) {
    batches.push(items.slice(index, index + size));
  }

  return batches;
}
