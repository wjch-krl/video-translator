import { GoogleGenAI } from "@google/genai";
import { z } from "zod";

import type {
  CostRecorder,
  ProgressReporter,
  TranscriptSegment,
  TranslatedSegment,
  TranslationContext,
  TranslationProvider,
} from "../types.js";

const translatedSegmentsSchema = z.array(
  z.object({
    id: z.string(),
    translatedText: z.string().min(1),
    targetDurationMs: z.number().int().positive(),
  }),
);
const singleTranslatedSegmentSchema = translatedSegmentsSchema.unwrap();
const looseTranslatedSegmentsSchema = z.array(
  z.object({
    id: z.string(),
    translatedText: z.string().optional(),
    targetDurationMs: z.number().optional(),
  }),
);
const singleLooseTranslatedSegmentSchema = looseTranslatedSegmentsSchema.unwrap();
const MAX_TRANSLATION_REPAIR_DEPTH = 2;

interface GeminiTranslationProviderOptions {
  apiKey: string;
  model: string;
  client?: GoogleGenAI;
  maxRetries?: number;
  initialRetryDelayMs?: number;
  maxSegmentsPerBatch?: number;
  costRecorder?: CostRecorder;
  inputTokenPriceUsdPerMillion?: number;
  outputTokenPriceUsdPerMillion?: number;
  progressReporter?: ProgressReporter;
  sleep?: (delayMs: number) => Promise<void>;
}

export class GeminiTranslationProvider implements TranslationProvider {
  private readonly client: GoogleGenAI;
  private readonly costRecorder: CostRecorder | undefined;
  private readonly inputTokenPriceUsdPerMillion: number;
  private readonly outputTokenPriceUsdPerMillion: number;
  private readonly maxRetries: number;
  private readonly initialRetryDelayMs: number;
  private readonly maxSegmentsPerBatch: number;
  private readonly progressReporter: ProgressReporter | undefined;
  private readonly sleep: (delayMs: number) => Promise<void>;

