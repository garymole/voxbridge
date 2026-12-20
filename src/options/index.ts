import { addOption, byId, paintSlider } from '../shared/dom';
import { allowModelHosts, originOf } from '../shared/endpoints';
import { testEngineConnection } from '../engines/factory';
import {
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettings,
} from '../shared/storage';
import {
  ENGINE_SETTINGS,
  GEMINI_VOICES,
  OPENAI_VOICES,
  SOURCE_LANGUAGES,
  TARGET_LANGUAGES,
  type AppSettings,
  type EngineId,
} from '../shared/types';
import { errorMessage } from '../shared/util';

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
const toastText = byId('toast-text');
const unsavedEl = byId('unsaved');
const engineRadios = Array.from(
  document.querySelectorAll<HTMLInputElement>('input[name="engine"]')
);
const enginePanels: Record<EngineId, HTMLElement> = {
  'gemini-live': byId('section-gemini-live'),
  'openai-realtime': byId('section-openai-realtime'),
  'openrouter-audio': byId('section-openrouter-audio'),
  'openai-pipeline': byId('section-openai-pipeline'),
};

type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
// Numbers also carry their allowed range. Empty or invalid entries use DEFAULT_SETTINGS.
type Fields<T> = { [K in keyof T]-?: T[K] extends number ? [HTMLInputElement, number, number] : Control };

const form = {
  geminiLive: {
    apiKey: byId<HTMLInputElement>('gemini-api-key'),
    baseUrl: byId<HTMLInputElement>('gemini-base-url'),
    model: byId<HTMLInputElement>('gemini-model'),
    voice: byId<HTMLSelectElement>('gemini-voice'),
    enableTranscription: byId<HTMLInputElement>('gemini-transcription'),
    noInterruption: byId<HTMLInputElement>('gemini-no-interruption'),
  },
  openaiRealtime: {
    apiKey: byId<HTMLInputElement>('oai-rt-api-key'),
    baseUrl: byId<HTMLInputElement>('oai-rt-base-url'),
    model: byId<HTMLInputElement>('oai-rt-model'),
    voice: byId<HTMLSelectElement>('oai-rt-voice'),
    protocol: byId<HTMLSelectElement>('oai-rt-protocol'),
    authMode: byId<HTMLSelectElement>('oai-rt-auth-mode'),
    silenceDurationMs: [byId<HTMLInputElement>('oai-rt-silence'), 250, 2000],
    vadThreshold: [byId<HTMLInputElement>('oai-rt-threshold'), 0.1, 0.9],
    noInterruption: byId<HTMLInputElement>('oai-rt-no-interruption'),
  },
  openrouterAudio: {
    apiKey: byId<HTMLInputElement>('or-api-key'),
    baseUrl: byId<HTMLInputElement>('or-base-url'),
    model: byId<HTMLInputElement>('or-model'),
    outputMode: byId<HTMLSelectElement>('or-output-mode'),
    voice: byId<HTMLSelectElement>('or-voice'),
    ttsModel: byId<HTMLInputElement>('or-tts-model'),
    vadSilenceMs: [byId<HTMLInputElement>('or-vad-silence'), 250, 2000],
    vadMaxSegmentMs: [byId<HTMLInputElement>('or-vad-max'), 2500, 15000],
    vadMinSpeechMs: [byId<HTMLInputElement>('or-vad-min'), 150, 1500],
    vadThreshold: [byId<HTMLInputElement>('or-vad-threshold'), 0.001, 0.08],
  },
  openaiPipeline: {
    apiKey: byId<HTMLInputElement>('pipe-api-key'),
    baseUrl: byId<HTMLInputElement>('pipe-base-url'),
    asrBaseUrl: byId<HTMLInputElement>('pipe-asr-url'),
    asrApiKey: byId<HTMLInputElement>('pipe-asr-key'),
    asrModel: byId<HTMLInputElement>('pipe-asr-model'),
    llmBaseUrl: byId<HTMLInputElement>('pipe-llm-url'),
    llmApiKey: byId<HTMLInputElement>('pipe-llm-key'),
    llmModel: byId<HTMLInputElement>('pipe-llm-model'),
    ttsProvider: byId<HTMLSelectElement>('pipe-tts-provider'),
    ttsBaseUrl: byId<HTMLInputElement>('pipe-tts-url'),
    ttsApiKey: byId<HTMLInputElement>('pipe-tts-key'),
    ttsModel: byId<HTMLInputElement>('pipe-tts-model'),
    ttsVoice: byId<HTMLInputElement>('pipe-tts-voice'),
    vadSilenceMs: [byId<HTMLInputElement>('pipe-vad-silence'), 250, 2000],
    vadMaxSegmentMs: [byId<HTMLInputElement>('pipe-vad-max'), 2500, 15000],
    vadMinSpeechMs: [byId<HTMLInputElement>('pipe-vad-min'), 150, 1500],
    vadThreshold: [byId<HTMLInputElement>('pipe-vad-threshold'), 0.001, 0.08],
  },
  translation: {
    sourceLanguage: byId<HTMLSelectElement>('opt-source-lang'),
    targetLanguage: byId<HTMLSelectElement>('opt-target-lang'),
    style: byId<HTMLSelectElement>('opt-style'),
    glossary: byId<HTMLTextAreaElement>('opt-glossary'),
    showOverlay: byId<HTMLInputElement>('opt-show-overlay'),
    showOverlayTranscript: byId<HTMLInputElement>('opt-show-overlay-transcript'),
  },
  audio: {
    originalVolume: [byId<HTMLInputElement>('opt-orig-vol'), 0, 1],
    duckedOriginalVolume: [byId<HTMLInputElement>('opt-duck-vol'), 0, 0.6],
    autoDucking: byId<HTMLInputElement>('opt-auto-ducking'),
    dubVolume: [byId<HTMLInputElement>('opt-dub-vol'), 0, 2],
    speechRate: [byId<HTMLInputElement>('opt-speech-rate'), 0.8, 1.5],
    autoCatchUp: byId<HTMLInputElement>('opt-auto-catchup'),
    captureMutedVideo: byId<HTMLInputElement>('opt-capture-muted'),
  },
} satisfies { [G in SettingsGroup]: Fields<AppSettings[G]> };
type SettingsGroup = Exclude<keyof AppSettings, 'schemaVersion' | 'engine'>;

