import { z } from "zod";

import { runCommand } from "../util/command.js";

const ffprobeSchema = z.object({
  format: z.object({
    duration: z.string(),
  }),
});

export async function probeDurationMs(filePath: string): Promise<number> {
  const result = await runCommand("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "json",
    filePath,
  ]);
  const payload = ffprobeSchema.parse(JSON.parse(result.stdout));
  return Math.round(Number(payload.format.duration) * 1000);
}
