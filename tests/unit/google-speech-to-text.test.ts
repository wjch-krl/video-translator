import { describe, expect, it, vi } from "vitest";

import { GoogleSpeechToTextProvider } from "../../src/providers/google-speech-to-text.js";

describe("GoogleSpeechToTextProvider", () => {
  it("splits oversized inline audio into chunks and offsets timestamps", async () => {
    const costRecorder = vi.fn();
    const progressReporter = vi.fn();
    const recognize = vi
      .fn()
      .mockResolvedValueOnce([
        {
          results: [
            {
              languageCode: "en-US",
              resultEndOffset: { seconds: 2 },
              alternatives: [
                {
                  transcript: "Hello there.",
                  confidence: 0.92,
                  words: [
                    {
                      word: "Hello",
                      startOffset: { seconds: 0 },
                      endOffset: { seconds: 1 },
                      speakerLabel: "1",
                    },
                    {
                      word: "there.",
                      startOffset: { seconds: 1 },
                      endOffset: { seconds: 2 },
                      speakerLabel: "1",
                    },
                  ],
                },
              ],
            },
          ],
        },
      ])
      .mockResolvedValueOnce([
        {
          results: [
            {
              languageCode: "en-US",
              resultEndOffset: { seconds: 3 },
              alternatives: [
                {
                  transcript: "General Kenobi.",
                  confidence: 0.88,
                  words: [
                    {
                      word: "General",
                      startOffset: { seconds: 0 },
                      endOffset: { seconds: 1 },
                      speakerLabel: "2",
                    },
                    {
                      word: "Kenobi.",
                      startOffset: { seconds: 1 },
                      endOffset: { seconds: 3 },
                      speakerLabel: "2",
                    },
                  ],
                },
              ],
            },
          ],
        },
      ]);

    const provider = new GoogleSpeechToTextProvider({
      project: "project-id",
      location: "global",
      recognizer: "_",
      model: "chirp_3",
      client: {
        recognize,
        recognizerPath: () => "recognizers/_",
      } as never,
      maxInlineBytes: 10,
      costRecorder,
      getAudioSizeBytes: async () => 11,
      readAudioFile: async () => Buffer.from("audio"),
      progressReporter,
      splitAudioForRecognition: async () => [
        { audioPath: "/tmp/chunk-1.wav", startMs: 0, durationMs: 2_000 },
        { audioPath: "/tmp/chunk-2.wav", startMs: 240_000, durationMs: 3_000 },
      ],
    });

    const result = await provider.transcribe("/tmp/source.wav");

    expect(recognize).toHaveBeenCalledTimes(2);
    expect(result.sourceLanguage).toBe("en-US");
    expect(result.segments).toHaveLength(2);
    expect(result.segments[0]).toMatchObject({
      id: "raw-1",
      speakerId: "speaker-1",
      startMs: 0,
      endMs: 2000,
    });
    expect(result.segments[1]).toMatchObject({
      id: "raw-2",
      speakerId: "speaker-2",
      startMs: 240000,
      endMs: 243000,
    });
    expect(result.segments[1]?.words[1]).toMatchObject({
      text: "Kenobi.",
      startMs: 241000,
      endMs: 243000,
      speakerId: "speaker-2",
    });
    expect(progressReporter).toHaveBeenCalledWith("Transcribing audio in 2 chunks.");
    expect(progressReporter).toHaveBeenCalledWith("Finished chunk 2/2.");
    expect(costRecorder).toHaveBeenCalledWith(
      expect.objectContaining({
        service: "speech_to_text",
        quantity: 5,
      }),
    );
  });

  it("retries transient chunk recognition failures with a timeout", async () => {
    const progressReporter = vi.fn();
    const sleep = vi.fn().mockResolvedValue(undefined);
    const recognize = vi
      .fn()
      .mockRejectedValueOnce(new Error("4 DEADLINE_EXCEEDED: request timed out"))
      .mockResolvedValueOnce([
        {
          results: [
            {
              languageCode: "en-US",
              resultEndOffset: { seconds: 2 },
              alternatives: [
                {
                  transcript: "Hello again.",
                  confidence: 0.9,
                  words: [
                    {
                      word: "Hello",
                      startOffset: { seconds: 0 },
                      endOffset: { seconds: 1 },
                      speakerLabel: "1",
                    },
                    {
                      word: "again.",
                      startOffset: { seconds: 1 },
                      endOffset: { seconds: 2 },
                      speakerLabel: "1",
                    },
                  ],
                },
              ],
            },
          ],
        },
      ]);

    const provider = new GoogleSpeechToTextProvider({
      project: "project-id",
      location: "us-central1",
      recognizer: "_",
      model: "chirp_3",
      client: {
        recognize,
        recognizerPath: () => "recognizers/_",
      } as never,
      getAudioSizeBytes: async () => 5,
      getAudioDurationMs: async () => 2_000,
      readAudioFile: async () => Buffer.from("audio"),
      recognizeTimeoutMs: 12_345,
      maxRetries: 1,
      initialRetryDelayMs: 250,
      progressReporter,
      sleep,
    });

    const result = await provider.transcribe("/tmp/source.wav");

    expect(result.segments).toHaveLength(1);
    expect(recognize).toHaveBeenCalledTimes(2);
    expect(recognize).toHaveBeenNthCalledWith(
      1,
      expect.any(Object),
      expect.objectContaining({
        timeout: 12_345,
        retry: null,
      }),
    );
    expect(sleep).toHaveBeenCalledWith(250);
    expect(progressReporter).toHaveBeenCalledWith(
      "Retrying chunk 1/1 after transient speech recognition error; waiting 0.3s.",
    );
  });

  it("splits a repeatedly timing-out chunk into fallback subchunks", async () => {
    const progressReporter = vi.fn();
    const recognize = vi
      .fn()
      .mockRejectedValueOnce(new Error("4 DEADLINE_EXCEEDED: request timed out"))
      .mockResolvedValueOnce([
        {
          results: [
            {
              languageCode: "en-US",
              resultEndOffset: { seconds: 10 },
              alternatives: [
                {
                  transcript: "First part.",
                  confidence: 0.9,
                  words: [
                    {
                      word: "First",
                      startOffset: { seconds: 0 },
                      endOffset: { seconds: 5 },
                      speakerLabel: "1",
                    },
                    {
                      word: "part.",
                      startOffset: { seconds: 5 },
                      endOffset: { seconds: 10 },
                      speakerLabel: "1",
                    },
                  ],
                },
              ],
            },
          ],
        },
      ])
      .mockResolvedValueOnce([
        {
          results: [
            {
              languageCode: "en-US",
              resultEndOffset: { seconds: 10 },
              alternatives: [
                {
                  transcript: "Second part.",
                  confidence: 0.9,
                  words: [
                    {
                      word: "Second",
                      startOffset: { seconds: 0 },
                      endOffset: { seconds: 5 },
                      speakerLabel: "1",
                    },
                    {
                      word: "part.",
                      startOffset: { seconds: 5 },
                      endOffset: { seconds: 10 },
                      speakerLabel: "1",
                    },
                  ],
                },
              ],
            },
          ],
        },
      ]);

    const provider = new GoogleSpeechToTextProvider({
      project: "project-id",
      location: "us-central1",
      recognizer: "_",
      model: "chirp_3",
      client: {
        recognize,
        recognizerPath: () => "recognizers/_",
      } as never,
      getAudioSizeBytes: async () => 5,
      getAudioDurationMs: async () => 40_000,
      readAudioFile: async () => Buffer.from("audio"),
      maxRetries: 0,
      progressReporter,
      splitAudioForRecognition: async () => [
        { audioPath: "/tmp/recognition-001.wav", startMs: 0, durationMs: 20_000 },
        { audioPath: "/tmp/recognition-002.wav", startMs: 20_000, durationMs: 20_000 },
      ],
    });

    const result = await provider.transcribe("/tmp/source.wav");

    expect(result.segments).toHaveLength(2);
    expect(result.segments[1]).toMatchObject({
      startMs: 20_000,
      endMs: 30_000,
    });
    expect(progressReporter).toHaveBeenCalledWith(
      "Splitting chunk 1/1 into 2 smaller chunks after repeated speech recognition timeouts.",
    );
    expect(progressReporter).toHaveBeenCalledWith(
      "Finished chunk 1/1 via fallback subchunks.",
    );
  });
});
