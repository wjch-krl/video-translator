import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { config as loadDotenv } from "dotenv";
import { z } from "zod";

const configSchema = z.object({
  googleCloudProject: z.string().min(1, "GOOGLE_CLOUD_PROJECT is required"),
  googleApplicationCredentials: z
    .string()
    .min(1, "GOOGLE_APPLICATION_CREDENTIALS is required"),
  googleCloudLocation: z.string().default("us"),
  googleSpeechRecognizer: z.string().default("_"),
  googleSpeechModel: z.string().default("chirp_3"),
  geminiApiKey: z.string().min(1, "GEMINI_API_KEY is required"),
  geminiModel: z.string().default("gemini-2.5-flash"),
  originalVolume: z.number().min(0).max(1).default(0.3),
});

export interface AppConfig extends z.infer<typeof configSchema> {}

export async function loadConfig(originalVolume?: number): Promise<AppConfig> {
  loadDotenv();

  const parsedConfig = configSchema.parse({
    googleCloudProject: process.env.GOOGLE_CLOUD_PROJECT,
    googleApplicationCredentials: expandPath(
      process.env.GOOGLE_APPLICATION_CREDENTIALS,
    ),
    googleCloudLocation: process.env.GOOGLE_CLOUD_LOCATION ?? "us",
    googleSpeechRecognizer: process.env.GOOGLE_SPEECH_RECOGNIZER ?? "_",
    googleSpeechModel: process.env.GOOGLE_SPEECH_MODEL ?? "chirp_3",
    geminiApiKey: process.env.GEMINI_API_KEY,
    geminiModel: process.env.GEMINI_MODEL ?? "gemini-2.5-flash",
    originalVolume:
      originalVolume ?? parseOptionalNumber(process.env.ORIGINAL_VOLUME),
  });

  try {
    await access(parsedConfig.googleApplicationCredentials, constants.R_OK);
  } catch {
    throw new Error(
      `GOOGLE_APPLICATION_CREDENTIALS file is not readable: ${parsedConfig.googleApplicationCredentials}`,
    );
  }

  return parsedConfig;
}

function parseOptionalNumber(value?: string): number | undefined {
  if (!value) {
    return undefined;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function expandPath(value?: string): string | undefined {
  if (!value) {
    return value;
  }

  if (value === "~") {
    return homedir();
  }

  if (value.startsWith("~/")) {
    return path.join(homedir(), value.slice(2));
  }

  return value;
}
