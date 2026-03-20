import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { v2 as speech } from "@google-cloud/speech";

import { splitAudioForRecognition } from "../media/ffmpeg.js";
import { probeDurationMs } from "../media/probe.js";
import type {
  CostRecorder,
  ProgressReporter,
  SpeechToTextProvider,
  TranscriptSegment,
  TranscriptWord,
  TranscriptionResult,
} from "../types.js";

interface DurationShape {
  seconds?: number | string | null;
  nanos?: number | null;
}

interface SpeechWordShape {
  word?: string | null;
  startOffset?: DurationShape | null;
  endOffset?: DurationShape | null;
  confidence?: number | null;
  speakerLabel?: string | null;
}

interface SpeechAlternativeShape {
  transcript?: string | null;
  confidence?: number | null;
  words?: SpeechWordShape[] | null;
}

interface SpeechRecognitionResultShape {
  alternatives?: SpeechAlternativeShape[] | null;
  resultEndOffset?: DurationShape | null;
  languageCode?: string | null;
}

interface GoogleSpeechToTextProviderOptions {
  project: string;
  location: string;
  recognizer: string;
  model: string;
  client?: speech.SpeechClient;
  maxInlineBytes?: number;
  chunkDurationMs?: number;
  maxRecognizeDurationMs?: number;
  recognizeTimeoutMs?: number;
  maxRetries?: number;
  initialRetryDelayMs?: number;
  readAudioFile?: (audioPath: string) => Promise<Buffer>;
  getAudioSizeBytes?: (audioPath: string) => Promise<number>;
  getAudioDurationMs?: (audioPath: string) => Promise<number>;
  costRecorder?: CostRecorder;
  speechRecognitionPriceUsdPerMinute?: number;
  progressReporter?: ProgressReporter;
  sleep?: (delayMs: number) => Promise<void>;
  splitAudioForRecognition?: (
    audioPath: string,
    outputDir: string,
    chunkDurationMs: number,
  ) => Promise<Array<{ audioPath: string; startMs: number; durationMs: number }>>;
}

const DEFAULT_MAX_INLINE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_RECOGNIZE_DURATION_MS = 55 * 1000;
const DEFAULT_CHUNK_DURATION_MS = DEFAULT_MAX_RECOGNIZE_DURATION_MS;
const DEFAULT_SPEECH_RECOGNITION_PRICE_USD_PER_MINUTE = 0.016;
const DEFAULT_RECOGNIZE_TIMEOUT_MS = 90 * 1000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_INITIAL_RETRY_DELAY_MS = 2_000;
const MIN_FALLBACK_CHUNK_DURATION_MS = 15 * 1000;
const MAX_FALLBACK_CHUNK_DURATION_MS = 20 * 1000;

export class GoogleSpeechToTextProvider implements SpeechToTextProvider {
  private readonly client: speech.SpeechClient;
  private readonly maxInlineBytes: number;
  private readonly chunkDurationMs: number;
  private readonly maxRecognizeDurationMs: number;
  private readonly recognizeTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly initialRetryDelayMs: number;
  private readonly readAudioFile: (audioPath: string) => Promise<Buffer>;
  private readonly getAudioSizeBytes: (audioPath: string) => Promise<number>;
  private readonly getAudioDurationMs: (audioPath: string) => Promise<number>;
  private readonly costRecorder: CostRecorder | undefined;
  private readonly progressReporter: ProgressReporter | undefined;
  private readonly speechRecognitionPriceUsdPerMinute: number;
  private readonly sleep: (delayMs: number) => Promise<void>;
  private readonly splitAudioIntoChunks: (
    audioPath: string,
    outputDir: string,
    chunkDurationMs: number,
  ) => Promise<Array<{ audioPath: string; startMs: number; durationMs: number }>>;

