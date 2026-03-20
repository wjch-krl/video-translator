import type { DubManifest } from "./types.js";
import { writeJsonFile } from "./util/fs.js";

export async function writeManifest(
  manifestPath: string,
  manifest: DubManifest,
): Promise<void> {
  await writeJsonFile(manifestPath, manifest);
}
