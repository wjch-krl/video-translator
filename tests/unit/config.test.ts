import path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { afterEach, describe, expect, it } from "vitest";

import { loadConfig } from "../../src/config.js";

const originalEnv = { ...process.env };
const tempDirs: string[] = [];

afterEach(async () => {
  process.env = { ...originalEnv };
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs.length = 0;
});

describe("loadConfig", () => {
  it("reads values from environment and validates the credentials file", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "video-translator-config-"));
    tempDirs.push(workspace);

    const credentialsPath = path.join(workspace, "service-account.json");
    await writeFile(credentialsPath, "{\"type\":\"service_account\"}");

    process.env.GEMINI_API_KEY = "gemini-key";
    process.env.GOOGLE_CLOUD_PROJECT = "project-id";
    process.env.GOOGLE_APPLICATION_CREDENTIALS = credentialsPath;
    process.env.ORIGINAL_VOLUME = "0.4";

    const config = await loadConfig();

    expect(config.geminiApiKey).toBe("gemini-key");
    expect(config.googleCloudProject).toBe("project-id");
    expect(config.googleApplicationCredentials).toBe(credentialsPath);
    expect(config.originalVolume).toBe(0.4);
  });
});