  constructor(private readonly options: GeminiTranslationProviderOptions) {
    this.client =
      options.client ?? new GoogleGenAI({ apiKey: options.apiKey });
    this.costRecorder = options.costRecorder;
    this.inputTokenPriceUsdPerMillion = options.inputTokenPriceUsdPerMillion ?? 0.3;
    this.outputTokenPriceUsdPerMillion = options.outputTokenPriceUsdPerMillion ?? 2.5;
    this.maxRetries = options.maxRetries ?? 3;
    this.initialRetryDelayMs = options.initialRetryDelayMs ?? 1000;
    this.maxSegmentsPerBatch = options.maxSegmentsPerBatch ?? 150;
    this.progressReporter = options.progressReporter;
    this.sleep =
      options.sleep ??
      ((delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)));
  }

  async translate(
    segments: TranscriptSegment[],
    targetLanguage: string,
    context: TranslationContext,
  ): Promise<TranslatedSegment[]> {
    if (segments.length === 0) {
      return [];
    }

    const mode = context.mode ?? "normal";
    const batches = chunkSegments(
      segments,
      mode === "condense" ? 1 : this.maxSegmentsPerBatch,
    );

    if (batches.length === 1) {
      this.progressReporter?.(
        `Translating ${segments.length} segment${segments.length === 1 ? "" : "s"} (${mode} mode).`,
      );
    } else {
      this.progressReporter?.(
        `Translating ${segments.length} segments in ${batches.length} batches (${mode} mode).`,
      );
    }

    const translated: TranslatedSegment[] = [];
    for (const [index, batch] of batches.entries()) {
      if (batches.length > 1) {
        this.progressReporter?.(
          `Translating batch ${index + 1}/${batches.length} (${batch.length} segment${batch.length === 1 ? "" : "s"}, ${mode} mode).`,
        );
      }

      translated.push(
        ...(await this.translateBatch(
          batch,
          targetLanguage,
          context,
          batches.length > 1 ? `batch ${index + 1}/${batches.length}` : undefined,
        )),
      );
    }

    return translated;
  }

  private async translateBatch(
    segments: TranscriptSegment[],
    targetLanguage: string,
    context: TranslationContext,
    batchLabel?: string,
    repairDepth = 0,
  ): Promise<TranslatedSegment[]> {
    const response = await this.generateWithRetry({
      model: this.options.model,
      contents: buildPrompt(segments, targetLanguage, context),
    });
    this.recordUsageCost(response, context.mode ?? "normal");

    let payload: ReturnType<typeof parseLooseTranslatedSegmentsPayload>;
    try {
      payload = parseLooseTranslatedSegmentsPayload(
        JSON.parse(extractJson(response.text ?? "")),
      );
    } catch (error) {
      if (segments.length === 1 || !isRecoverableTranslationPayloadError(error)) {
        throw error;
      }

      this.progressReporter?.(
        `Splitting ${batchLabel ?? `${segments.length}-segment batch`} into smaller translation requests after malformed model output.`,
      );

      const midpoint = Math.ceil(segments.length / 2);
      const left = await this.translateBatch(
        segments.slice(0, midpoint),
        targetLanguage,
        context,
        batchLabel ? `${batchLabel} split 1/2` : undefined,
        repairDepth,
      );
      const right = await this.translateBatch(
        segments.slice(midpoint),
        targetLanguage,
        context,
        batchLabel ? `${batchLabel} split 2/2` : undefined,
        repairDepth,
      );
      return [...left, ...right];
    }

    const translatedById = new Map<string, TranslatedSegment>();

    for (const segment of payload) {
      const sourceSegment = segments.find((candidate) => candidate.id === segment.id);
      if (!sourceSegment) {
        continue;
      }

      const translatedText = segment.translatedText?.trim() ?? "";
      if (translatedText.length === 0) {
        continue;
      }

      translatedById.set(segment.id, {
        id: segment.id,
        translatedText,
        targetDurationMs: normalizeTargetDurationMs(
          segment.targetDurationMs,
          sourceSegment.endMs - sourceSegment.startMs,
        ),
        fitStrategy: "preserve",
      });
    }

    const missingSegments = segments.filter((segment) => !translatedById.has(segment.id));
    if (missingSegments.length > 0) {
      if (repairDepth >= MAX_TRANSLATION_REPAIR_DEPTH) {
        for (const segment of missingSegments) {
          translatedById.set(segment.id, {
            id: segment.id,
            translatedText: segment.sourceText,
            targetDurationMs: Math.max(1, segment.endMs - segment.startMs),
            fitStrategy: "preserve",
          });
        }
      } else {
        this.progressReporter?.(
          `Repairing ${missingSegments.length} incomplete translation${missingSegments.length === 1 ? "" : "s"}${batchLabel ? ` from ${batchLabel}` : ""}.`,
        );

        for (const segment of missingSegments) {
          const [repaired] = await this.translateBatch(
            [segment],
            targetLanguage,
            context,
            batchLabel ? `${batchLabel} repair` : undefined,
            repairDepth + 1,
          );
          if (repaired) {
            translatedById.set(segment.id, repaired);
          }
        }
      }
    }

    return segments.map((segment) => {
      const translated = translatedById.get(segment.id);
      if (!translated) {
        return {
          id: segment.id,
          translatedText: segment.sourceText,
          targetDurationMs: Math.max(1, segment.endMs - segment.startMs),
          fitStrategy: "preserve" as const,
        };
      }

      return translated;
    });
  }

  private async generateWithRetry(params: {
    model: string;
    contents: string;
  }) {
    let attempt = 0;
    let delayMs = this.initialRetryDelayMs;

    while (true) {
      try {
        return await this.client.models.generateContent(params);
      } catch (error) {
        if (attempt >= this.maxRetries || !isRetryableError(error)) {
          throw error;
        }

        const suggestedRetryDelayMs = parseRetryDelayMs(error);
        const retryDelayMs = Math.max(delayMs, suggestedRetryDelayMs ?? delayMs);

        this.progressReporter?.(
          suggestedRetryDelayMs !== undefined && suggestedRetryDelayMs > delayMs
            ? `Translation retry ${attempt + 1}/${this.maxRetries} after transient upstream error; waiting ${(retryDelayMs / 1000).toFixed(1)}s.`
            : `Translation retry ${attempt + 1}/${this.maxRetries} after transient upstream error.`,
        );
        await this.sleep(retryDelayMs);
        delayMs *= 2;
        attempt += 1;
      }
    }
  }

  private recordUsageCost(
    response: { usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number } },
    mode: string,
  ): void {
    const promptTokens = response.usageMetadata?.promptTokenCount ?? 0;
    if (promptTokens > 0) {
      this.costRecorder?.({
        service: "gemini_translation",
        model: this.options.model,
        operation: `${mode}_input`,
        unit: "tokens",
        quantity: promptTokens,
        unitPriceUsd: this.inputTokenPriceUsdPerMillion / 1_000_000,
        estimatedCostUsd:
          (promptTokens / 1_000_000) * this.inputTokenPriceUsdPerMillion,
      });
    }

    const outputTokens = response.usageMetadata?.candidatesTokenCount ?? 0;
    if (outputTokens > 0) {
      this.costRecorder?.({
        service: "gemini_translation",
        model: this.options.model,
        operation: `${mode}_output`,
        unit: "tokens",
        quantity: outputTokens,
        unitPriceUsd: this.outputTokenPriceUsdPerMillion / 1_000_000,
        estimatedCostUsd:
          (outputTokens / 1_000_000) * this.outputTokenPriceUsdPerMillion,
      });
    }
  }
}

