import { pipelineKey } from './endpoints';
import type { AppSettings, SessionState } from './types';

const CURRENT_SCHEMA_VERSION = 3;

export const DEFAULT_SETTINGS: AppSettings = {
  schemaVersion: CURRENT_SCHEMA_VERSION,
  engine: 'gemini-live',
  geminiLive: {
    apiKey: '',
    baseUrl: 'wss://generativelanguage.googleapis.com',
    model: 'gemini-2.5-flash-native-audio-preview-12-2025',
    voice: 'Kore',
    enableTranscription: true,
    noInterruption: true,
  },
  openaiRealtime: {
    apiKey: '',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-realtime',
    protocol: 'ga',
    authMode: 'ephemeral',
    voice: 'coral',
    silenceDurationMs: 550,
    vadThreshold: 0.5,
    noInterruption: true,
  },
  openrouterAudio: {
    apiKey: '',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'openai/gpt-audio-mini',
    outputMode: 'native-audio',
    voice: 'coral',
    ttsModel: 'openai/tts-1',
    vadSilenceMs: 400,
    vadMaxSegmentMs: 3000,
    vadMinSpeechMs: 350,
    vadThreshold: 0.0035,
  },
  openaiPipeline: {
    apiKey: '',
    baseUrl: 'https://api.openai.com/v1',
    asrBaseUrl: '',
    asrApiKey: '',
    asrModel: 'gpt-4o-mini-transcribe',
    llmBaseUrl: '',
    llmApiKey: '',
    llmModel: 'gpt-4o-mini',
    ttsProvider: 'openai-api',
    ttsBaseUrl: '',
    ttsApiKey: '',
    ttsModel: 'gpt-4o-mini-tts',
    ttsVoice: 'coral',
    vadSilenceMs: 600,
    vadMaxSegmentMs: 6000,
    vadMinSpeechMs: 350,
    vadThreshold: 0.0035,
  },
  audio: {
    originalVolume: 0.75,
    duckedOriginalVolume: 0.12,
    autoDucking: true,
    dubVolume: 1.15,
    speechRate: 1.08,
    autoCatchUp: true,
    captureMutedVideo: true,
  },
  translation: {
    sourceLanguage: 'auto',
    targetLanguage: 'zh-CN',
    style: 'concise',
    glossary: '',
    showOverlay: true,
    showOverlayTranscript: true,
  },
};

export const INITIAL_SESSION_STATE: SessionState = {
  phase: 'idle',
  captureSource: 'tab',
  tabId: null,
  tabTitle: '',
  engine: DEFAULT_SETTINGS.engine,
  sourceLanguage: DEFAULT_SETTINGS.translation.sourceLanguage,
  targetLanguage: DEFAULT_SETTINGS.translation.targetLanguage,
  inputLevel: 0,
  inputDb: null,
  outputLevel: 0,
  isDubbing: false,
  queuedAudioMs: 0,
  latencyMs: null,
  latencyDetail: null,
  statusDetail: '',
  lastSourceText: '',
  lastTranslatedText: '',
  history: [],
  errorMessage: null,
  startedAt: null,
  segmentsTranslated: 0,
};

const STORAGE_KEY = 'voxbridge_settings_v1';

function mergeObject<T extends object>(base: T, override?: Partial<T>): T {
  if (!override) return { ...base };
  const result = { ...base };
  for (const key of Object.keys(base) as Array<keyof T>) {
    const val = override[key];
    if (val !== undefined) {
      result[key] = val;
    }
  }
  return result;
}

