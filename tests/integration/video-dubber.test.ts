import path from "node:path";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { describe, expect, it, afterEach, vi } from "vitest";

import { MissingDependencyError } from "../../src/errors.js";
import { VideoDubber, type MediaAdapter } from "../../src/pipeline/video-dubber.js";
import { ensureDir } from "../../src/util/fs.js";
import {
  makeTranscriptSegment,
  MockMediaAdapter,
  MockSpeechSynthesisProvider,
  MockSpeechToTextProvider,
  MockTranslationProvider,
} from "../helpers/mocks.js";

const tempDirs: string[] = [];
const originalPath = process.env.PATH;

afterEach(async () => {
  process.env.PATH = originalPath;
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tempDirs.length = 0;
});

describe("VideoDubber", () => {
  it("runs end-to-end with mocked providers and writes a manifest", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "video-translator-test-"));
    tempDirs.push(workspace);

    const inputVideoPath = path.join(workspace, "input.mp4");
    const outputVideoPath = path.join(workspace, "output.mp4");
    const manifestPath = path.join(workspace, "manifest.json");
    await writeFile(inputVideoPath, "video");

    const segments = [
      makeTranscriptSegment({ id: "segment-1", startMs: 0, endMs: 1200 }),
      makeTranscriptSegment({
        id: "segment-2",
        speakerId: "speaker-2",
        startMs: 1800,
        endMs: 3000,
        sourceText: "How are you?",
        words: [
          { text: "How", startMs: 1800, endMs: 2050, speakerId: "speaker-2" },
          { text: "are", startMs: 2100, endMs: 2350, speakerId: "speaker-2" },
          { text: "you?", startMs: 2400, endMs: 2700, speakerId: "speaker-2" },
        ],
      }),
    ];

    const translationProvider = new MockTranslationProvider((inputSegments, context) =>
      inputSegments.map((segment) => ({
        id: segment.id,
        translatedText:
          context.mode === "condense" ? "Krotko." : `PL: ${segment.sourceText}`,
        fitStrategy: "preserve",
        targetDurationMs: context.mode === "condense" ? 800 : 2000,
      })),
    );
    const mediaAdapter = new MockMediaAdapter();
    const progressReporter = vi.fn();
    const dubber = new VideoDubber({
      speechToTextProvider: new MockSpeechToTextProvider(segments),
      translationProvider,
      speechSynthesisProvider: new MockSpeechSynthesisProvider((text) =>
        text.startsWith("Krotko") ? 800 : 2000,
      ),
      getCostSummary: () => ({
        currency: "USD",
        estimatedTotalUsd: 0.12,
        lineItems: [],
      }),
      mediaAdapter,
      progressReporter,
    });

    const manifest = await dubber.dub({
      inputVideoPath,
      outputVideoPath,
      targetLanguage: "pl-PL",
      manifestPath,
      keepTemp: true,
      originalVolume: 0.2,
    });

    expect(manifest.sourceLanguage).toBe("en-US");
    expect(manifest.segments).toHaveLength(2);
    expect(mediaAdapter.mixedOutputs[0]?.duckingWindows).toEqual([
      { startMs: 0, endMs: 900 },
      { startMs: 1800, endMs: 2700 },
    ]);

    const manifestContent = JSON.parse(await readFile(manifestPath, "utf8"));
    expect(manifestContent.outputVideoPath).toBe(outputVideoPath);
    expect(progressReporter).toHaveBeenCalledWith("Checking ffmpeg dependencies.");
    expect(progressReporter).toHaveBeenCalledWith("Mixing dubbed audio.");
    expect(progressReporter).toHaveBeenCalledWith("Writing manifest.");
    expect(manifest.costSummary?.estimatedTotalUsd).toBe(0.12);
  });

  it("supports dry runs without synthesis or muxing", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "video-translator-test-"));
    tempDirs.push(workspace);

    const inputVideoPath = path.join(workspace, "input.mp4");
    const manifestPath = path.join(workspace, "manifest.json");
    await writeFile(inputVideoPath, "video");

    const mediaAdapter = new MockMediaAdapter();
    const dubber = new VideoDubber({
      speechToTextProvider: new MockSpeechToTextProvider([makeTranscriptSegment()]),
      translationProvider: new MockTranslationProvider((segments) =>
        segments.map((segment) => ({
          id: segment.id,
          translatedText: "Czesc.",
          fitStrategy: "preserve",
          targetDurationMs: 900,
        })),
      ),
      speechSynthesisProvider: new MockSpeechSynthesisProvider(() => 900),
      mediaAdapter,
    });

    const manifest = await dubber.dub({
      inputVideoPath,
      outputVideoPath: path.join(workspace, "unused.mp4"),
      targetLanguage: "pl-PL",
      manifestPath,
      keepTemp: true,
      originalVolume: 0.2,
      dryRun: true,
    });

    expect(manifest.warnings[0]).toMatch(/Dry run/);
    expect(mediaAdapter.mixedOutputs).toHaveLength(0);
    expect(mediaAdapter.muxOutputs).toHaveLength(0);
    expect(manifest.segments[0]?.synthesizedClip).toBeUndefined();
  });

  it("rescues condensed segments with a stronger tempo adjustment", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "video-translator-test-"));
    tempDirs.push(workspace);

    const inputVideoPath = path.join(workspace, "input.mp4");
    const outputVideoPath = path.join(workspace, "output.mp4");
    await writeFile(inputVideoPath, "video");

    const nextSegment = makeTranscriptSegment({
      id: "segment-2",
      speakerId: "speaker-2",
      startMs: 1100,
      endMs: 2000,
      sourceText: "Next line.",
      words: [
        { text: "Next", startMs: 1100, endMs: 1450, speakerId: "speaker-2" },
        { text: "line.", startMs: 1500, endMs: 2000, speakerId: "speaker-2" },
      ],
    });

    const speechSynthesisProvider = new MockSpeechSynthesisProvider((text) =>
      text === "Krotko." ? 1210 : 1800,
    );
    const mediaAdapter = new MockMediaAdapter(speechSynthesisProvider.durations);
    const translationProvider = new MockTranslationProvider((segments, context) =>
      segments.map((segment) => ({
        id: segment.id,
        translatedText: context.mode === "condense" ? "Krotko." : "To jest za dlugie.",
        fitStrategy: "preserve",
        targetDurationMs: context.mode === "condense" ? 1210 : 1800,
      })),
    );
    const dubber = new VideoDubber({
      speechToTextProvider: new MockSpeechToTextProvider([
        makeTranscriptSegment(),
        nextSegment,
      ]),
      translationProvider,
      speechSynthesisProvider,
      mediaAdapter,
    });

    const manifest = await dubber.dub({
      inputVideoPath,
      outputVideoPath,
      targetLanguage: "pl-PL",
      originalVolume: 0.2,
    });

    expect(manifest.segments[0]?.synthesizedClip?.actualDurationMs).toBeLessThanOrEqual(1100);
    expect(manifest.segments[0]?.synthesizedClip?.speakingRate).toBeGreaterThan(1);
    expect(["preserve", "spill-into-silence"]).toContain(
      manifest.segments[0]?.translation.fitStrategy,
    );
  });

  it("rescues short real-world lines that need about 1.41x tempo", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "video-translator-test-"));
    tempDirs.push(workspace);

    const inputVideoPath = path.join(workspace, "input.mp4");
    const outputVideoPath = path.join(workspace, "output.mp4");
    await writeFile(inputVideoPath, "video");

    const transcript = makeTranscriptSegment({
      startMs: 221840,
      endMs: 223200,
      sourceText: "Dung buong ma Camera.",
      words: [
        { text: "Dung", startMs: 221840, endMs: 222040, speakerId: "speaker-1" },
        { text: "buong", startMs: 222040, endMs: 222320, speakerId: "speaker-1" },
        { text: "ma", startMs: 222320, endMs: 222560, speakerId: "speaker-1" },
        { text: "Camera.", startMs: 222560, endMs: 223200, speakerId: "speaker-1" },
      ],
    });
    const nextSegment = makeTranscriptSegment({
      id: "segment-2",
      startMs: 223720,
      endMs: 225160,
      sourceText: "Ban moi kiem tra co mot qua trung.",
      words: [
        { text: "Ban", startMs: 223720, endMs: 223940, speakerId: "speaker-1" },
        { text: "moi", startMs: 223940, endMs: 224200, speakerId: "speaker-1" },
        { text: "kiem", startMs: 224200, endMs: 224480, speakerId: "speaker-1" },
        { text: "tra", startMs: 224480, endMs: 224720, speakerId: "speaker-1" },
        { text: "co", startMs: 224720, endMs: 224920, speakerId: "speaker-1" },
        { text: "mot", startMs: 224920, endMs: 225040, speakerId: "speaker-1" },
        { text: "qua", startMs: 225040, endMs: 225100, speakerId: "speaker-1" },
        { text: "trung.", startMs: 225100, endMs: 225160, speakerId: "speaker-1" },
      ],
    });

    const speechSynthesisProvider = new MockSpeechSynthesisProvider((text) =>
      text === "Nie puszczaj, Camera!" ? 1920 : 2000,
    );
    const mediaAdapter = new MockMediaAdapter(speechSynthesisProvider.durations);
    const translationProvider = new MockTranslationProvider((segments, context) =>
      segments.map((segment) => ({
        id: segment.id,
        translatedText:
          context.mode === "condense" ? "Nie puszczaj, Camera!" : "Nie poddawaj sie, Camera!",
        fitStrategy: "preserve",
        targetDurationMs: context.mode === "condense" ? 1920 : 2000,
      })),
    );
    const dubber = new VideoDubber({
      speechToTextProvider: new MockSpeechToTextProvider([transcript, nextSegment]),
      translationProvider,
      speechSynthesisProvider,
      mediaAdapter,
    });

    const manifest = await dubber.dub({
      inputVideoPath,
      outputVideoPath,
      targetLanguage: "pl-PL",
      originalVolume: 0.2,
    });

    expect(manifest.segments[0]?.synthesizedClip?.actualDurationMs).toBeLessThanOrEqual(1905);
    expect(manifest.segments[0]?.synthesizedClip?.speakingRate).toBeGreaterThan(1);
    expect(["preserve", "spill-into-silence"]).toContain(
      manifest.segments[0]?.translation.fitStrategy,
    );
  });

  it("rescues very short lines with a higher last-resort tempo cap", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "video-translator-test-"));
    tempDirs.push(workspace);

    const inputVideoPath = path.join(workspace, "input.mp4");
    const outputVideoPath = path.join(workspace, "output.mp4");
    await writeFile(inputVideoPath, "video");

    const transcript = makeTranscriptSegment({
      startMs: 225360,
      endMs: 226120,
      sourceText: "Dizy noi dung a.",
      words: [
        { text: "Dizy", startMs: 225360, endMs: 225580, speakerId: "speaker-1" },
        { text: "noi", startMs: 225580, endMs: 225760, speakerId: "speaker-1" },
        { text: "dung", startMs: 225760, endMs: 225940, speakerId: "speaker-1" },
        { text: "a.", startMs: 225940, endMs: 226120, speakerId: "speaker-1" },
      ],
    });
    const nextSegment = makeTranscriptSegment({
      id: "segment-2",
      startMs: 226600,
      endMs: 228080,
      sourceText: "Tui minh se giup ban tim them trung.",
      words: [
        { text: "Tui", startMs: 226600, endMs: 226780, speakerId: "speaker-1" },
        { text: "minh", startMs: 226780, endMs: 226980, speakerId: "speaker-1" },
        { text: "se", startMs: 226980, endMs: 227120, speakerId: "speaker-1" },
        { text: "giup", startMs: 227120, endMs: 227320, speakerId: "speaker-1" },
        { text: "ban", startMs: 227320, endMs: 227500, speakerId: "speaker-1" },
        { text: "tim", startMs: 227500, endMs: 227680, speakerId: "speaker-1" },
        { text: "them", startMs: 227680, endMs: 227880, speakerId: "speaker-1" },
        { text: "trung.", startMs: 227880, endMs: 228080, speakerId: "speaker-1" },
      ],
    });

    const speechSynthesisProvider = new MockSpeechSynthesisProvider((text) =>
      text === "Dizy ma racje." ? 1600 : 1900,
    );
    const mediaAdapter = new MockMediaAdapter(speechSynthesisProvider.durations);
    const translationProvider = new MockTranslationProvider((segments, context) =>
      segments.map((segment) => ({
        id: segment.id,
        translatedText: context.mode === "condense" ? "Dizy ma racje." : "Dizy zdecydowanie ma racje.",
        fitStrategy: "preserve",
        targetDurationMs: context.mode === "condense" ? 1600 : 1900,
      })),
    );
    const dubber = new VideoDubber({
      speechToTextProvider: new MockSpeechToTextProvider([transcript, nextSegment]),
      translationProvider,
      speechSynthesisProvider,
      mediaAdapter,
    });

    const manifest = await dubber.dub({
      inputVideoPath,
      outputVideoPath,
      targetLanguage: "pl-PL",
      originalVolume: 0.2,
    });

    expect(manifest.segments[0]?.synthesizedClip?.actualDurationMs).toBeLessThanOrEqual(1240);
    expect(manifest.segments[0]?.synthesizedClip?.speakingRate).toBeGreaterThan(1);
    expect(["preserve", "spill-into-silence"]).toContain(
      manifest.segments[0]?.translation.fitStrategy,
    );
  });

  it("rescues tiny interjections by spilling into the following silence", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "video-translator-test-"));
    tempDirs.push(workspace);

    const inputVideoPath = path.join(workspace, "input.mp4");
    const outputVideoPath = path.join(workspace, "output.mp4");
    await writeFile(inputVideoPath, "video");

    const transcript = makeTranscriptSegment({
      startMs: 247000,
      endMs: 247080,
      sourceText: "Wow!",
      words: [{ text: "Wow!", startMs: 247000, endMs: 247080, speakerId: "speaker-1" }],
    });
    const nextSegment = makeTranscriptSegment({
      id: "segment-2",
      startMs: 247920,
      endMs: 249040,
      sourceText: "Cua minh cung vay.",
      words: [
        { text: "Cua", startMs: 247920, endMs: 248180, speakerId: "speaker-1" },
        { text: "minh", startMs: 248180, endMs: 248460, speakerId: "speaker-1" },
        { text: "cung", startMs: 248460, endMs: 248740, speakerId: "speaker-1" },
        { text: "vay.", startMs: 248740, endMs: 249040, speakerId: "speaker-1" },
      ],
    });

    const speechSynthesisProvider = new MockSpeechSynthesisProvider((text) =>
      text === "Wow!" ? 960 : 900,
    );
    const mediaAdapter = new MockMediaAdapter(speechSynthesisProvider.durations);
    const translationProvider = new MockTranslationProvider((segments) =>
      segments.map((segment) => ({
        id: segment.id,
        translatedText: "Wow!",
        fitStrategy: "preserve",
        targetDurationMs: 80,
      })),
    );
    const dubber = new VideoDubber({
      speechToTextProvider: new MockSpeechToTextProvider([transcript, nextSegment]),
      translationProvider,
      speechSynthesisProvider,
      mediaAdapter,
    });

    const manifest = await dubber.dub({
      inputVideoPath,
      outputVideoPath,
      targetLanguage: "pl-PL",
      originalVolume: 0.2,
    });

    expect(manifest.segments[0]?.synthesizedClip?.actualDurationMs).toBe(920);
    expect(manifest.segments[0]?.synthesizedClip?.speakingRate).toBe(1.043);
    expect(manifest.segments[0]?.translation.fitStrategy).toBe("spill-into-silence");
  });

  it("rescues ultra-short interjections with a higher micro-segment tempo cap", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "video-translator-test-"));
    tempDirs.push(workspace);

    const inputVideoPath = path.join(workspace, "input.mp4");
    const outputVideoPath = path.join(workspace, "output.mp4");
    await writeFile(inputVideoPath, "video");

    const transcript = makeTranscriptSegment({
      startMs: 0,
      endMs: 80,
      sourceText: "Ha!",
      words: [{ text: "Ha!", startMs: 0, endMs: 80, speakerId: "speaker-1" }],
    });
    const nextSegment = makeTranscriptSegment({
      id: "segment-2",
      speakerId: "speaker-2",
      startMs: 80,
      endMs: 900,
      sourceText: "Next.",
      words: [{ text: "Next.", startMs: 80, endMs: 900, speakerId: "speaker-2" }],
    });

    const speechSynthesisProvider = new MockSpeechSynthesisProvider((text) =>
      text === "Ha!" ? 280 : 800,
    );
    const mediaAdapter = new MockMediaAdapter(speechSynthesisProvider.durations);
    const translationProvider = new MockTranslationProvider((segments) =>
      segments.map((segment) => ({
        id: segment.id,
        translatedText: "Ha!",
        fitStrategy: "preserve",
        targetDurationMs: 80,
      })),
    );
    const dubber = new VideoDubber({
      speechToTextProvider: new MockSpeechToTextProvider([transcript, nextSegment]),
      translationProvider,
      speechSynthesisProvider,
      mediaAdapter,
    });

    const manifest = await dubber.dub({
      inputVideoPath,
      outputVideoPath,
      targetLanguage: "pl-PL",
      originalVolume: 0.2,
    });

    expect(manifest.segments[0]?.synthesizedClip?.actualDurationMs).toBe(80);
    expect(manifest.segments[0]?.synthesizedClip?.speakingRate).toBe(3.5);
    expect(manifest.segments[0]?.translation.fitStrategy).toBe("preserve");
  });

  it("rescues impossible-looking one-word reactions with an extreme micro cap", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "video-translator-test-"));
    tempDirs.push(workspace);

    const inputVideoPath = path.join(workspace, "input.mp4");
    const outputVideoPath = path.join(workspace, "output.mp4");
    await writeFile(inputVideoPath, "video");

    const transcript = makeTranscriptSegment({
      startMs: 0,
      endMs: 80,
      sourceText: "Wow!",
      words: [{ text: "Wow!", startMs: 0, endMs: 80, speakerId: "speaker-1" }],
    });
    const nextSegment = makeTranscriptSegment({
      id: "segment-2",
      speakerId: "speaker-2",
      startMs: 80,
      endMs: 1000,
      sourceText: "Next.",
      words: [{ text: "Next.", startMs: 80, endMs: 1000, speakerId: "speaker-2" }],
    });

    const speechSynthesisProvider = new MockSpeechSynthesisProvider((text) =>
      text === "Wow!" ? 840 : 800,
    );
    const mediaAdapter = new MockMediaAdapter(speechSynthesisProvider.durations);
    const translationProvider = new MockTranslationProvider((segments) =>
      segments.map((segment) => ({
        id: segment.id,
        translatedText: "Wow!",
        fitStrategy: "preserve",
        targetDurationMs: 80,
      })),
    );
    const dubber = new VideoDubber({
      speechToTextProvider: new MockSpeechToTextProvider([transcript, nextSegment]),
      translationProvider,
      speechSynthesisProvider,
      mediaAdapter,
    });

    const manifest = await dubber.dub({
      inputVideoPath,
      outputVideoPath,
      targetLanguage: "pl-PL",
      originalVolume: 0.2,
    });

    expect(manifest.segments[0]?.synthesizedClip?.actualDurationMs).toBe(80);
    expect(manifest.segments[0]?.synthesizedClip?.speakingRate).toBe(10.5);
    expect(manifest.segments[0]?.translation.fitStrategy).toBe("preserve");
  });

  it("rescues short one-word interjections with the interjection tempo cap", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "video-translator-test-"));
    tempDirs.push(workspace);

    const inputVideoPath = path.join(workspace, "input.mp4");
    const outputVideoPath = path.join(workspace, "output.mp4");
    await writeFile(inputVideoPath, "video");

    const transcript = makeTranscriptSegment({
      startMs: 0,
      endMs: 160,
      sourceText: "Den!",
      words: [{ text: "Den!", startMs: 0, endMs: 160, speakerId: "speaker-1" }],
    });
    const nextSegment = makeTranscriptSegment({
      id: "segment-2",
      speakerId: "speaker-2",
      startMs: 200,
      endMs: 1000,
      sourceText: "Next.",
      words: [{ text: "Next.", startMs: 200, endMs: 1000, speakerId: "speaker-2" }],
    });

    const speechSynthesisProvider = new MockSpeechSynthesisProvider((text) =>
      text === "Czołem!" ? 840 : 800,
    );
    const mediaAdapter = new MockMediaAdapter(speechSynthesisProvider.durations);
    const translationProvider = new MockTranslationProvider((segments) =>
      segments.map((segment) => ({
        id: segment.id,
        translatedText: "Czołem!",
        fitStrategy: "preserve",
        targetDurationMs: 160,
      })),
    );
    const dubber = new VideoDubber({
      speechToTextProvider: new MockSpeechToTextProvider([transcript, nextSegment]),
      translationProvider,
      speechSynthesisProvider,
      mediaAdapter,
    });

    const manifest = await dubber.dub({
      inputVideoPath,
      outputVideoPath,
      targetLanguage: "pl-PL",
      originalVolume: 0.2,
    });

    expect(manifest.segments[0]?.synthesizedClip?.actualDurationMs).toBeLessThanOrEqual(200);
    expect(manifest.segments[0]?.synthesizedClip?.speakingRate).toBeGreaterThan(4);
    expect(["preserve", "spill-into-silence"]).toContain(
      manifest.segments[0]?.translation.fitStrategy,
    );
  });

  it("applies a last-chance tempo fit for condensed lines that still barely miss", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "video-translator-test-"));
    tempDirs.push(workspace);

    const inputVideoPath = path.join(workspace, "input.mp4");
    const outputVideoPath = path.join(workspace, "output.mp4");
    await writeFile(inputVideoPath, "video");

    const transcript = makeTranscriptSegment({
      startMs: 0,
      endMs: 1120,
      sourceText: "Is this my package? Oh!",
      words: [
        { text: "Is", startMs: 0, endMs: 140, speakerId: "speaker-1" },
        { text: "this", startMs: 140, endMs: 300, speakerId: "speaker-1" },
        { text: "my", startMs: 300, endMs: 420, speakerId: "speaker-1" },
        { text: "package?", startMs: 420, endMs: 900, speakerId: "speaker-1" },
        { text: "Oh!", startMs: 920, endMs: 1120, speakerId: "speaker-1" },
      ],
    });
    const nextSegment = makeTranscriptSegment({
      id: "segment-2",
      startMs: 1920,
      endMs: 2800,
      sourceText: "Next line.",
      words: [{ text: "Next.", startMs: 1920, endMs: 2400, speakerId: "speaker-2" }],
    });

    const speechSynthesisProvider = new MockSpeechSynthesisProvider((text) => {
      if (text === "Paczka? O!") {
        return 3100;
      }

      if (text === "Dalej.") {
        return 700;
      }

      return 3600;
    });
    const mediaAdapter = new MockMediaAdapter(speechSynthesisProvider.durations);
    const translationProvider = new MockTranslationProvider((segments, context) =>
      segments.map((segment) => ({
        id: segment.id,
        translatedText:
          segment.id === "segment-2"
            ? "Dalej."
            : context.mode === "condense"
            ? "Paczka? O!"
            : "Czy to moja paczka? O!",
        fitStrategy: "preserve",
        targetDurationMs:
          segment.id === "segment-2"
            ? 700
            : context.mode === "condense"
            ? 3100
            : 3600,
      })),
    );
    const dubber = new VideoDubber({
      speechToTextProvider: new MockSpeechToTextProvider([transcript, nextSegment]),
      translationProvider,
      speechSynthesisProvider,
      mediaAdapter,
    });

    const manifest = await dubber.dub({
      inputVideoPath,
      outputVideoPath,
      targetLanguage: "pl-PL",
      originalVolume: 0.2,
    });

    expect(manifest.segments[0]?.synthesizedClip?.actualDurationMs).toBeLessThanOrEqual(1920);
    expect(manifest.segments[0]?.synthesizedClip?.speakingRate).toBeGreaterThan(1.5);
    expect(manifest.segments[0]?.translation.fitStrategy).toBe("spill-into-silence");
  });

  it("uses distinct files when a segment needs multiple tempo passes", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "video-translator-test-"));
    tempDirs.push(workspace);

    const inputVideoPath = path.join(workspace, "input.mp4");
    const outputVideoPath = path.join(workspace, "output.mp4");
    await writeFile(inputVideoPath, "video");

    const transcript = makeTranscriptSegment({
      startMs: 0,
      endMs: 1000,
      sourceText: "That still is too long.",
    });
    const nextSegment = makeTranscriptSegment({
      id: "segment-2",
      startMs: 1400,
      endMs: 2200,
      sourceText: "Next line.",
    });

    class TrackingMediaAdapter implements MediaAdapter {
      public readonly tempoCalls: Array<{ inputAudioPath: string; outputAudioPath: string }> = [];
      public readonly audioDurations = new Map<string, number>(speechSynthesisProvider.durations);

      async ensureDependencies(): Promise<void> {}

      async extractMonoAudio(_sourceVideoPath: string, outputDir: string): Promise<string> {
        await ensureDir(outputDir);
        const audioPath = path.join(outputDir, "source.wav");
        await writeFile(audioPath, "audio");
        this.audioDurations.set(audioPath, 1000);
        return audioPath;
      }

      async probeDurationMs(filePath: string): Promise<number> {
        return this.audioDurations.get(filePath) ?? 1000;
      }

      async changeAudioTempo(
        inputAudioPath: string,
        outputAudioPath: string,
        speedMultiplier: number,
      ): Promise<void> {
        this.tempoCalls.push({ inputAudioPath, outputAudioPath });
        await writeFile(outputAudioPath, "tempo");

        const nextDurationMs = this.tempoCalls.length === 1 ? 1450 : 1000;
        this.audioDurations.set(outputAudioPath, nextDurationMs);
        this.audioDurations.set(inputAudioPath, this.audioDurations.get(inputAudioPath) ?? 1700);
        expect(speedMultiplier).toBeGreaterThan(1);
      }

      async mixDubbedAudio(params: {
        originalAudioPath: string;
        synthesizedClips: Array<{ audioPath: string; startMs: number }>;
        duckingWindows: Array<{ startMs: number; endMs: number }>;
        outputAudioPath: string;
        originalVolume: number;
      }): Promise<void> {
        await writeFile(params.outputAudioPath, "mixed");
      }

      async muxVideoWithAudio(params: {
        inputVideoPath: string;
        mixedAudioPath: string;
        outputVideoPath: string;
      }): Promise<void> {
        await writeFile(params.outputVideoPath, "video");
      }
    }

    const speechSynthesisProvider = new MockSpeechSynthesisProvider(() => 1700);
    const mediaAdapter = new TrackingMediaAdapter();
    const translationProvider = new MockTranslationProvider((segments, context) =>
      segments.map((segment) => ({
        id: segment.id,
        translatedText:
          context.mode === "condense" ? "Still too long." : "Definitely still too long.",
        fitStrategy: "preserve",
        targetDurationMs: 1700,
      })),
    );
    const dubber = new VideoDubber({
      speechToTextProvider: new MockSpeechToTextProvider([transcript, nextSegment]),
      translationProvider,
      speechSynthesisProvider,
      mediaAdapter,
    });

    const manifest = await dubber.dub({
      inputVideoPath,
      outputVideoPath,
      targetLanguage: "pl-PL",
      originalVolume: 0.2,
    });

    expect(mediaAdapter.tempoCalls.length).toBeGreaterThanOrEqual(2);
    expect(mediaAdapter.tempoCalls[0]?.outputAudioPath).not.toBe(
      mediaAdapter.tempoCalls[0]?.inputAudioPath,
    );
    expect(mediaAdapter.tempoCalls[1]?.outputAudioPath).not.toBe(
      mediaAdapter.tempoCalls[1]?.inputAudioPath,
    );
    expect(
      new Set(mediaAdapter.tempoCalls.map((call) => call.outputAudioPath)).size,
    ).toBe(mediaAdapter.tempoCalls.length);
    expect(manifest.segments[0]?.synthesizedClip?.audioPath).toMatch(
      /segment-1-tempo-\d+\.wav$/,
    );
    expect(manifest.segments[0]?.synthesizedClip?.actualDurationMs).toBe(1000);
  });

  it("fails early when ffmpeg is unavailable in the default adapter", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "video-translator-test-"));
    tempDirs.push(workspace);

    const inputVideoPath = path.join(workspace, "input.mp4");
    await writeFile(inputVideoPath, "video");
    process.env.PATH = "";

    const dubber = new VideoDubber({
      speechToTextProvider: new MockSpeechToTextProvider([]),
      translationProvider: new MockTranslationProvider(() => []),
      speechSynthesisProvider: new MockSpeechSynthesisProvider(() => 0),
    });

    await expect(
      dubber.dub({
        inputVideoPath,
        outputVideoPath: path.join(workspace, "output.mp4"),
        targetLanguage: "pl-PL",
        originalVolume: 0.2,
      }),
    ).rejects.toBeInstanceOf(MissingDependencyError);
  });

  it("resumes from persisted workspace artifacts after a failure", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "video-translator-test-"));
    tempDirs.push(workspace);

    const inputVideoPath = path.join(workspace, "input.mp4");
    const workspaceDir = path.join(workspace, "input");
    const outputVideoPath = path.join(workspaceDir, "result.mp4");
    await writeFile(inputVideoPath, "video");

    const transcriptSegments = [
      makeTranscriptSegment({ id: "raw-1", startMs: 0, endMs: 1200 }),
      makeTranscriptSegment({
        id: "raw-2",
        speakerId: "speaker-2",
        startMs: 1800,
        endMs: 3000,
        sourceText: "How are you?",
        words: [
          { text: "How", startMs: 1800, endMs: 2050, speakerId: "speaker-2" },
          { text: "are", startMs: 2100, endMs: 2350, speakerId: "speaker-2" },
          { text: "you?", startMs: 2400, endMs: 2700, speakerId: "speaker-2" },
        ],
      }),
    ];

    const durations = new Map<string, number>();
    const mediaAdapter = new MockMediaAdapter(durations);
    const firstTranscribe = vi.fn(async () => ({
      sourceLanguage: "en-US",
      segments: transcriptSegments,
    }));
    const firstTranslate = vi.fn(async (segments) =>
      segments.map((segment: { id: string; sourceText: string }) => ({
        id: segment.id,
        translatedText: `PL: ${segment.sourceText}`,
        fitStrategy: "preserve" as const,
        targetDurationMs: 900,
      })),
    );
    let firstSynthesisCalls = 0;
    const failingSynthesisProvider = {
      async synthesize(
        segment: { id: string },
        translation: { translatedText: string },
        voiceProfile: { speakingRate: number; voiceName: string },
        options: { outputDir: string },
      ) {
        firstSynthesisCalls += 1;
        if (segment.id === "segment-2") {
          throw new Error("synthetic failure");
        }

        await ensureDir(options.outputDir);
        const audioPath = path.join(options.outputDir, `${segment.id}.wav`);
        await writeFile(audioPath, translation.translatedText);
        durations.set(audioPath, 900);

        return {
          segmentId: segment.id,
          audioPath,
          actualDurationMs: 900,
          speakingRate: voiceProfile.speakingRate,
          voiceName: voiceProfile.voiceName,
        };
      },
    };

    const firstDubber = new VideoDubber({
      speechToTextProvider: { transcribe: firstTranscribe },
      translationProvider: { translate: firstTranslate },
      speechSynthesisProvider: failingSynthesisProvider,
      mediaAdapter,
    });

    await expect(
      firstDubber.dub({
        inputVideoPath,
        outputVideoPath,
        workspaceDir,
        targetLanguage: "pl-PL",
        originalVolume: 0.2,
      }),
    ).rejects.toThrow("synthetic failure");

    const secondTranscribe = vi.fn(async () => {
      throw new Error("transcribe should not run");
    });
    const secondTranslate = vi.fn(async () => {
      throw new Error("normal translation should not run");
    });
    const secondSynthesize = vi.fn(
      async (
        segment: { id: string },
        translation: { translatedText: string },
        voiceProfile: { speakingRate: number; voiceName: string },
        options: { outputDir: string },
      ) => {
        await ensureDir(options.outputDir);
        const audioPath = path.join(options.outputDir, `${segment.id}.wav`);
        await writeFile(audioPath, translation.translatedText);
        durations.set(audioPath, 900);

        return {
          segmentId: segment.id,
          audioPath,
          actualDurationMs: 900,
          speakingRate: voiceProfile.speakingRate,
          voiceName: voiceProfile.voiceName,
        };
      },
    );

    const secondDubber = new VideoDubber({
      speechToTextProvider: { transcribe: secondTranscribe },
      translationProvider: { translate: secondTranslate },
      speechSynthesisProvider: { synthesize: secondSynthesize },
      mediaAdapter,
    });

    const manifest = await secondDubber.dub({
      inputVideoPath,
      outputVideoPath,
      workspaceDir,
      targetLanguage: "pl-PL",
      originalVolume: 0.2,
    });

    expect(firstTranscribe).toHaveBeenCalledTimes(1);
    expect(firstTranslate).toHaveBeenCalledTimes(1);
    expect(firstSynthesisCalls).toBe(2);
    expect(secondTranscribe).not.toHaveBeenCalled();
    expect(secondTranslate).not.toHaveBeenCalled();
    expect(secondSynthesize).toHaveBeenCalledTimes(1);
    expect(manifest.segments).toHaveLength(2);
  });

  it("checkpoints translated slices and resumes from the remaining segments", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "video-translator-test-"));
    tempDirs.push(workspace);

    const inputVideoPath = path.join(workspace, "input.mp4");
    const workspaceDir = path.join(workspace, "input");
    const outputVideoPath = path.join(workspaceDir, "result.mp4");
    const translationsPath = path.join(workspaceDir, "translations.json");
    await writeFile(inputVideoPath, "video");

    const transcriptSegments = Array.from({ length: 151 }, (_, index) =>
      (() => {
        const startMs = index * 3000;
        const endMs = startMs + 1000;
        return makeTranscriptSegment({
          id: `segment-${index + 1}`,
          startMs,
          endMs,
          sourceText: `Line ${index + 1}`,
          words: [
            {
              text: "Line",
              startMs,
              endMs: startMs + 400,
              speakerId: "speaker-1",
            },
            {
              text: String(index + 1),
              startMs: startMs + 450,
              endMs: startMs + 900,
              speakerId: "speaker-1",
            },
          ],
        });
      })(),
    );

    const mediaAdapter = new MockMediaAdapter();
    const firstTranslate = vi
      .fn()
      .mockImplementationOnce(async (segments: Array<{ id: string; sourceText: string }>) =>
        segments.map((segment) => ({
          id: segment.id,
          translatedText: `PL: ${segment.sourceText}`,
          fitStrategy: "preserve" as const,
          targetDurationMs: 900,
        })),
      )
      .mockRejectedValueOnce(new Error("quota"));

    const firstDubber = new VideoDubber({
      speechToTextProvider: new MockSpeechToTextProvider(transcriptSegments),
      translationProvider: { translate: firstTranslate },
      speechSynthesisProvider: new MockSpeechSynthesisProvider(() => 900),
      mediaAdapter,
    });

    await expect(
      firstDubber.dub({
        inputVideoPath,
        outputVideoPath,
        workspaceDir,
        targetLanguage: "pl-PL",
        originalVolume: 0.2,
        dryRun: true,
      }),
    ).rejects.toThrow("quota");

    const cachedTranslations = JSON.parse(await readFile(translationsPath, "utf8")) as {
      segments: Array<{ id: string }>;
    };
    expect(cachedTranslations.segments).toHaveLength(150);

    const secondTranscribe = vi.fn(async () => {
      throw new Error("transcribe should not run");
    });
    const secondTranslate = vi.fn(async (segments: Array<{ id: string; sourceText: string }>) =>
      segments.map((segment) => ({
        id: segment.id,
        translatedText: `PL: ${segment.sourceText}`,
        fitStrategy: "preserve" as const,
        targetDurationMs: 900,
      })),
    );

    const secondDubber = new VideoDubber({
      speechToTextProvider: { transcribe: secondTranscribe },
      translationProvider: { translate: secondTranslate },
      speechSynthesisProvider: new MockSpeechSynthesisProvider(() => 900),
      mediaAdapter,
    });

    const manifest = await secondDubber.dub({
      inputVideoPath,
      outputVideoPath,
      workspaceDir,
      targetLanguage: "pl-PL",
      originalVolume: 0.2,
      dryRun: true,
    });

    expect(secondTranscribe).not.toHaveBeenCalled();
    expect(secondTranslate).toHaveBeenCalledTimes(1);
    expect(secondTranslate.mock.calls[0]?.[0]).toHaveLength(1);
    expect(manifest.segments).toHaveLength(151);
  });
});
