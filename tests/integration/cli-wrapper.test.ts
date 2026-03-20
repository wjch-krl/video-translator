import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

describe("script/dub", () => {
  it("passes command arguments through to the CLI", async () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(testDir, "../..");
    const scriptPath = path.join(repoRoot, "script/dub");

    const { stdout } = await execFileAsync(scriptPath, ["dub", "--help"], {
      cwd: repoRoot,
      env: process.env,
    });

    expect(stdout).toContain("Usage: video-translator dub [options] <input-video>");
    expect(stdout).toContain("--out <output-video>");
  });
});
