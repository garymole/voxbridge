import { allowModelHosts, originOf } from '../shared/endpoints';
import { testEngineConnection } from '../engines/factory';
import {
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettings,
} from '../shared/storage';
import {
  GEMINI_VOICES,
  OPENAI_VOICES,
  SOURCE_LANGUAGES,
  TARGET_LANGUAGES,
  type AppSettings,
  type EngineId,
  type OpenRouterOutputMode,
  type TranslationStyle,
} from '../shared/types';

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

const testPreview = byId<HTMLAudioElement>('test-preview');
let previewUrl = '';
function clearPreview(): void {
  if (!previewUrl) return;
  testPreview.pause();
  testPreview.hidden = true;
  testPreview.removeAttribute('src');
  URL.revokeObjectURL(previewUrl);
  previewUrl = '';
}

const toastEl = byId<HTMLDivElement>('toast');
const engineRadios = Array.from(
  document.querySelectorAll<HTMLInputElement>('input[name="engine"]')
);
const engineCards = Array.from(
  document.querySelectorAll<HTMLLabelElement>('.engine-card')
);
const enginePanels: Record<EngineId, HTMLElement> = {
  'gemini-live': byId('section-gemini-live'),
  'openai-realtime': byId('section-openai-realtime'),
  'openrouter-audio': byId('section-openrouter-audio'),
  'openai-pipeline': byId('section-openai-pipeline'),
};

// Gemini inputs
const geminiApiKey = byId<HTMLInputElement>('gemini-api-key');
const geminiBaseUrl = byId<HTMLInputElement>('gemini-base-url');
const geminiModel = byId<HTMLInputElement>('gemini-model');
const geminiVoice = byId<HTMLSelectElement>('gemini-voice');
const geminiTranscription = byId<HTMLInputElement>('gemini-transcription');
const geminiNoInterruption = byId<HTMLInputElement>('gemini-no-interruption');

// OpenAI Realtime inputs
const oaiRtApiKey = byId<HTMLInputElement>('oai-rt-api-key');
const oaiRtBaseUrl = byId<HTMLInputElement>('oai-rt-base-url');
const oaiRtModel = byId<HTMLInputElement>('oai-rt-model');
const oaiRtVoice = byId<HTMLSelectElement>('oai-rt-voice');
const oaiRtProtocol = byId<HTMLSelectElement>('oai-rt-protocol');
const oaiRtAuthMode = byId<HTMLSelectElement>('oai-rt-auth-mode');
const oaiRtSilence = byId<HTMLInputElement>('oai-rt-silence');
const oaiRtThreshold = byId<HTMLInputElement>('oai-rt-threshold');
const oaiRtNoInterruption = byId<HTMLInputElement>('oai-rt-no-interruption');

// OpenRouter Multimodal inputs
const orApiKey = byId<HTMLInputElement>('or-api-key');
const orBaseUrl = byId<HTMLInputElement>('or-base-url');
const orModel = byId<HTMLInputElement>('or-model');
const orOutputMode = byId<HTMLSelectElement>('or-output-mode');
const orVoice = byId<HTMLSelectElement>('or-voice');
const orTtsModel = byId<HTMLInputElement>('or-tts-model');
const orVadSilence = byId<HTMLInputElement>('or-vad-silence');
const orVadMax = byId<HTMLInputElement>('or-vad-max');
const orVadMin = byId<HTMLInputElement>('or-vad-min');
const orVadThreshold = byId<HTMLInputElement>('or-vad-threshold');

// Pipeline inputs
const pipeBaseUrl = byId<HTMLInputElement>('pipe-base-url');
const pipeApiKey = byId<HTMLInputElement>('pipe-api-key');
const pipeAsrModel = byId<HTMLInputElement>('pipe-asr-model');
const pipeLlmModel = byId<HTMLInputElement>('pipe-llm-model');
const pipeTtsProvider = byId<HTMLSelectElement>('pipe-tts-provider');
const pipeTtsModel = byId<HTMLInputElement>('pipe-tts-model');
const pipeTtsVoice = byId<HTMLInputElement>('pipe-tts-voice');
const pipeAsrUrl = byId<HTMLInputElement>('pipe-asr-url');
const pipeAsrKey = byId<HTMLInputElement>('pipe-asr-key');
const pipeLlmUrl = byId<HTMLInputElement>('pipe-llm-url');
const pipeLlmKey = byId<HTMLInputElement>('pipe-llm-key');
const pipeTtsUrl = byId<HTMLInputElement>('pipe-tts-url');
const pipeTtsKey = byId<HTMLInputElement>('pipe-tts-key');
const pipeVadSilence = byId<HTMLInputElement>('pipe-vad-silence');
const pipeVadMax = byId<HTMLInputElement>('pipe-vad-max');
const pipeVadMin = byId<HTMLInputElement>('pipe-vad-min');
const pipeVadThreshold = byId<HTMLInputElement>('pipe-vad-threshold');