  constructor(private readonly options: GoogleSpeechToTextProviderOptions) {
    this.client =
      options.client ??
      new speech.SpeechClient({
        projectId: options.project,
        ...(options.location === "global"
          ? {}
          : { apiEndpoint: `${options.location}-speech.googleapis.com` }),
      });
    this.maxInlineBytes = options.maxInlineBytes ?? DEFAULT_MAX_INLINE_BYTES;
    this.chunkDurationMs = options.chunkDurationMs ?? DEFAULT_CHUNK_DURATION_MS;
    this.maxRecognizeDurationMs =
      options.maxRecognizeDurationMs ?? DEFAULT_MAX_RECOGNIZE_DURATION_MS;
    this.recognizeTimeoutMs =
      options.recognizeTimeoutMs ?? DEFAULT_RECOGNIZE_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.initialRetryDelayMs =
      options.initialRetryDelayMs ?? DEFAULT_INITIAL_RETRY_DELAY_MS;
    this.readAudioFile = options.readAudioFile ?? readFile;
    this.getAudioSizeBytes =
      options.getAudioSizeBytes ??
      (async (audioPath) => (await stat(audioPath)).size);
    this.getAudioDurationMs = options.getAudioDurationMs ?? probeDurationMs;
    this.costRecorder = options.costRecorder;
    this.progressReporter = options.progressReporter;
    this.speechRecognitionPriceUsdPerMinute =
      options.speechRecognitionPriceUsdPerMinute ??
      DEFAULT_SPEECH_RECOGNITION_PRICE_USD_PER_MINUTE;
    this.sleep =
      options.sleep ??
      ((delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)));
    this.splitAudioIntoChunks =
      options.splitAudioForRecognition ?? splitAudioForRecognition;
  }

  async transcribe(
    audioPath: string,
    sourceLanguage?: string,
  ): Promise<TranscriptionResult> {
    const recognizerName = this.client.recognizerPath(
      this.options.project,
      this.options.location,
      this.options.recognizer,
    );
    const audioSizeBytes = await this.getAudioSizeBytes(audioPath);
    const audioDurationMs =
      audioSizeBytes > this.maxInlineBytes
        ? this.maxRecognizeDurationMs + 1
        : await this.getAudioDurationMs(audioPath);
    const chunkPlan =
      audioSizeBytes > this.maxInlineBytes ||
      audioDurationMs > this.maxRecognizeDurationMs
        ? await this.splitAudioIntoChunks(
            audioPath,
            path.join(path.dirname(audioPath), "recognition-chunks"),
            Math.min(this.chunkDurationMs, this.maxRecognizeDurationMs),
          )
        : [{ audioPath, startMs: 0, durationMs: audioDurationMs }];

    this.progressReporter?.(
      chunkPlan.length === 1
        ? "Transcribing audio in a single request."
        : `Transcribing audio in ${chunkPlan.length} chunks.`,
    );

    const results: SpeechRecognitionResultShape[] = [];
    let totalBillableSeconds = 0;
    for (const [index, chunk] of chunkPlan.entries()) {
      const transcription = await this.transcribeChunk({
        chunk,
        chunkLabel: `chunk ${index + 1}/${chunkPlan.length}`,
        recognizerName,
        ...(sourceLanguage ? { sourceLanguage } : {}),
      });

      results.push(...transcription.results);
      totalBillableSeconds += transcription.billableSeconds;
    }

    const estimatedCostUsd =
      (totalBillableSeconds / 60) * this.speechRecognitionPriceUsdPerMinute;
    this.costRecorder?.({
      service: "speech_to_text",
      model: this.options.model,
      operation: "transcription",
      unit: "audio_seconds",
      quantity: totalBillableSeconds,
      unitPriceUsd: this.speechRecognitionPriceUsdPerMinute / 60,
      estimatedCostUsd,
    });

    const segments = results
      .map((result, index) => this.mapSegment(result as SpeechRecognitionResultShape, index))
      .filter((segment): segment is TranscriptSegment => segment !== null);

    const sourceLanguageCode =
      this.pickDominantLanguage(results.map((result) => result.languageCode)) ??
      sourceLanguage ??
      "und";

    return {
      sourceLanguage: sourceLanguageCode,
      segments,
    };
  }

  private async recognizeWithRetry(
    request: Parameters<speech.SpeechClient["recognize"]>[0],
    chunkLabel: string,
  ) {
    let attempt = 0;
    let delayMs = this.initialRetryDelayMs;

    while (true) {
      try {
        return await this.client.recognize(request, {
          timeout: this.recognizeTimeoutMs,
          retry: null,
        });
      } catch (error) {
        if (attempt >= this.maxRetries || !isRetryableRecognitionError(error)) {
          throw error;
        }

        this.progressReporter?.(
          `Retrying ${chunkLabel} after transient speech recognition error; waiting ${(delayMs / 1000).toFixed(1)}s.`,
        );
        await this.sleep(delayMs);
        delayMs *= 2;
        attempt += 1;
      }
    }
  }

  private async transcribeChunk(params: {
    chunk: { audioPath: string; startMs: number; durationMs: number };
    chunkLabel: string;
    recognizerName: string;
    sourceLanguage?: string;
  }): Promise<{
    results: SpeechRecognitionResultShape[];
    billableSeconds: number;
  }> {
    const { chunk, chunkLabel, recognizerName, sourceLanguage } = params;

    this.progressReporter?.(
      `Transcribing ${chunkLabel} starting at ${formatMs(chunk.startMs)}.`,
    );

    const content = await this.readAudioFile(chunk.audioPath);

    try {
      const [response] = await this.recognizeWithRetry(
        {
          recognizer: recognizerName,
          content,
          config: {
            autoDecodingConfig: {},
            model: this.options.model,
            languageCodes: sourceLanguage ? [sourceLanguage] : ["auto"],
            features: {
              enableWordTimeOffsets: true,
              enableAutomaticPunctuation: true,
              diarizationConfig: {
                minSpeakerCount: 1,
                maxSpeakerCount: 8,
              },
            },
          },
        },
        chunkLabel,
      );

      this.progressReporter?.(`Finished ${chunkLabel}.`);
      return {
        results: (response.results ?? []).map((result) =>
          this.offsetResult(result as SpeechRecognitionResultShape, chunk.startMs),
        ),
        billableSeconds: Math.ceil(chunk.durationMs / 1000),
      };
    } catch (error) {
      if (!shouldSplitChunkAfterRecognitionFailure(error, chunk.durationMs)) {
        throw error;
      }

      const fallbackChunkDurationMs = getFallbackChunkDurationMs(chunk.durationMs);
      const nestedOutputDir = path.join(
        path.dirname(chunk.audioPath),
        path.basename(chunk.audioPath, path.extname(chunk.audioPath)),
      );
      const subchunks = await this.splitAudioIntoChunks(
        chunk.audioPath,
        nestedOutputDir,
        fallbackChunkDurationMs,
      );

      this.progressReporter?.(
        `Splitting ${chunkLabel} into ${subchunks.length} smaller chunks after repeated speech recognition timeouts.`,
      );

      const nestedResults: SpeechRecognitionResultShape[] = [];
      let nestedBillableSeconds = 0;
      for (const [index, subchunk] of subchunks.entries()) {
        const transcription = await this.transcribeChunk({
          chunk: {
            ...subchunk,
            startMs: chunk.startMs + subchunk.startMs,
          },
          chunkLabel: `${chunkLabel} subchunk ${index + 1}/${subchunks.length}`,
          recognizerName,
          ...(sourceLanguage ? { sourceLanguage } : {}),
        });
        nestedResults.push(...transcription.results);
        nestedBillableSeconds += transcription.billableSeconds;
      }

      this.progressReporter?.(`Finished ${chunkLabel} via fallback subchunks.`);
      return {
        results: nestedResults,
        billableSeconds: nestedBillableSeconds,
      };
    }
  }

  private mapSegment(
    result: SpeechRecognitionResultShape,
    index: number,
  ): TranscriptSegment | null {
    const alternative = result.alternatives?.[0];
    if (!alternative?.transcript) {
      return null;
    }

    const words = (alternative.words ?? [])
      .map((word) => this.mapWord(word))
      .filter((word): word is TranscriptWord => word !== null);
    const speakerId = words[0]?.speakerId ?? "speaker-1";
    const startMs = words[0]?.startMs ?? 0;
    const endMs = words[words.length - 1]?.endMs ?? durationToMs(result.resultEndOffset);

    return {
      id: `raw-${index + 1}`,
      speakerId,
      startMs,
      endMs,
      sourceText: alternative.transcript.trim(),
      languageCode: result.languageCode ?? "und",
      confidence: alternative.confidence ?? 0,
      words,
    };
  }

  private mapWord(
    word: SpeechWordShape,
  ): TranscriptWord | null {
    if (!word.word) {
      return null;
    }

    return {
      text: word.word,
      startMs: durationToMs(word.startOffset),
      endMs: durationToMs(word.endOffset),
      ...(word.speakerLabel
        ? { speakerId: `speaker-${word.speakerLabel}` }
        : {}),
      ...(word.confidence !== undefined && word.confidence !== null
        ? { confidence: word.confidence }
        : {}),
    };
  }

  private offsetResult(
    result: SpeechRecognitionResultShape,
    offsetMs: number,
  ): SpeechRecognitionResultShape {
    return {
      ...result,
      resultEndOffset: offsetDuration(result.resultEndOffset, offsetMs),
      ...(result.alternatives
        ? {
            alternatives: result.alternatives.map((alternative) => ({
              ...alternative,
              ...(alternative.words
                ? {
                    words: alternative.words.map((word) => ({
                      ...word,
                      startOffset: offsetDuration(word.startOffset, offsetMs),
                      endOffset: offsetDuration(word.endOffset, offsetMs),
                    })),
                  }
                : {}),
            })),
          }
        : {}),
    };
  }

  private pickDominantLanguage(codes: Array<string | null | undefined>): string | null {
    const counts = new Map<string, number>();

    for (const code of codes) {
      if (!code) {
        continue;
      }

      counts.set(code, (counts.get(code) ?? 0) + 1);
    }

    const dominant = [...counts.entries()].sort((left, right) => right[1] - left[1])[0];
    return dominant?.[0] ?? null;
  }
}

