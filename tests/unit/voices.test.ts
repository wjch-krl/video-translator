import { describe, expect, it } from "vitest";

import { assignVoices } from "../../src/voices/assign.js";
import { makeTranscriptSegment } from "../helpers/mocks.js";

describe("assignVoices", () => {
  it("assigns stable distinct voices by speaker", () => {
    const voiceMap = assignVoices(
      [
        makeTranscriptSegment({ speakerId: "speaker-1" }),
        makeTranscriptSegment({ id: "segment-2", speakerId: "speaker-2" }),
      ],
      "en-US",
    );

    expect(voiceMap["speaker-1"]?.voiceName).not.toBe(voiceMap["speaker-2"]?.voiceName);
    expect(voiceMap["speaker-1"]?.languageCode).toBe("en-US");
  });
});