// Translation & audio inputs
const optSourceLang = byId<HTMLSelectElement>('opt-source-lang');
const optTargetLang = byId<HTMLSelectElement>('opt-target-lang');
const optStyle = byId<HTMLSelectElement>('opt-style');
const optSpeechRate = byId<HTMLInputElement>('opt-speech-rate');
const optOrigVol = byId<HTMLInputElement>('opt-orig-vol');
const optDuckVol = byId<HTMLInputElement>('opt-duck-vol');
const optDubVol = byId<HTMLInputElement>('opt-dub-vol');
const optAutoDucking = byId<HTMLInputElement>('opt-auto-ducking');
const optCaptureMuted = byId<HTMLInputElement>('opt-capture-muted');
const optAutoCatchup = byId<HTMLInputElement>('opt-auto-catchup');
const optShowOverlay = byId<HTMLInputElement>('opt-show-overlay');
const optShowOverlayTranscript = byId<HTMLInputElement>('opt-show-overlay-transcript');
const optGlossary = byId<HTMLTextAreaElement>('opt-glossary');

const saveButtons = [
  byId<HTMLButtonElement>('save-btn'),
  byId<HTMLButtonElement>('save-btn-bottom'),
];
const testButtons = [
  byId<HTMLButtonElement>('test-btn'),
  byId<HTMLButtonElement>('test-btn-bottom'),
];
const resetBtn = byId<HTMLButtonElement>('reset-btn');

function showToast(message: string, kind: 'success' | 'error' | 'info'): void {
  if (kind !== 'success') clearPreview();
  toastEl.textContent = message;
  toastEl.className = `toast ${kind}`;
  toastEl.scrollIntoView({ block: 'nearest' });
}

function populateSelectOptions(): void {
  for (const voice of GEMINI_VOICES) {
    const opt = document.createElement('option');
    opt.value = voice;
    opt.textContent = voice;
    geminiVoice.appendChild(opt);

    const optOr = document.createElement('option');
    optOr.value = voice;
    optOr.textContent = `${voice}（Gemini）`;
    orVoice.appendChild(optOr);
  }
  for (const voice of OPENAI_VOICES) {
    const opt = document.createElement('option');
    opt.value = voice;
    opt.textContent = voice;
    oaiRtVoice.appendChild(opt);

    const optOr = document.createElement('option');
    optOr.value = voice;
    optOr.textContent = `${voice}（OpenAI）`;
    orVoice.appendChild(optOr);
  }
  for (const lang of SOURCE_LANGUAGES) {
    const opt = document.createElement('option');
    opt.value = lang.code;
    opt.textContent = lang.label;
    optSourceLang.appendChild(opt);
  }
  for (const lang of TARGET_LANGUAGES) {
    const opt = document.createElement('option');
    opt.value = lang.code;
    opt.textContent = lang.label;
    optTargetLang.appendChild(opt);
  }
}

function selectEngineView(engine: EngineId): void {
  for (const radio of engineRadios) {
    radio.checked = radio.value === engine;
  }
  for (const card of engineCards) {
    card.classList.toggle('selected', card.dataset.engine === engine);
  }
  for (const [id, panel] of Object.entries(enginePanels) as Array<
    [EngineId, HTMLElement]
  >) {
    panel.classList.toggle('hidden', id !== engine);
  }
}

function getSelectedEngine(): EngineId {
  const checked = engineRadios.find((r) => r.checked);
  return (checked?.value as EngineId) || 'gemini-live';
}