function durationToMs(
  duration?: DurationShape | null,
): number {
  if (!duration) {
    return 0;
  }

  const seconds = Number(duration.seconds ?? 0);
  const nanos = Number(duration.nanos ?? 0);
  return Math.round(seconds * 1000 + nanos / 1_000_000);
}

function offsetDuration(
  duration: DurationShape | null | undefined,
  offsetMs: number,
): DurationShape | null {
  if (!duration) {
    return null;
  }

  const totalMs = durationToMs(duration) + offsetMs;
  return {
    seconds: Math.floor(totalMs / 1000),
    nanos: (totalMs % 1000) * 1_000_000,
  };
}

function formatMs(valueMs: number): string {
  const totalSeconds = Math.floor(valueMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function isRetryableRecognitionError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  const message = error.message.toUpperCase();
  return (
    message.includes("DEADLINE_EXCEEDED") ||
    message.includes("TIMEOUT") ||
    message.includes("TIMED OUT") ||
    message.includes("503") ||
    message.includes("UNAVAILABLE") ||
    message.includes("429") ||
    message.includes("RESOURCE_EXHAUSTED") ||
    message.includes("ECONNRESET") ||
    message.includes("ETIMEDOUT")
  );
}

function shouldSplitChunkAfterRecognitionFailure(
  error: unknown,
  chunkDurationMs: number,
): boolean {
  if (chunkDurationMs <= MIN_FALLBACK_CHUNK_DURATION_MS) {
    return false;
  }

  if (!(error instanceof Error)) {
    return false;
  }

  const message = error.message.toUpperCase();
  return (
    message.includes("DEADLINE_EXCEEDED") ||
    message.includes("TIMEOUT") ||
    message.includes("TIMED OUT")
  );
}

function getFallbackChunkDurationMs(chunkDurationMs: number): number {
  return Math.max(
    MIN_FALLBACK_CHUNK_DURATION_MS,
    Math.min(MAX_FALLBACK_CHUNK_DURATION_MS, Math.ceil(chunkDurationMs / 2)),
  );
}