// One untyped view of the form, shared by fillForm and readForm.
type FieldEntry = [key: string, field: Control | [Control, number, number]];
const formEntries = Object.entries(form).map(([group, fields]): [SettingsGroup, FieldEntry[]] =>
  [group as SettingsGroup, Object.entries(fields)]);

const [orVadMax] = form.openrouterAudio.vadMaxSegmentMs;
const [orVadSilence] = form.openrouterAudio.vadSilenceMs;

const testBtn = byId<HTMLButtonElement>('test-btn');

let toastTimer: ReturnType<typeof setTimeout> | undefined;
function showToast(message: string, kind: 'success' | 'error' | 'info', hideAfterMs?: number): void {
  clearTimeout(toastTimer);
  if (hideAfterMs) toastTimer = setTimeout(hideToast, hideAfterMs);
  if (kind !== 'success') clearPreview();
  toastText.textContent = message;
  toastEl.className = `toast ${kind}`;
  toastEl.hidden = false;
}

function hideToast(): void {
  clearPreview();
  toastEl.hidden = true;
}
byId('toast-close').addEventListener('click', hideToast);

const views = document.querySelectorAll<HTMLElement>('[data-view]');
const navButtons = document.querySelectorAll<HTMLButtonElement>('[data-nav]');
navButtons.forEach((button) => {
  button.addEventListener('click', () => {
    views.forEach((view) => { view.hidden = view.dataset.view !== button.dataset.nav; });
    navButtons.forEach((other) => other.setAttribute('aria-current', other === button ? 'page' : 'false'));
    byId('crumb').textContent = button.textContent!.trim();
    document.querySelector('main')!.scrollTop = 0;
  });
});

const sliders = document.querySelectorAll<HTMLInputElement>('.slider input');
function showSliderValue(slider: HTMLInputElement): void {
  const value = Number(slider.value);
  paintSlider(slider);
  slider.nextElementSibling!.textContent =
    slider.dataset.format === 'rate' ? `${value.toFixed(2)}×` : `${Math.round(value * 100)}%`;
}
sliders.forEach((slider) => slider.addEventListener('input', () => showSliderValue(slider)));

