import type { FitStrategy, TranscriptSegment, TranslatedSegment } from "../types.js";

export interface FitDecision {
  fitStrategy: FitStrategy;
  speakingRate: number;
  overflowMs: number;
}

const SPILL_TIMING_TOLERANCE_MS = 25;

export function decideFitStrategy(
  transcript: TranscriptSegment,
  translation: TranslatedSegment,
  nextSegment?: TranscriptSegment,
): FitDecision {
  const slotDurationMs = transcript.endMs - transcript.startMs;
  const overflowMs = Math.max(0, translation.targetDurationMs - slotDurationMs);

  if (overflowMs <= 0) {
    return {
      fitStrategy: "preserve",
      speakingRate: 1,
      overflowMs: 0,
    };
  }

  if (overflowMs <= Math.round(slotDurationMs * 0.12)) {
    return {
      fitStrategy: "pace-up",
      speakingRate: Number(
        Math.min(1.15, translation.targetDurationMs / slotDurationMs).toFixed(3),
      ),
      overflowMs,
    };
  }

  const silenceGapMs = nextSegment
    ? Math.max(0, nextSegment.startMs - transcript.endMs)
    : 300;

  if (
    overflowMs <= silenceGapMs ||
    (silenceGapMs > 0 && overflowMs <= silenceGapMs + SPILL_TIMING_TOLERANCE_MS)
  ) {
    return {
      fitStrategy: "spill-into-silence",
      speakingRate: 1,
      overflowMs,
    };
  }

  return {
    fitStrategy: "condense",
    speakingRate: 1,
    overflowMs,
  };
}
