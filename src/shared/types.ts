export type EngineId =
  | 'gemini-live'
  | 'openai-realtime'
  | 'openrouter-audio'
  | 'openai-pipeline';

export type SessionPhase =
  | 'idle'
  | 'connecting'
  | 'running'
  | 'reconnecting'
  | 'error';

export type TranslationStyle = 'concise' | 'natural' | 'literal';

export interface GeminiLiveConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  voice: string;
  enableTranscription: boolean;
  noInterruption: boolean;
}

export interface OpenAIRealtimeConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  protocol: 'ga' | 'beta';
  authMode: 'ephemeral' | 'direct';
  voice: string;
  silenceDurationMs: number;
  vadThreshold: number;
  noInterruption: boolean;
}

export type OpenRouterOutputMode =
  | 'native-audio'
  | 'text-browser-tts'
  | 'text-api-tts';

export interface OpenRouterAudioConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  outputMode: OpenRouterOutputMode;
  voice: string;
  ttsModel: string;
  vadSilenceMs: number;
  vadMaxSegmentMs: number;
  vadMinSpeechMs: number;
  vadThreshold: number;
}

export interface OpenAIPipelineConfig {
  apiKey: string;
  baseUrl: string;
  asrBaseUrl: string;
  asrApiKey: string;
  asrModel: string;
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
  ttsProvider: 'openai-api' | 'browser-speech';
  ttsBaseUrl: string;
  ttsApiKey: string;
  ttsModel: string;
  ttsVoice: string;
  vadSilenceMs: number;
  vadMaxSegmentMs: number;
  vadMinSpeechMs: number;
  vadThreshold: number;
}

export interface AudioMixerConfig {
  originalVolume: number; // 0.0 - 1.0
  duckedOriginalVolume: number; // 0.0 - 1.0
  autoDucking: boolean;
  dubVolume: number; // 0.0 - 2.0
  speechRate: number; // 0.8 - 1.5
  autoCatchUp: boolean;
  captureMutedVideo: boolean;
}

export interface TranslationConfig {
  sourceLanguage: string; // 'auto' or BCP-47 like 'en', 'ja'
  targetLanguage: string; // BCP-47 like 'zh-CN', 'en'
  style: TranslationStyle;
  glossary: string;
  showOverlay: boolean;
  showOverlayTranscript: boolean;
}

export interface AppSettings {
  schemaVersion?: number;
  engine: EngineId;
  geminiLive: GeminiLiveConfig;
  openaiRealtime: OpenAIRealtimeConfig;
  openrouterAudio: OpenRouterAudioConfig;
  openaiPipeline: OpenAIPipelineConfig;
  audio: AudioMixerConfig;
  translation: TranslationConfig;
}

// The settings section that belongs to each engine.
export const ENGINE_SETTINGS = {
  'gemini-live': 'geminiLive',
  'openai-realtime': 'openaiRealtime',
  'openrouter-audio': 'openrouterAudio',
  'openai-pipeline': 'openaiPipeline',
} as const satisfies Record<EngineId, keyof AppSettings>;

export interface SegmentLatency {
  captureMs: number;
  requestMs: number;
  queueMs: number;
}

export type CaptureSource = 'tab' | 'detecting' | 'video' | 'unavailable';

export interface SessionState {
  captureSource: CaptureSource;
  phase: SessionPhase;
  tabId: number | null;
  engine: EngineId;
  sourceLanguage: string;
  targetLanguage: string;
  inputLevel: number;
  inputDb: number | null;
  outputLevel: number;
  isDubbing: boolean;
  queuedAudioMs: number;
  latencyMs: number | null;
  latencyDetail: SegmentLatency | null;
  statusDetail: string;
  lastSourceText: string;
  lastTranslatedText: string;
  errorMessage: string | null;
  segmentsTranslated: number;
  segmentsEmpty: number;
  skippedMs: number;
}

export interface LanguageItem {
  code: string;
  label: string;
  englishName: string;
  whisperCode?: string;
}

export const SOURCE_LANGUAGES: LanguageItem[] = [
  { code: 'auto', label: '自动检测', englishName: 'the detected source language' },
  { code: 'en', label: '英语 (English)', englishName: 'English', whisperCode: 'en' },
  { code: 'ja', label: '日语 (日本語)', englishName: 'Japanese', whisperCode: 'ja' },
  { code: 'ko', label: '韩语 (한국어)', englishName: 'Korean', whisperCode: 'ko' },
  { code: 'zh-CN', label: '中文 (简体)', englishName: 'Chinese', whisperCode: 'zh' },
  { code: 'fr', label: '法语 (Français)', englishName: 'French', whisperCode: 'fr' },
  { code: 'de', label: '德语 (Deutsch)', englishName: 'German', whisperCode: 'de' },
  { code: 'es', label: '西班牙语 (Español)', englishName: 'Spanish', whisperCode: 'es' },
  { code: 'ru', label: '俄语 (Русский)', englishName: 'Russian', whisperCode: 'ru' },
  { code: 'pt', label: '葡萄牙语 (Português)', englishName: 'Portuguese', whisperCode: 'pt' },
  { code: 'it', label: '意大利语 (Italiano)', englishName: 'Italian', whisperCode: 'it' },
  { code: 'ar', label: '阿拉伯语 (العربية)', englishName: 'Arabic', whisperCode: 'ar' },
];

export const TARGET_LANGUAGES: LanguageItem[] = [
  { code: 'zh-CN', label: '简体中文', englishName: 'Simplified Chinese (Mandarin)' },
  { code: 'zh-TW', label: '繁体中文', englishName: 'Traditional Chinese' },
  { code: 'en', label: '英语 (English)', englishName: 'English' },
  { code: 'ja', label: '日语 (日本語)', englishName: 'Japanese' },
  { code: 'ko', label: '韩语 (한국어)', englishName: 'Korean' },
  { code: 'es', label: '西班牙语 (Español)', englishName: 'Spanish' },
  { code: 'fr', label: '法语 (Français)', englishName: 'French' },
  { code: 'de', label: '德语 (Deutsch)', englishName: 'German' },
  { code: 'ru', label: '俄语 (Русский)', englishName: 'Russian' },
];

export const GEMINI_VOICES = [
  'Kore',
  'Puck',
  'Charon',
  'Fenrir',
  'Aoede',
  'Leda',
  'Orus',
  'Zephyr',
] as const;

export const OPENAI_VOICES = [
  'coral',
  'alloy',
  'ash',
  'ballad',
  'echo',
  'sage',
  'shimmer',
  'verse',
] as const;
