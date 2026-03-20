import type { DubbedSegment } from "../types.js";

export interface DuckWindow {
  startMs: number;
  endMs: number;
}

export function buildDuckingWindows(segments: DubbedSegment[]): DuckWindow[] {
  return segments
    .filter(
      (segment): segment is DubbedSegment & { synthesizedClip: NonNullable<DubbedSegment["synthesizedClip"]> } =>
        segment.synthesizedClip !== undefined,
    )
    .map((segment) => ({
      startMs: segment.transcript.startMs,
      endMs: Math.max(
        segment.transcript.endMs,
        segment.transcript.startMs + segment.synthesizedClip.actualDurationMs,
      ),
    }));
}
