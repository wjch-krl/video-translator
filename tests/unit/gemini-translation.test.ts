import { describe, expect, it, vi } from "vitest";

import { GeminiTranslationProvider } from "../../src/providers/gemini-translation.js";

describe("GeminiTranslationProvider", () => {
  it("retries transient model capacity failures", async () => {
    const costRecorder = vi.fn();
    const progressReporter = vi.fn();
    const generateContent = vi
      .fn()
      .mockRejectedValueOnce(
        new Error(
          '{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}',
        ),
      )
      .mockResolvedValueOnce({
        text: JSON.stringify([
          {
            id: "segment-1",
            translatedText: "Czesc.",
            targetDurationMs: 900,
          },
        ]),
        usageMetadata: {
          promptTokenCount: 120,
          candidatesTokenCount: 40,
        },
      });
    const sleep = vi.fn(async () => {});

    const provider = new GeminiTranslationProvider({
      apiKey: "gemini-key",
      model: "gemini-2.5-flash",
      client: {
        models: {
          generateContent,
        },
      } as never,
      costRecorder,
      initialRetryDelayMs: 1,
      progressReporter,
      sleep,
    });

    const result = await provider.translate(
      [
        {
          id: "segment-1",
          speakerId: "speaker-1",
          startMs: 0,
          endMs: 1000,
          sourceText: "Hello.",
          languageCode: "en-US",
          confidence: 0.9,
          words: [],
        },
      ],
      "pl-PL",
      {
        sourceLanguage: "en-US",
        targetLanguage: "pl-PL",
        mode: "normal",
      },
    );

    expect(generateContent).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(1);
    expect(progressReporter).toHaveBeenCalledWith("Translating 1 segment (normal mode).");
    expect(progressReporter).toHaveBeenCalledWith(
      "Translation retry 1/3 after transient upstream error.",
    );
    expect(costRecorder).toHaveBeenCalledWith(
      expect.objectContaining({
        service: "gemini_translation",
        operation: "normal_input",
        quantity: 120,
      }),
    );
    expect(costRecorder).toHaveBeenCalledWith(
      expect.objectContaining({
        service: "gemini_translation",
        operation: "normal_output",
        quantity: 40,
      }),
    );
    expect(result[0]).toMatchObject({
      id: "segment-1",
      translatedText: "Czesc.",
      fitStrategy: "preserve",
    });
  });

  it("accepts wrapped translation payloads from the model", async () => {
    const provider = new GeminiTranslationProvider({
      apiKey: "gemini-key",
      model: "gemini-2.5-flash",
      client: {
        models: {
          generateContent: vi.fn().mockResolvedValue({
            text: JSON.stringify({
              translations: [
                {
                  id: "segment-1",
                  translatedText: "Krotko.",
                  targetDurationMs: 700,
                },
              ],
            }),
          }),
        },
      } as never,
    });

    const result = await provider.translate(
      [
        {
          id: "segment-1",
          speakerId: "speaker-1",
          startMs: 0,
          endMs: 1000,
          sourceText: "Hello.",
          languageCode: "en-US",
          confidence: 0.9,
          words: [],
        },
      ],
      "pl-PL",
      {
        sourceLanguage: "en-US",
        targetLanguage: "pl-PL",
        mode: "condense",
      },
    );

    expect(result).toEqual([
      {
        id: "segment-1",
        translatedText: "Krotko.",
        targetDurationMs: 700,
        fitStrategy: "preserve",
      },
    ]);
  });

  it("honors retry delays returned by the upstream API", async () => {
    const generateContent = vi
      .fn()
      .mockRejectedValueOnce(
        new Error(
          '{"error":{"code":429,"message":"Quota exceeded. Please retry in 42.8s.","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"42s"}]}}',
        ),
      )
      .mockResolvedValueOnce({
        text: JSON.stringify([
          {
            id: "segment-1",
            translatedText: "Krotko.",
            targetDurationMs: 700,
          },
        ]),
      });
    const progressReporter = vi.fn();
    const sleep = vi.fn(async () => {});

    const provider = new GeminiTranslationProvider({
      apiKey: "gemini-key",
      model: "gemini-2.5-flash",
      client: {
        models: {
          generateContent,
        },
      } as never,
      initialRetryDelayMs: 1000,
      progressReporter,
      sleep,
    });

    await provider.translate(
      [
        {
          id: "segment-1",
          speakerId: "speaker-1",
          startMs: 0,
          endMs: 1000,
          sourceText: "Hello.",
          languageCode: "en-US",
          confidence: 0.9,
          words: [],
        },
      ],
      "pl-PL",
      {
        sourceLanguage: "en-US",
        targetLanguage: "pl-PL",
        mode: "condense",
      },
    );

    expect(sleep).toHaveBeenCalledWith(42800);
    expect(progressReporter).toHaveBeenCalledWith(
      "Translation retry 1/3 after transient upstream error; waiting 42.8s.",
    );
  });

  it("batches large normal-mode translations into multiple requests", async () => {
    const generateContent = vi
      .fn()
      .mockResolvedValueOnce({
        text: JSON.stringify([
          {
            id: "segment-1",
            translatedText: "Pierwszy.",
            targetDurationMs: 700,
          },
          {
            id: "segment-2",
            translatedText: "Drugi.",
            targetDurationMs: 800,
          },
        ]),
      })
      .mockResolvedValueOnce({
        text: "```json\n[\n  {\n    \"id\": \"segment-3\",\n    \"translatedText\": \"Trzeci.\",\n    \"targetDurationMs\": 900\n  }\n]",
      });
    const progressReporter = vi.fn();

    const provider = new GeminiTranslationProvider({
      apiKey: "gemini-key",
      model: "gemini-2.5-flash",
      client: {
        models: {
          generateContent,
        },
      } as never,
      maxSegmentsPerBatch: 2,
      progressReporter,
    });

    const result = await provider.translate(
      [
        {
          id: "segment-1",
          speakerId: "speaker-1",
          startMs: 0,
          endMs: 1000,
          sourceText: "One.",
          languageCode: "en-US",
          confidence: 0.9,
          words: [],
        },
        {
          id: "segment-2",
          speakerId: "speaker-1",
          startMs: 1000,
          endMs: 2000,
          sourceText: "Two.",
          languageCode: "en-US",
          confidence: 0.9,
          words: [],
        },
        {
          id: "segment-3",
          speakerId: "speaker-1",
          startMs: 2000,
          endMs: 3000,
          sourceText: "Three.",
          languageCode: "en-US",
          confidence: 0.9,
          words: [],
        },
      ],
      "pl-PL",
      {
        sourceLanguage: "en-US",
        targetLanguage: "pl-PL",
        mode: "normal",
      },
    );

    expect(generateContent).toHaveBeenCalledTimes(2);
    expect(progressReporter).toHaveBeenCalledWith(
      "Translating 3 segments in 2 batches (normal mode).",
    );
    expect(progressReporter).toHaveBeenCalledWith(
      "Translating batch 1/2 (2 segments, normal mode).",
    );
    expect(progressReporter).toHaveBeenCalledWith(
      "Translating batch 2/2 (1 segment, normal mode).",
    );
    expect(result.map((segment) => segment.id)).toEqual([
      "segment-1",
      "segment-2",
      "segment-3",
    ]);
  });

  it("repairs incomplete rows from a translation batch", async () => {
    const generateContent = vi
      .fn()
      .mockResolvedValueOnce({
        text: JSON.stringify([
          {
            id: "segment-1",
            translatedText: "Pierwszy.",
            targetDurationMs: 700,
          },
          {
            id: "segment-2",
            translatedText: "",
            targetDurationMs: 800,
          },
        ]),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify([
          {
            id: "segment-2",
            translatedText: "Drugi.",
            targetDurationMs: 820,
          },
        ]),
      });
    const progressReporter = vi.fn();

    const provider = new GeminiTranslationProvider({
      apiKey: "gemini-key",
      model: "gemini-2.5-flash",
      client: {
        models: {
          generateContent,
        },
      } as never,
      maxSegmentsPerBatch: 2,
      progressReporter,
    });

    const result = await provider.translate(
      [
        {
          id: "segment-1",
          speakerId: "speaker-1",
          startMs: 0,
          endMs: 1000,
          sourceText: "One.",
          languageCode: "en-US",
          confidence: 0.9,
          words: [],
        },
        {
          id: "segment-2",
          speakerId: "speaker-1",
          startMs: 1000,
          endMs: 2000,
          sourceText: "Two.",
          languageCode: "en-US",
          confidence: 0.9,
          words: [],
        },
      ],
      "pl-PL",
      {
        sourceLanguage: "en-US",
        targetLanguage: "pl-PL",
        mode: "normal",
      },
    );

    expect(generateContent).toHaveBeenCalledTimes(2);
    expect(progressReporter).toHaveBeenCalledWith(
      "Repairing 1 incomplete translation.",
    );
    expect(result).toEqual([
      {
        id: "segment-1",
        translatedText: "Pierwszy.",
        targetDurationMs: 700,
        fitStrategy: "preserve",
      },
      {
        id: "segment-2",
        translatedText: "Drugi.",
        targetDurationMs: 820,
        fitStrategy: "preserve",
      },
    ]);
  });

  it("splits malformed translation batches into smaller requests", async () => {
    const generateContent = vi
      .fn()
      .mockResolvedValueOnce({
        text: '[{"id":"segment-1","translatedText":"Pierwszy.',
      })
      .mockResolvedValueOnce({
        text: JSON.stringify([
          {
            id: "segment-1",
            translatedText: "Pierwszy.",
            targetDurationMs: 700,
          },
          {
            id: "segment-2",
            translatedText: "Drugi.",
            targetDurationMs: 720,
          },
        ]),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify([
          {
            id: "segment-3",
            translatedText: "Trzeci.",
            targetDurationMs: 740,
          },
        ]),
      });
    const progressReporter = vi.fn();

    const provider = new GeminiTranslationProvider({
      apiKey: "gemini-key",
      model: "gemini-2.5-flash-lite",
      client: {
        models: {
          generateContent,
        },
      } as never,
      maxSegmentsPerBatch: 3,
      progressReporter,
    });

    const result = await provider.translate(
      [
        {
          id: "segment-1",
          speakerId: "speaker-1",
          startMs: 0,
          endMs: 1000,
          sourceText: "One.",
          languageCode: "en-US",
          confidence: 0.9,
          words: [],
        },
        {
          id: "segment-2",
          speakerId: "speaker-1",
          startMs: 1000,
          endMs: 2000,
          sourceText: "Two.",
          languageCode: "en-US",
          confidence: 0.9,
          words: [],
        },
        {
          id: "segment-3",
          speakerId: "speaker-1",
          startMs: 2000,
          endMs: 3000,
          sourceText: "Three.",
          languageCode: "en-US",
          confidence: 0.9,
          words: [],
        },
      ],
      "pl-PL",
      {
        sourceLanguage: "en-US",
        targetLanguage: "pl-PL",
        mode: "normal",
      },
    );

    expect(generateContent).toHaveBeenCalledTimes(3);
    expect(progressReporter).toHaveBeenCalledWith(
      "Splitting 3-segment batch into smaller translation requests after malformed model output.",
    );
    expect(result.map((segment) => segment.translatedText)).toEqual([
      "Pierwszy.",
      "Drugi.",
      "Trzeci.",
    ]);
  });
});