function populateSelectOptions(): void {
  for (const voice of GEMINI_VOICES) {
    addOption(form.geminiLive.voice, voice);
    addOption(form.openrouterAudio.voice, voice, `${voice}（Gemini）`);
  }
  for (const voice of OPENAI_VOICES) {
    addOption(form.openaiRealtime.voice, voice);
    addOption(form.openrouterAudio.voice, voice, `${voice}（OpenAI）`);
  }
  const { sourceLanguage, targetLanguage } = form.translation;
  for (const { code, label } of SOURCE_LANGUAGES) addOption(sourceLanguage, code, label);
  for (const { code, label } of TARGET_LANGUAGES) addOption(targetLanguage, code, label);
}

function selectEngineView(engine: EngineId): void {
  for (const radio of engineRadios) {
    radio.checked = radio.value === engine;
  }
  for (const [id, panel] of Object.entries(enginePanels)) {
    panel.hidden = id !== engine;
  }
}

function getSelectedEngine(): EngineId {
  const checked = engineRadios.find((r) => r.checked);
  return (checked?.value as EngineId) || 'gemini-live';
}

function fillForm(settings: AppSettings): void {
  selectEngineView(settings.engine);
  for (const [group, fields] of formEntries) {
    const values = settings[group] as unknown as Record<string, unknown>;
    for (const [key, field] of fields) {
      const control = Array.isArray(field) ? field[0] : field;
      const value = values[key];
      if (typeof value === 'boolean') (control as HTMLInputElement).checked = value;
      else control.value = String(value);
    }
  }
  sliders.forEach(showSliderValue);
  updateTimingSummary();
  refreshDestinations(true);
}

function readForm(): AppSettings {
  refreshDestinations();
  return collectForm();
}

function collectForm(): AppSettings {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.engine = getSelectedEngine();
  for (const [group, fields] of formEntries) {
    const values = settings[group] as unknown as Record<string, unknown>;
    for (const [key, field] of fields) {
      const fallback = values[key];
      values[key] = Array.isArray(field)
        ? clampNum(field[0].value, field[1], field[2], fallback as number)
        : typeof fallback === 'boolean' ? (field as HTMLInputElement).checked
          : field.value.trim() || fallback;
    }
  }
  settings.translation.glossary = form.translation.glossary.value;
  return settings;
}

let savedForm = '';
function updateUnsaved(): void {
  const unsaved = JSON.stringify(collectForm()) !== savedForm;
  // A success message describes the form as it was before this edit.
  if (unsaved && unsavedEl.hidden && toastEl.classList.contains('success')) hideToast();
  unsavedEl.hidden = !unsaved;
}
function markSaved(settings: AppSettings): void {
  savedForm = JSON.stringify(settings);
  updateUnsaved();
}
// These reach the document after the handlers of presets and fields have changed the form.
for (const type of ['input', 'change', 'click']) document.addEventListener(type, updateUnsaved);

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
const pipe = form.openaiPipeline;
const pipelineBase = () => pipe.baseUrl.value.trim() || DEFAULT_SETTINGS.openaiPipeline.baseUrl;
const bindings: Array<[HTMLInputElement, HTMLInputElement, () => string]> = [
  ...Object.values(ENGINE_SETTINGS).map((group): [HTMLInputElement, HTMLInputElement, () => string] =>
    [form[group].apiKey, form[group].baseUrl, () => DEFAULT_SETTINGS[group].baseUrl]),
  [pipe.asrApiKey, pipe.asrBaseUrl, pipelineBase],
  [pipe.llmApiKey, pipe.llmBaseUrl, pipelineBase],
  [pipe.ttsApiKey, pipe.ttsBaseUrl, pipelineBase],
];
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

interface Preset {
  message: string;
  values: Record<string, string>;
}