export function normalizeSettings(raw?: Partial<AppSettings> | null): AppSettings {
  if (!raw) return structuredClone(DEFAULT_SETTINGS);
  const prevVersion = raw.schemaVersion ?? 1;
  const openrouterAudio = mergeObject(
    DEFAULT_SETTINGS.openrouterAudio,
    raw.openrouterAudio
  );
  const openaiPipeline = mergeObject(
    DEFAULT_SETTINGS.openaiPipeline,
    raw.openaiPipeline
  );

  // Migrate legacy v1 high VAD threshold (0.015) so quiet YouTube/web videos trigger reliably
  if (prevVersion < 2) {
    if (openrouterAudio.vadThreshold === 0.015) {
      openrouterAudio.vadThreshold = DEFAULT_SETTINGS.openrouterAudio.vadThreshold;
    }
    if (openaiPipeline.vadThreshold === 0.015) {
      openaiPipeline.vadThreshold = DEFAULT_SETTINGS.openaiPipeline.vadThreshold;
    }
  }

  // Only migrate the old default pair. Keep manual timing choices.
  if (prevVersion < 3 && openrouterAudio.vadMaxSegmentMs === 5500 && openrouterAudio.vadSilenceMs === 550) {
    openrouterAudio.vadMaxSegmentMs = DEFAULT_SETTINGS.openrouterAudio.vadMaxSegmentMs;
    openrouterAudio.vadSilenceMs = DEFAULT_SETTINGS.openrouterAudio.vadSilenceMs;
  }

  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    engine: raw.engine ?? DEFAULT_SETTINGS.engine,
    geminiLive: mergeObject(DEFAULT_SETTINGS.geminiLive, raw.geminiLive),
    openaiRealtime: mergeObject(DEFAULT_SETTINGS.openaiRealtime, raw.openaiRealtime),
    openrouterAudio,
    openaiPipeline,
    audio: mergeObject(DEFAULT_SETTINGS.audio, raw.audio),
    translation: mergeObject(DEFAULT_SETTINGS.translation, raw.translation),
  };
}

export async function loadSettings(): Promise<AppSettings> {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  return normalizeSettings(stored[STORAGE_KEY] as Partial<AppSettings> | undefined);
}

export async function saveSettings(settings: AppSettings): Promise<AppSettings> {
  const normalized = normalizeSettings(settings);
  await chrome.storage.local.set({ [STORAGE_KEY]: normalized });
  return normalized;
}

export async function patchSettings(
  updater: (current: AppSettings) => AppSettings
): Promise<AppSettings> {
  const current = await loadSettings();
  const next = updater(current);
  return saveSettings(next);
}

export function validateSettingsForStart(settings: AppSettings): string | null {
  switch (settings.engine) {
    case 'gemini-live':
      if (!settings.geminiLive.apiKey.trim()) {
        return '请先在设置页填写 Gemini API Key。';
      }
      if (!settings.geminiLive.model.trim()) {
        return '请填写有效的 Gemini Live 模型名称。';
      }
      return null;

    case 'openai-realtime':
      if (!settings.openaiRealtime.apiKey.trim()) {
        return '请先在设置页填写 OpenAI Realtime API Key。';
      }
      if (!settings.openaiRealtime.model.trim()) {
        return '请填写有效的 OpenAI Realtime 模型名称。';
      }
      return null;

    case 'openrouter-audio':
      if (!settings.openrouterAudio.apiKey.trim()) {
        return '请先在设置页填写 OpenRouter API Key（sk-or-v1-...）。';
      }
      if (!settings.openrouterAudio.model.trim()) {
        return '请填写有效的 OpenRouter 多模态模型名称（如 openai/gpt-audio-mini）。';
      }
      return null;

    case 'openai-pipeline': {
      const asrKey = pipelineKey(settings.openaiPipeline, 'asr');
      const llmKey = pipelineKey(settings.openaiPipeline, 'llm');
      const ttsKey = pipelineKey(settings.openaiPipeline, 'tts');
      if (!asrKey) return '请配置 ASR 密钥，跨站接口需填写独立 Key。';
      if (!llmKey) return '请配置 LLM 密钥，跨站接口需填写独立 Key。';
      if (settings.openaiPipeline.ttsProvider === 'openai-api' && !ttsKey) {
        return '请先配置语音合成（TTS）API Key，或将 TTS 切换为「浏览器内置语音」。';
      }
      return null;
    }
  }
}
