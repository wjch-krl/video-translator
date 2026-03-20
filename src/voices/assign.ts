import type { TranscriptSegment, VoiceProfile } from "../types.js";

const VOICE_POOL: Record<string, string[]> = {
  en: ["en-US-Chirp3-HD-Achernar", "en-US-Chirp3-HD-Aoede"],
  es: ["es-US-Chirp3-HD-Aoede", "es-US-Chirp3-HD-Achernar"],
  pl: ["pl-PL-Chirp3-HD-Aoede", "pl-PL-Chirp3-HD-Achernar"],
  de: ["de-DE-Chirp3-HD-Aoede", "de-DE-Chirp3-HD-Achernar"],
  fr: ["fr-FR-Chirp3-HD-Aoede", "fr-FR-Chirp3-HD-Achernar"],
};

export function assignVoices(
  segments: TranscriptSegment[],
  targetLanguage: string,
): Record<string, VoiceProfile> {
  const languageKey = targetLanguage.split("-")[0] ?? targetLanguage;
  const pool = VOICE_POOL[languageKey] ?? VOICE_POOL.en ?? ["en-US-Chirp3-HD-Achernar"];
  const speakerIds = [...new Set(segments.map((segment) => segment.speakerId))];

  return Object.fromEntries(
    speakerIds.map((speakerId, index) => [
      speakerId,
      {
        speakerId,
        languageCode: targetLanguage,
        voiceName: pool[index % pool.length] ?? pool[0]!,
        speakingRate: 1,
      },
    ]),
  );
}
