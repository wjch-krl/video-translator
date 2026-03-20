import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/util/command.js", () => ({
  runCommand: vi.fn(async () => ({ stdout: "", stderr: "" })),
}));

import { mixDubbedAudio } from "../../src/media/ffmpeg.js";
import { runCommand } from "../../src/util/command.js";

describe("mixDubbedAudio", () => {
  it("boosts dubbed audio before mixing", async () => {
    await mixDubbedAudio({
      originalAudioPath: "/tmp/original.wav",
      synthesizedClips: [{ audioPath: "/tmp/dub.wav", startMs: 1200 }],
      duckingWindows: [{ startMs: 1200, endMs: 2400 }],
      outputAudioPath: "/tmp/out.wav",
      originalVolume: 0.2,
    });

    expect(runCommand).toHaveBeenCalledWith(
      "ffmpeg",
      expect.arrayContaining([
        "-filter_complex",
        expect.stringContaining("[1:a]volume=1.5,adelay=1200|1200[dub0]"),
      ]),
    );
  });
});