function fillForm(s: AppSettings): void {
  selectEngineView(s.engine);

  geminiApiKey.value = s.geminiLive.apiKey;
  geminiBaseUrl.value = s.geminiLive.baseUrl;
  geminiModel.value = s.geminiLive.model;
  geminiVoice.value = s.geminiLive.voice;
  geminiTranscription.checked = s.geminiLive.enableTranscription;
  geminiNoInterruption.checked = s.geminiLive.noInterruption;

  oaiRtApiKey.value = s.openaiRealtime.apiKey;
  oaiRtBaseUrl.value = s.openaiRealtime.baseUrl;
  oaiRtModel.value = s.openaiRealtime.model;
  oaiRtVoice.value = s.openaiRealtime.voice;
  oaiRtProtocol.value = s.openaiRealtime.protocol;
  oaiRtAuthMode.value = s.openaiRealtime.authMode;
  oaiRtSilence.value = String(s.openaiRealtime.silenceDurationMs);
  oaiRtThreshold.value = String(s.openaiRealtime.vadThreshold);
  oaiRtNoInterruption.checked = s.openaiRealtime.noInterruption;

  orApiKey.value = s.openrouterAudio.apiKey;
  orBaseUrl.value = s.openrouterAudio.baseUrl;
  orModel.value = s.openrouterAudio.model;
  orOutputMode.value = s.openrouterAudio.outputMode;
  orVoice.value = s.openrouterAudio.voice;
  orTtsModel.value = s.openrouterAudio.ttsModel;
  orVadSilence.value = String(s.openrouterAudio.vadSilenceMs);
  orVadMax.value = String(s.openrouterAudio.vadMaxSegmentMs);
  orVadMin.value = String(s.openrouterAudio.vadMinSpeechMs);
  orVadThreshold.value = String(s.openrouterAudio.vadThreshold);
  updateTimingSummary();

  pipeBaseUrl.value = s.openaiPipeline.baseUrl;
  pipeApiKey.value = s.openaiPipeline.apiKey;
  pipeAsrModel.value = s.openaiPipeline.asrModel;
  pipeLlmModel.value = s.openaiPipeline.llmModel;
  pipeTtsProvider.value = s.openaiPipeline.ttsProvider;
  pipeTtsModel.value = s.openaiPipeline.ttsModel;
  pipeTtsVoice.value = s.openaiPipeline.ttsVoice;
  pipeAsrUrl.value = s.openaiPipeline.asrBaseUrl;
  pipeAsrKey.value = s.openaiPipeline.asrApiKey;
  pipeLlmUrl.value = s.openaiPipeline.llmBaseUrl;
  pipeLlmKey.value = s.openaiPipeline.llmApiKey;
  pipeTtsUrl.value = s.openaiPipeline.ttsBaseUrl;
  pipeTtsKey.value = s.openaiPipeline.ttsApiKey;
  pipeVadSilence.value = String(s.openaiPipeline.vadSilenceMs);
  pipeVadMax.value = String(s.openaiPipeline.vadMaxSegmentMs);
  pipeVadMin.value = String(s.openaiPipeline.vadMinSpeechMs);
  pipeVadThreshold.value = String(s.openaiPipeline.vadThreshold);

  optSourceLang.value = s.translation.sourceLanguage;
  optTargetLang.value = s.translation.targetLanguage;
  optStyle.value = s.translation.style;
  optGlossary.value = s.translation.glossary;
  optShowOverlay.checked = s.translation.showOverlay;
  optShowOverlayTranscript.checked = s.translation.showOverlayTranscript;

  optSpeechRate.value = String(s.audio.speechRate);
  optOrigVol.value = String(s.audio.originalVolume);
  optDuckVol.value = String(s.audio.duckedOriginalVolume);
  optDubVol.value = String(s.audio.dubVolume);
  optAutoDucking.checked = s.audio.autoDucking;
  optCaptureMuted.checked = s.audio.captureMutedVideo;
  optAutoCatchup.checked = s.audio.autoCatchUp;
  refreshDestinations(true);
}

