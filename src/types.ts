export interface TranscriptWord {
  text: string;
  startMs: number;
  endMs: number;
  speakerId?: string;
  confidence?: number;
}

export type ProgressReporter = (message: string) => void;
export type CostRecorder = (lineItem: CostLineItem) => void;

export interface CostLineItem {
  service: string;
  model: string;
  operation: string;
  unit: string;
  quantity: number;
  unitPriceUsd: number;
  estimatedCostUsd: number;
}

export interface RunCostSummary {
  currency: "USD";
  estimatedTotalUsd: number;
  lineItems: CostLineItem[];
}

export interface TranscriptSegment {
  id: string;
  speakerId: string;
  startMs: number;
  endMs: number;
  sourceText: string;
  languageCode: string;
  confidence: number;
  words: TranscriptWord[];
}

export type FitStrategy =
  | "preserve"
  | "condense"
  | "pace-up"
  | "spill-into-silence";

export interface TranslatedSegment {
  id: string;
  translatedText: string;
  fitStrategy: FitStrategy;
  targetDurationMs: number;
}

export interface VoiceProfile {
  speakerId: string;
  voiceName: string;
  languageCode: string;
  speakingRate: number;
}

export interface SynthesizedClip {
  segmentId: string;
  audioPath: string;
  actualDurationMs: number;
  speakingRate: number;
  voiceName: string;
}

export interface DubbedSegment {
  transcript: TranscriptSegment;
  translation: TranslatedSegment;
  voiceProfile: VoiceProfile;
  synthesizedClip?: SynthesizedClip;
}

export interface DubArtifacts {
  workspaceDir: string;
  extractedAudioPath: string;
  transcriptPath?: string;
  translationsPath?: string;
  segmentsStatePath?: string;
  manifestPath?: string;
  mixedAudioPath?: string;
  synthesizedClipPaths: string[];
  outputVideoPath: string;
}

export interface DubManifest {
  inputVideoPath: string;
  outputVideoPath: string;
  sourceLanguage: string;
  targetLanguage: string;
  createdAt: string;
  segments: DubbedSegment[];
  voiceMap: Record<string, VoiceProfile>;
  artifacts: DubArtifacts;
  costSummary?: RunCostSummary;
  warnings: string[];
}

export interface TranslationContext {
  sourceLanguage: string;
  targetLanguage: string;
  mode?: "normal" | "condense";
}

export interface TranscriptionResult {
  sourceLanguage: string;
  segments: TranscriptSegment[];
}

export interface SynthesisOptions {
  outputDir: string;
}

export interface SpeechToTextProvider {
  transcribe(audioPath: string, sourceLanguage?: string): Promise<TranscriptionResult>;
}

export interface TranslationProvider {
  translate(
    segments: TranscriptSegment[],
    targetLanguage: string,
    context: TranslationContext,
  ): Promise<TranslatedSegment[]>;
}

export interface SpeechSynthesisProvider {
  synthesize(
    segment: TranscriptSegment,
    translation: TranslatedSegment,
    voiceProfile: VoiceProfile,
    options: SynthesisOptions,
  ): Promise<SynthesizedClip>;
}
