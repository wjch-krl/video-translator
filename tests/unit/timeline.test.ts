import { describe, expect, it } from "vitest";

import { buildDuckingWindows } from "../../src/media/timeline.js";
import { makeTranscriptSegment } from "../helpers/mocks.js";

describe("buildDuckingWindows", () => {
  it("uses synthesized duration when it exceeds the source segment", () => {
    const windows = buildDuckingWindows([
      {
        transcript: makeTranscriptSegment({ startMs: 500, endMs: 1000 }),
        translation: {
          id: "segment-1",
          translatedText: "Czesc",
          fitStrategy: "preserve",
          targetDurationMs: 1300,
        },
        voiceProfile: {
          speakerId: "speaker-1",
          voiceName: "voice-1",
          languageCode: "pl-PL",
          speakingRate: 1,
        },
        synthesizedClip: {
          segmentId: "segment-1",
          audioPath: "/tmp/segment-1.wav",
          actualDurationMs: 1300,
          speakingRate: 1,
          voiceName: "voice-1",
        },
      },
    ]);

    expect(windows).toEqual([{ startMs: 500, endMs: 1800 }]);
  });
});