function readForm(): AppSettings {
  refreshDestinations();
  return {
    schemaVersion: DEFAULT_SETTINGS.schemaVersion,
    engine: getSelectedEngine(),
    geminiLive: {
      apiKey: geminiApiKey.value.trim(),
      baseUrl: geminiBaseUrl.value.trim() || DEFAULT_SETTINGS.geminiLive.baseUrl,
      model: geminiModel.value.trim() || DEFAULT_SETTINGS.geminiLive.model,
      voice: geminiVoice.value || 'Kore',
      enableTranscription: geminiTranscription.checked,
      noInterruption: geminiNoInterruption.checked,
    },
    openaiRealtime: {
      apiKey: oaiRtApiKey.value.trim(),
      baseUrl: oaiRtBaseUrl.value.trim() || DEFAULT_SETTINGS.openaiRealtime.baseUrl,
      model: oaiRtModel.value.trim() || DEFAULT_SETTINGS.openaiRealtime.model,
      protocol: oaiRtProtocol.value === 'beta' ? 'beta' : 'ga',
      authMode: oaiRtAuthMode.value === 'direct' ? 'direct' : 'ephemeral',
      voice: oaiRtVoice.value || 'coral',
      silenceDurationMs: clampNum(oaiRtSilence.value, 250, 2000, 550),
      vadThreshold: clampNum(oaiRtThreshold.value, 0.1, 0.9, 0.5),
      noInterruption: oaiRtNoInterruption.checked,
    },
    openrouterAudio: {
      apiKey: orApiKey.value.trim(),
      baseUrl: orBaseUrl.value.trim() || DEFAULT_SETTINGS.openrouterAudio.baseUrl,
      model: orModel.value.trim() || DEFAULT_SETTINGS.openrouterAudio.model,
      outputMode: (orOutputMode.value as OpenRouterOutputMode) || 'native-audio',
      voice: orVoice.value || DEFAULT_SETTINGS.openrouterAudio.voice,
      ttsModel: orTtsModel.value.trim() || DEFAULT_SETTINGS.openrouterAudio.ttsModel,
      vadSilenceMs: clampNum(orVadSilence.value, 250, 2000, DEFAULT_SETTINGS.openrouterAudio.vadSilenceMs),
      vadMaxSegmentMs: clampNum(orVadMax.value, 2500, 15000, DEFAULT_SETTINGS.openrouterAudio.vadMaxSegmentMs),
      vadMinSpeechMs: clampNum(orVadMin.value, 150, 1500, 350),
      vadThreshold: clampNum(orVadThreshold.value, 0.001, 0.08, 0.0035),
    },
    openaiPipeline: {
      apiKey: pipeApiKey.value.trim(),
      baseUrl: pipeBaseUrl.value.trim() || DEFAULT_SETTINGS.openaiPipeline.baseUrl,
      asrBaseUrl: pipeAsrUrl.value.trim(),
      asrApiKey: pipeAsrKey.value.trim(),
      asrModel: pipeAsrModel.value.trim() || DEFAULT_SETTINGS.openaiPipeline.asrModel,
      llmBaseUrl: pipeLlmUrl.value.trim(),
      llmApiKey: pipeLlmKey.value.trim(),
      llmModel: pipeLlmModel.value.trim() || DEFAULT_SETTINGS.openaiPipeline.llmModel,
      ttsProvider:
        pipeTtsProvider.value === 'browser-speech'
          ? 'browser-speech'
          : 'openai-api',
      ttsBaseUrl: pipeTtsUrl.value.trim(),
      ttsApiKey: pipeTtsKey.value.trim(),
      ttsModel: pipeTtsModel.value.trim(),
      ttsVoice: pipeTtsVoice.value.trim() || 'coral',
      vadSilenceMs: clampNum(pipeVadSilence.value, 250, 2000, 600),
      vadMaxSegmentMs: clampNum(pipeVadMax.value, 2500, 15000, 6000),
      vadMinSpeechMs: clampNum(pipeVadMin.value, 150, 1500, 350),
      vadThreshold: clampNum(pipeVadThreshold.value, 0.001, 0.08, 0.0035),
    },
    audio: {
      originalVolume: clampNum(optOrigVol.value, 0, 1, 0.75),
      duckedOriginalVolume: clampNum(optDuckVol.value, 0, 0.6, 0.12),
      autoDucking: optAutoDucking.checked,
      dubVolume: clampNum(optDubVol.value, 0, 2, 1.15),
      speechRate: clampNum(optSpeechRate.value, 0.8, 1.5, 1.08),
      autoCatchUp: optAutoCatchup.checked,
      captureMutedVideo: optCaptureMuted.checked,
    },
    translation: {
      sourceLanguage: optSourceLang.value || 'auto',
      targetLanguage: optTargetLang.value || 'zh-CN',
      style: (optStyle.value as TranslationStyle) || 'concise',
      glossary: optGlossary.value,
      showOverlay: optShowOverlay.checked,
      showOverlayTranscript: optShowOverlayTranscript.checked,
    },
  };
}

