import { describe, expect, it } from "vitest";

import { regroupTranscript } from "../../src/segmentation/regroup.js";
import { makeTranscriptSegment } from "../helpers/mocks.js";

describe("regroupTranscript", () => {
  it("splits on speaker changes", () => {
    const segments = [
      makeTranscriptSegment({
        words: [
          { text: "Hello.", startMs: 0, endMs: 400, speakerId: "speaker-1" },
          { text: "Hi.", startMs: 450, endMs: 800, speakerId: "speaker-2" },
        ],
      }),
    ];

    const regrouped = regroupTranscript(segments);

    expect(regrouped).toHaveLength(2);
    expect(regrouped[0]?.speakerId).toBe("speaker-1");
    expect(regrouped[1]?.speakerId).toBe("speaker-2");
  });
});
