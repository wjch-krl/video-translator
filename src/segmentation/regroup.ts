import type { TranscriptSegment, TranscriptWord } from "../types.js";

export interface RegroupOptions {
  maxSegmentDurationMs?: number;
  silenceGapMs?: number;
}

const DEFAULT_MAX_SEGMENT_DURATION_MS = 8000;
const DEFAULT_SILENCE_GAP_MS = 700;

export function regroupTranscript(
  segments: TranscriptSegment[],
  options: RegroupOptions = {},
): TranscriptSegment[] {
  const maxSegmentDurationMs =
    options.maxSegmentDurationMs ?? DEFAULT_MAX_SEGMENT_DURATION_MS;
  const silenceGapMs = options.silenceGapMs ?? DEFAULT_SILENCE_GAP_MS;

  const words = segments.flatMap((segment) =>
    segment.words.map((word) => ({
      ...word,
      speakerId: word.speakerId ?? segment.speakerId,
    })),
  );

  if (words.length === 0) {
    return segments;
  }

  const regrouped: TranscriptSegment[] = [];
  let currentWords: TranscriptWord[] = [];
  let currentSpeakerId = words[0]!.speakerId ?? segments[0]?.speakerId ?? "speaker-1";
  let currentLanguage = segments[0]?.languageCode ?? "und";

  const flush = () => {
    if (currentWords.length === 0) {
      return;
    }

    regrouped.push({
      id: `segment-${regrouped.length + 1}`,
      speakerId: currentSpeakerId,
      startMs: currentWords[0]!.startMs,
      endMs: currentWords[currentWords.length - 1]!.endMs,
      sourceText: currentWords.map((word) => word.text).join(" ").trim(),
      languageCode: currentLanguage,
      confidence:
        currentWords.reduce((sum, word) => sum + (word.confidence ?? 1), 0) /
        currentWords.length,
      words: [...currentWords],
    });
    currentWords = [];
  };

  words.forEach((word, index) => {
    const previousWord = currentWords[currentWords.length - 1];
    const speakerChanged = currentWords.length > 0 && word.speakerId !== currentSpeakerId;
    const silenceExceeded =
      previousWord !== undefined &&
      word.startMs - previousWord.endMs >= silenceGapMs;
    const durationExceeded =
      currentWords.length > 0 &&
      word.endMs - currentWords[0]!.startMs >= maxSegmentDurationMs;
    const punctuationBreak =
      previousWord !== undefined &&
      /[.!?]$/.test(previousWord.text) &&
      word.startMs - previousWord.endMs >= 150;

    if (speakerChanged || silenceExceeded || durationExceeded || punctuationBreak) {
      flush();
      currentSpeakerId = word.speakerId ?? currentSpeakerId;
    }

    currentWords.push(word);

    if (index === words.length - 1) {
      flush();
    }
  });

  return regrouped;
}