function clampNum(raw: string, min: number, max: number, fallback: number): number {
  if (!raw.trim()) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

const timingPresets: Record<string, [number, number]> = {
  fast: [2500, 300], balanced: [3000, 400], long: [5500, 550],
};
const timingButtons = document.querySelectorAll<HTMLButtonElement>('[data-timing]');
function updateTimingSummary(): void {
  const max = Number(orVadMax.value);
  const silence = Number(orVadSilence.value);
  byId('timing-summary').textContent = `最长 ${max / 1000} 秒 · 停顿 ${silence} ms`;
  timingButtons.forEach((button) => {
    const pair = timingPresets[button.dataset.timing ?? ''];
    button.setAttribute('aria-pressed', String(pair?.[0] === max && pair?.[1] === silence));
  });
}
timingButtons.forEach((button) => {
  button.addEventListener('click', () => {
    const pair = timingPresets[button.dataset.timing ?? ''];
    if (!pair) return;
    orVadMax.value = String(pair[0]);
    orVadSilence.value = String(pair[1]);
    updateTimingSummary();
  });
});
orVadMax.addEventListener('input', updateTimingSummary);
orVadSilence.addEventListener('input', updateTimingSummary);

// Track the effective destination of each form field, including pipeline fallbacks.
const bindings: Array<[HTMLInputElement, HTMLInputElement, () => string]> = [
  [geminiApiKey, geminiBaseUrl, () => DEFAULT_SETTINGS.geminiLive.baseUrl],
  [oaiRtApiKey, oaiRtBaseUrl, () => DEFAULT_SETTINGS.openaiRealtime.baseUrl],
  [orApiKey, orBaseUrl, () => DEFAULT_SETTINGS.openrouterAudio.baseUrl],
  [pipeApiKey, pipeBaseUrl, () => DEFAULT_SETTINGS.openaiPipeline.baseUrl],
  [pipeAsrKey, pipeAsrUrl, pipelineBase],
  [pipeLlmKey, pipeLlmUrl, pipelineBase],
  [pipeTtsKey, pipeTtsUrl, pipelineBase],
];
function pipelineBase(): string {
  return pipeBaseUrl.value.trim() || DEFAULT_SETTINGS.openaiPipeline.baseUrl;
}
const destinations = new Map<HTMLInputElement, string>();
function refreshDestinations(reset = false): void {
  let cleared = false;
  for (const [key, url, fallback] of bindings) {
    const origin = originOf(url.value.trim() || fallback());
    if (!reset && key.value && destinations.get(key) !== origin) {
      key.value = '';
      cleared = true;
    }
    destinations.set(key, origin);
  }
  if (cleared) showToast('接口站点已改变，已清空对应的密钥输入框，请填写新站点的密钥后保存。', 'info');
}
for (const [, url] of bindings) url.addEventListener('change', () => refreshDestinations());

function applyPipelinePreset(preset: string): void {
  if (preset === 'openai') {
    pipeBaseUrl.value = 'https://api.openai.com/v1';
    pipeAsrUrl.value = '';
    pipeLlmUrl.value = '';
    pipeTtsUrl.value = '';
    pipeAsrModel.value = 'gpt-transcribe';
    pipeLlmModel.value = 'gpt-6-luna';
    pipeTtsProvider.value = 'browser-speech';
    pipeTtsModel.value = '';
    showToast(
      '已填入 OpenAI 识别与翻译 + 浏览器朗读预设（OpenAI 的语音合成接口将于 2027-01-06 停用），请填写 API Key 后保存。',
      'info'
    );
  } else if (preset === 'groq-deepseek') {
    pipeBaseUrl.value = 'https://api.deepseek.com/v1';
    pipeAsrUrl.value = 'https://api.groq.com/openai/v1';
    pipeAsrModel.value = 'whisper-large-v3-turbo';
    pipeLlmUrl.value = 'https://api.deepseek.com/v1';
    pipeTtsUrl.value = '';
    pipeLlmModel.value = 'deepseek-flash';
    pipeTtsProvider.value = 'browser-speech';
    showToast(
      '已填入 Groq Whisper + DeepSeek + 免费浏览器语音预设，请展开「高级」填入 Groq ASR Key 及默认 DeepSeek Key。',
      'info'
    );
  } else if (preset === 'siliconflow') {
    pipeBaseUrl.value = 'https://api.siliconflow.cn/v1';
    pipeAsrUrl.value = '';
    pipeLlmUrl.value = '';
    pipeTtsUrl.value = '';
    pipeAsrModel.value = 'FunAudioLLM/SenseVoiceSmall';
    pipeLlmModel.value = 'Qwen/Qwen2.5-7B-Instruct';
    pipeTtsProvider.value = 'openai-api';
    pipeTtsModel.value = 'FunAudioLLM/CosyVoice2-0.5B';
    pipeTtsVoice.value = 'FunAudioLLM/CosyVoice2-0.5B:alex';
    showToast('已填入硅基流动预设，仅需填写一个 SiliconFlow API Key 即可运行。', 'info');
  }
  refreshDestinations();
}

for (const radio of engineRadios) {
  radio.addEventListener('change', () => {
    selectEngineView(getSelectedEngine());
  });
}

function applyOpenRouterPreset(preset: string): void {
  orBaseUrl.value = 'https://openrouter.ai/api/v1';
  const defaults = DEFAULT_SETTINGS.openrouterAudio;
  orModel.value = defaults.model;
  if (preset === 'gemini-tts') {
    orOutputMode.value = 'text-api-tts';
    orTtsModel.value = defaults.ttsModel;
    orVoice.value = defaults.voice;
    showToast('已填入 Gemini 翻译 + Gemini 语音合成预设，填入 OpenRouter API Key 即可使用。', 'info');
  } else if (preset === 'gemini-browser') {
    orOutputMode.value = 'text-browser-tts';
    showToast('已填入 Gemini 翻译 + 免费浏览器语音预设，填入 OpenRouter API Key 即可使用。', 'info');
  }
  refreshDestinations();
}

document.querySelectorAll<HTMLButtonElement>('.chip[data-or-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (btn.dataset.orPreset) applyOpenRouterPreset(btn.dataset.orPreset);
  });
});

