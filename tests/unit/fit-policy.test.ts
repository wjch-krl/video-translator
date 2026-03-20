import { describe, expect, it } from "vitest";

import { decideFitStrategy } from "../../src/fit/policy.js";
import { makeTranscriptSegment } from "../helpers/mocks.js";

describe("decideFitStrategy", () => {
  it("paces up for small overruns", () => {
    const decision = decideFitStrategy(
      makeTranscriptSegment({ startMs: 0, endMs: 1000 }),
      {
        id: "segment-1",
        translatedText: "Hi",
        fitStrategy: "preserve",
        targetDurationMs: 1080,
      },
    );

    expect(decision.fitStrategy).toBe("pace-up");
    expect(decision.speakingRate).toBeGreaterThan(1);
  });

  it("spills into silence when the gap is large enough", () => {
    const decision = decideFitStrategy(
      makeTranscriptSegment({ startMs: 0, endMs: 1000 }),
      {
        id: "segment-1",
        translatedText: "Hi",
        fitStrategy: "preserve",
        targetDurationMs: 1300,
      },
      makeTranscriptSegment({ id: "segment-2", startMs: 1450, endMs: 2200 }),
    );

    expect(decision.fitStrategy).toBe("spill-into-silence");
  });

  it("allows a small spill tolerance for ffmpeg rounding drift", () => {
    const decision = decideFitStrategy(
      makeTranscriptSegment({ startMs: 0, endMs: 1080 }),
      {
        id: "segment-1",
        translatedText: "Hi",
        fitStrategy: "preserve",
        targetDurationMs: 2122,
      },
      makeTranscriptSegment({ id: "segment-2", startMs: 2120, endMs: 2800 }),
    );

    expect(decision.fitStrategy).toBe("spill-into-silence");
    expect(decision.overflowMs).toBe(1042);
  });
});