function buildPrompt(
  segments: TranscriptSegment[],
  targetLanguage: string,
  context: TranslationContext,
): string {
  const mode =
    context.mode === "condense"
      ? "Shorten naturally and aggressively to fit the available slot."
      : "Preserve meaning and tone while keeping each line concise enough for dubbing.";

  return [
    "You are preparing dubbing-ready dialogue translations.",
    `Source language: ${context.sourceLanguage}`,
    `Target language: ${targetLanguage}`,
    mode,
    "Return only JSON. No markdown fences.",
    "Format: [{\"id\": string, \"translatedText\": string, \"targetDurationMs\": number}]",
    "For each segment, estimate targetDurationMs for spoken delivery.",
    JSON.stringify(
      segments.map((segment) => ({
        id: segment.id,
        speakerId: segment.speakerId,
        startMs: segment.startMs,
        endMs: segment.endMs,
        sourceText: segment.sourceText,
        availableDurationMs: segment.endMs - segment.startMs,
      })),
    ),
  ].join("\n");
}

function extractJson(value: string): string {
  const trimmed = value.trim();
  const match = trimmed.match(/```(?:json)?\s*([\s\S]+?)\s*```/i);
  if (match?.[1]) {
    return match[1].trim();
  }

  if (trimmed.startsWith("```")) {
    return trimmed
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
  }

  return trimmed;
}

function parseTranslatedSegmentsPayload(payload: unknown) {
  const normalized = unwrapTranslatedSegmentsPayload(payload);
  return translatedSegmentsSchema.parse(normalized);
}

function parseLooseTranslatedSegmentsPayload(payload: unknown) {
  const normalized = unwrapTranslatedSegmentsPayload(payload);
  return looseTranslatedSegmentsSchema.parse(normalized);
}

function unwrapTranslatedSegmentsPayload(payload: unknown): unknown {
  if (Array.isArray(payload)) {
    return payload;
  }

  if (payload && typeof payload === "object") {
    const singleSegment = singleTranslatedSegmentSchema.safeParse(payload);
    if (singleSegment.success) {
      return [singleSegment.data];
    }

    const looseSingleSegment = singleLooseTranslatedSegmentSchema.safeParse(payload);
    if (looseSingleSegment.success) {
      return [looseSingleSegment.data];
    }

    const record = payload as Record<string, unknown>;
    for (const key of ["translations", "segments", "items", "results", "data"]) {
      if (key in record) {
        return unwrapTranslatedSegmentsPayload(record[key]);
      }
    }
  }

  return payload;
}

function isRetryableError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  const message = error.message.toUpperCase();
  return (
    message.includes("503") ||
    message.includes("UNAVAILABLE") ||
    message.includes("429") ||
    message.includes("RESOURCE_EXHAUSTED")
  );
}

function parseRetryDelayMs(error: unknown): number | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }

  const suggestedDelayMatch = error.message.match(/Please retry in ([\d.]+)s/i);
  if (suggestedDelayMatch?.[1]) {
    return Math.ceil(Number.parseFloat(suggestedDelayMatch[1]) * 1000);
  }

  const structuredDelayMatch = error.message.match(/"retryDelay":"(\d+)s"/i);
  if (structuredDelayMatch?.[1]) {
    return Number.parseInt(structuredDelayMatch[1], 10) * 1000;
  }

  return undefined;
}

function chunkSegments<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];

  for (let index = 0; index < items.length; index += size) {
    batches.push(items.slice(index, index + size));
  }

  return batches;
}

function normalizeTargetDurationMs(
  value: number | undefined,
  fallbackMs: number,
): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.round(value);
  }

  return Math.max(1, Math.round(fallbackMs));
}

function isRecoverableTranslationPayloadError(error: unknown): boolean {
  return error instanceof Error;
}