document.querySelectorAll<HTMLButtonElement>('.chip[data-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (btn.dataset.preset) applyPipelinePreset(btn.dataset.preset);
  });
});

async function handleSave(): Promise<void> {
  const settings = readForm();
  await allowModelHosts(settings);
  await saveSettings(settings);
  showToast('已保存。正在同传时，模型和语言需停止后重新开启才会生效。', 'success');
}

async function handleTest(): Promise<void> {
  const settings = readForm();
  for (const btn of testButtons) btn.disabled = true;
  showToast('正在测试模型连接…', 'info');
  try {
    await allowModelHosts(settings);
    const result = await testEngineConnection(settings);
    if (JSON.stringify(settings) !== JSON.stringify(readForm())) {
      showToast('测试过程中配置已改变，请重新测试。', 'info');
      return;
    }
    if (result.preview) {
      previewUrl = URL.createObjectURL(result.preview);
      testPreview.src = previewUrl;
      testPreview.hidden = false;
    }
    showToast(
      `${result.ok ? '✓' : '✗'} ${result.detail}${result.latencyMs ? `（耗时 ${result.latencyMs}ms）` : ''}`,
      result.ok ? 'success' : 'error'
    );
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), 'error');
  } finally {
    for (const btn of testButtons) btn.disabled = false;
  }
}

for (const btn of saveButtons) {
  btn.addEventListener('click', () => {
    void handleSave().catch((err) => showToast(String(err), 'error'));
  });
}
for (const btn of testButtons) {
  btn.addEventListener('click', () => void handleTest());
}

resetBtn.addEventListener('click', async () => {
  const defaults = structuredClone(DEFAULT_SETTINGS);
  fillForm(defaults);
  await saveSettings(defaults);
  showToast('已恢复全部默认配置。', 'info');
});

async function init(): Promise<void> {
  populateSelectOptions();
  const settings = await loadSettings();
  fillForm(settings);
}

void init();