const PIPELINE_PRESETS: Record<string, Preset> = {
  openai: {
    message: '已填入 OpenAI 识别与翻译 + 浏览器朗读预设（OpenAI 的语音合成接口将于 2027-01-06 停用），请填写 API Key 后保存。',
    values: {
      baseUrl: 'https://api.openai.com/v1', asrBaseUrl: '', llmBaseUrl: '', ttsBaseUrl: '',
      asrModel: 'gpt-transcribe', llmModel: 'gpt-6-luna',
      ttsProvider: 'browser-speech', ttsModel: '',
    },
  },
  'groq-deepseek': {
    message: '已填入 Groq Whisper + DeepSeek + 免费浏览器语音预设，请填写默认 DeepSeek Key，并展开「各阶段独立接口」填写语音识别的 Groq Key。',
    values: {
      baseUrl: 'https://api.deepseek.com/v1', asrBaseUrl: 'https://api.groq.com/openai/v1',
      llmBaseUrl: 'https://api.deepseek.com/v1', ttsBaseUrl: '',
      asrModel: 'whisper-large-v3-turbo', llmModel: 'deepseek-flash',
      ttsProvider: 'browser-speech',
    },
  },
  siliconflow: {
    message: '已填入硅基流动预设，仅需填写一个 SiliconFlow API Key 即可运行。',
    values: {
      baseUrl: 'https://api.siliconflow.cn/v1', asrBaseUrl: '', llmBaseUrl: '', ttsBaseUrl: '',
      asrModel: 'FunAudioLLM/SenseVoiceSmall', llmModel: 'Qwen/Qwen2.5-7B-Instruct',
      ttsProvider: 'openai-api', ttsModel: 'FunAudioLLM/CosyVoice2-0.5B',
      ttsVoice: 'FunAudioLLM/CosyVoice2-0.5B:alex',
    },
  },
};

const { baseUrl, model, ttsModel, voice } = DEFAULT_SETTINGS.openrouterAudio;
const OPENROUTER_PRESETS: Record<string, Preset> = {
  'gemini-tts': {
    message: '已填入 Gemini 翻译 + Gemini 语音合成预设，填入 OpenRouter API Key 即可使用。',
    values: { baseUrl, model, outputMode: 'text-api-tts', ttsModel, voice },
  },
  'gemini-browser': {
    message: '已填入 Gemini 翻译 + 免费浏览器语音预设，填入 OpenRouter API Key 即可使用。',
    values: { baseUrl, model, outputMode: 'text-browser-tts' },
  },
};

function applyPreset(fields: object, preset: Preset | undefined): void {
  if (!preset) return;
  const controls = fields as Record<string, Control>;
  for (const [key, value] of Object.entries(preset.values)) controls[key]!.value = value;
  showToast(preset.message, 'info');
  refreshDestinations();
}

document.querySelectorAll<HTMLButtonElement>('[data-or-preset]').forEach((btn) => {
  btn.addEventListener('click', () =>
    applyPreset(form.openrouterAudio, OPENROUTER_PRESETS[btn.dataset.orPreset ?? '']));
});
document.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((btn) => {
  btn.addEventListener('click', () =>
    applyPreset(form.openaiPipeline, PIPELINE_PRESETS[btn.dataset.preset ?? '']));
});

for (const radio of engineRadios) {
  radio.addEventListener('change', () => selectEngineView(getSelectedEngine()));
}

async function handleSave(): Promise<void> {
  const settings = readForm();
  await allowModelHosts(settings);
  await saveSettings(settings);
  markSaved(settings);
  showToast('已保存。正在同传时，模型和语言需停止后重新开启才会生效。', 'success', 6000);
}

async function handleTest(): Promise<void> {
  const settings = readForm();
  testBtn.disabled = true;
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
    showToast(errorMessage(err), 'error');
  } finally {
    testBtn.disabled = false;
  }
}

byId('save-btn').addEventListener('click', () => {
  void handleSave().catch((err) => showToast(String(err), 'error'));
});
testBtn.addEventListener('click', () => void handleTest());

byId('reset-btn').addEventListener('click', async () => {
  const defaults = structuredClone(DEFAULT_SETTINGS);
  fillForm(defaults);
  await saveSettings(defaults);
  markSaved(collectForm());
  showToast('已恢复全部默认配置。', 'info');
});

async function init(): Promise<void> {
  populateSelectOptions();
  fillForm(await loadSettings());
  markSaved(collectForm());
}

void init();
