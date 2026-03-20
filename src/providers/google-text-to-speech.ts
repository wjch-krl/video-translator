import path from "node:path";
import { writeFile } from "node:fs/promises";

import textToSpeech from "@google-cloud/text-to-speech";

import type {
  CostRecorder,
  SpeechSynthesisProvider,
  SynthesizedClip,
  TranscriptSegment,
  TranslatedSegment,
  VoiceProfile,
} from "../types.js";
import { ensureDir } from "../util/fs.js";

interface GoogleTextToSpeechProviderOptions {
  client?: textToSpeech.TextToSpeechClient;
  probeDurationMs: (filePath: string) => Promise<number>;
  costRecorder?: CostRecorder;
  chirpHdPriceUsdPerMillionChars?: number;
}

export class GoogleTextToSpeechProvider implements SpeechSynthesisProvider {
  private readonly client: textToSpeech.TextToSpeechClient;
  private readonly costRecorder: CostRecorder | undefined;
  private readonly chirpHdPriceUsdPerMillionChars: number;

  constructor(private readonly options: GoogleTextToSpeechProviderOptions) {
    this.client = options.client ?? new textToSpeech.TextToSpeechClient();
    this.costRecorder = options.costRecorder;
    this.chirpHdPriceUsdPerMillionChars =
      options.chirpHdPriceUsdPerMillionChars ?? 30;
  }

  async synthesize(
    segment: TranscriptSegment,
    translation: TranslatedSegment,
    voiceProfile: VoiceProfile,
    synthesisOptions: { outputDir: string },
  ): Promise<SynthesizedClip> {
    await ensureDir(synthesisOptions.outputDir);

    const [response] = await this.client.synthesizeSpeech({
      input: {
        text: translation.translatedText,
      },
      voice: {
        languageCode: voiceProfile.languageCode,
        name: voiceProfile.voiceName,
      },
      audioConfig: {
        audioEncoding: "LINEAR16",
        speakingRate: voiceProfile.speakingRate,
      },
    });

    if (!response.audioContent) {
      throw new Error(`No audio returned for segment ${segment.id}`);
    }

    const characterCount = translation.translatedText.length;
    this.costRecorder?.({
      service: "text_to_speech",
      model: voiceProfile.voiceName,
      operation: "synthesis",
      unit: "characters",
      quantity: characterCount,
      unitPriceUsd: this.chirpHdPriceUsdPerMillionChars / 1_000_000,
      estimatedCostUsd:
        (characterCount / 1_000_000) * this.chirpHdPriceUsdPerMillionChars,
    });

    const audioPath = path.join(synthesisOptions.outputDir, `${segment.id}.wav`);
    const audioContent = normalizeAudioContent(response.audioContent);
    await writeFile(audioPath, audioContent);

    return {
      segmentId: segment.id,
      audioPath,
      actualDurationMs: await this.options.probeDurationMs(audioPath),
      speakingRate: voiceProfile.speakingRate,
      voiceName: voiceProfile.voiceName,
    };
  }
}

function normalizeAudioContent(
  value: Uint8Array | Buffer | string,
): Uint8Array {
  if (typeof value === "string") {
    return Buffer.from(value, "base64");
  }

  return value;
}
