import { addOption, byId } from '../shared/dom';
import { allowModelHosts } from '../shared/endpoints';
import type {
  BackgroundRequest,
  OffscreenEvent,
  RuntimeResponse,
} from '../shared/messages';
import {
  INITIAL_SESSION_STATE,
  loadSettings,
  patchSettings,
  STORAGE_KEY,
  validateSettingsForStart,
} from '../shared/storage';
import {
  SOURCE_LANGUAGES,
  TARGET_LANGUAGES,
  type AppSettings,
  type EngineId,
  type SessionState,
} from '../shared/types';
import { errorMessage, isRestrictedPage, RESTRICTED_PAGE_ERROR } from '../shared/util';

const ENGINE_LABELS: Record<EngineId, string> = {
  'gemini-live': 'Gemini Live · 原生语音',
  'openai-realtime': 'OpenAI Realtime · 原生语音',
  'openrouter-audio': 'OpenRouter · 多模态同传',
  'openai-pipeline': 'ASR + LLM + TTS 流水线',
};

const statusPill = byId<HTMLSpanElement>('status-pill');
const openOptionsBtn = byId<HTMLButtonElement>('open-options-btn');
const missingKeyBanner = byId<HTMLDivElement>('missing-key-banner');
const missingKeyText = byId<HTMLSpanElement>('missing-key-text');
const bannerConfigBtn = byId<HTMLButtonElement>('banner-config-btn');
const errorBanner = byId<HTMLDivElement>('error-banner');
const engineBadge = byId<HTMLSpanElement>('engine-badge');
const toggleBtn = byId<HTMLButtonElement>('toggle-btn');
const toggleBtnLabel = byId<HTMLSpanElement>('toggle-btn-label');
const inputMeter = byId<HTMLDivElement>('input-meter');
const outputMeter = byId<HTMLDivElement>('output-meter');
const latencyDetail = byId<HTMLDivElement>('latency-detail');
const engineLabel = byId<HTMLLabelElement>('engine-label');
const latencyText = byId<HTMLSpanElement>('latency-text');
const queueText = byId<HTMLSpanElement>('queue-text');
const segmentsText = byId<HTMLSpanElement>('segments-text');
const clearQueueBtn = byId<HTMLButtonElement>('clear-queue-btn');
const engineSelect = byId<HTMLSelectElement>('engine-select');
const sourceLangSelect = byId<HTMLSelectElement>('source-lang');
const targetLangSelect = byId<HTMLSelectElement>('target-lang');
const autoDuckingCheckbox = byId<HTMLInputElement>('auto-ducking');
const dubVolInput = byId<HTMLInputElement>('dub-vol');
const dubVolVal = byId<HTMLSpanElement>('dub-vol-val');
const origVolInput = byId<HTMLInputElement>('orig-vol');
const origVolVal = byId<HTMLSpanElement>('orig-vol-val');
const duckVolInput = byId<HTMLInputElement>('duck-vol');
const duckVolVal = byId<HTMLSpanElement>('duck-vol-val');
const speechRateInput = byId<HTMLInputElement>('speech-rate');
const rateVal = byId<HTMLSpanElement>('rate-val');
const showOverlayCheckbox = byId<HTMLInputElement>('show-overlay');
const captureMutedCheckbox = byId<HTMLInputElement>('capture-muted');
const captureSource = byId<HTMLSpanElement>('capture-source');
const translatedPreview = byId<HTMLDivElement>('translated-preview');
const sourcePreview = byId<HTMLDivElement>('source-preview');

let currentSettings: AppSettings | null = null;
let currentState: SessionState = structuredClone(INITIAL_SESSION_STATE);
let activeTab: chrome.tabs.Tab | undefined;
let busy = false;
let actionError = '';

function sendBg<T = unknown>(msg: BackgroundRequest): Promise<RuntimeResponse<T>> {
  return chrome.runtime.sendMessage(msg) as Promise<RuntimeResponse<T>>;
}

function showError(message: string | null): void {
  if (message) errorBanner.textContent = message;
  errorBanner.classList.toggle('hidden', !message);
}

const percent = (value: number) => `${Math.round(value * 100)}%`;

function renderSettings(settings: AppSettings): void {
  const active = currentState.tabId !== null;
  const engine = active ? currentState.engine : settings.engine;
  engineSelect.value = engine;
  engineBadge.textContent = ENGINE_LABELS[engine];
  sourceLangSelect.value = active ? currentState.sourceLanguage : settings.translation.sourceLanguage;
  targetLangSelect.value = active ? currentState.targetLanguage : settings.translation.targetLanguage;

  autoDuckingCheckbox.checked = settings.audio.autoDucking;
  dubVolInput.value = String(settings.audio.dubVolume);
  dubVolVal.textContent = percent(settings.audio.dubVolume);

  origVolInput.value = String(settings.audio.originalVolume);
  origVolVal.textContent = percent(settings.audio.originalVolume);

  duckVolInput.value = String(settings.audio.duckedOriginalVolume);
  duckVolVal.textContent = percent(settings.audio.duckedOriginalVolume);

  speechRateInput.value = String(settings.audio.speechRate);
  rateVal.textContent = `${settings.audio.speechRate.toFixed(2)}x`;

  showOverlayCheckbox.checked = settings.translation.showOverlay;
  captureMutedCheckbox.checked = settings.audio.captureMutedVideo;

  const missingMsg = validateSettingsForStart(settings);
  if (missingMsg) missingKeyText.textContent = missingMsg;
  missingKeyBanner.classList.toggle('hidden', active || !missingMsg);
}

function renderState(state: SessionState): void {
  const changedSession = currentState.tabId !== state.tabId;
  currentState = state;
  const isActive = state.tabId !== null;
  if (changedSession && currentSettings) renderSettings(currentSettings);
  engineSelect.disabled = sourceLangSelect.disabled = targetLangSelect.disabled = isActive || busy;
  engineLabel.textContent = isActive ? '推理引擎 · 停止同传后可切换引擎和语言' : '推理引擎';

  statusPill.className = `status-pill ${state.phase}`;
  const phaseMap: Record<SessionState['phase'], string> = {
    idle: '待机',
    connecting: '连接中',
    running: state.isDubbing ? '配音中' : '监听中',
    reconnecting: '重连中',
    error: '异常',
  };
  statusPill.textContent = phaseMap[state.phase];

  toggleBtn.disabled = busy;
  toggleBtn.classList.toggle('start', !isActive);
  toggleBtn.classList.toggle('stop', isActive);
  toggleBtnLabel.textContent = busy
    ? '处理中...'
    : isActive
      ? '停止实时语音同传'
      : '开始实时语音同传';

  captureSource.textContent = {
    tab: '标签页输入', video: '静音直采', detecting: '检测音轨中', unavailable: '直采无信号',
  }[state.captureSource] ?? '标签页输入';
  inputMeter.style.width = percent(Math.min(1, state.inputLevel));
  outputMeter.style.width = percent(Math.min(1, state.outputLevel));
  const parts = state.latencyDetail;
  latencyText.textContent = state.latencyMs === null ? '延迟 --'
    : `${parts ? '预计' : '响应'} ${(state.latencyMs / 1000).toFixed(2)}s`;
  latencyDetail.hidden = !parts;
  latencyDetail.textContent = parts
    ? `分句 ${parts.captureMs} · 接口 ${parts.requestMs} · 排队与播放准备 ${parts.queueMs} ms` : '';
  clearQueueBtn.textContent = ['openrouter-audio', 'openai-pipeline'].includes(state.engine)
    ? '清空队列追赶' : '清空播放';
  queueText.textContent = `队列 ${(state.queuedAudioMs / 1000).toFixed(1)}s`;
  segmentsText.textContent = `已同传 ${state.segmentsTranslated} 句`;
  clearQueueBtn.disabled = !isActive;

  showError(actionError || state.errorMessage);

  const fallback = state.captureSource === 'unavailable' && !state.errorMessage && !actionError;
  sourcePreview.classList.toggle('capture-hint', fallback);
  if (fallback) {
    translatedPreview.textContent = '未收到视频音轨，已切回标签页输入。';
    sourcePreview.textContent = '只听译音可先将「视频原声」调至 0%，再取消播放器静音。';
  } else if (state.lastTranslatedText) {
    translatedPreview.textContent = state.lastTranslatedText;
    sourcePreview.textContent =
      state.lastSourceText || state.statusDetail || '';
  } else if (state.phase === 'error' && state.errorMessage) {
    translatedPreview.textContent = `同传出错：${state.errorMessage}`;
    sourcePreview.textContent = '';
  } else if (isActive) {
    translatedPreview.textContent =
      state.statusDetail || '已连接，正在等待视频人声片段...';
    sourcePreview.textContent = state.lastSourceText || '';
  } else {
    translatedPreview.textContent =
      '点击上方按钮后，将在当前视频页开启实时同声传译配音。';
    sourcePreview.textContent = '';
  }
}

async function init(): Promise<void> {
  for (const { code, label } of SOURCE_LANGUAGES) addOption(sourceLangSelect, code, label);
  for (const { code, label } of TARGET_LANGUAGES) addOption(targetLangSelect, code, label);
  currentSettings = await loadSettings();
  renderSettings(currentSettings);

  [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });

  const resp = await sendBg<SessionState>({ type: 'BG_GET_STATE' });
  if (resp?.ok && resp.data) renderState(resp.data);
}

function requestTabStreamIdSync(targetTabId?: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const opts =
      targetTabId !== undefined ? { targetTabId } : {};
    chrome.tabCapture.getMediaStreamId(opts, (streamId) => {
      if (chrome.runtime.lastError || !streamId) {
        reject(
          new Error(
            chrome.runtime.lastError?.message ||
              '无法获取标签页音频捕获权限，请确认当前处于普通视频网页并重试。'
          )
        );
        return;
      }
      resolve(streamId);
    });
  });
}

async function runToggle(action: () => Promise<RuntimeResponse<SessionState>>): Promise<void> {
  busy = true;
  renderState(currentState);
  try {
    const resp = await action();
    if (!resp.ok) throw new Error(resp.error);
    if (resp.data) renderState(resp.data);
  } catch (err) {
    actionError = errorMessage(err);
  } finally {
    busy = false;
    renderState(currentState);
  }
}

toggleBtn.addEventListener('click', () => {
  if (busy || !currentSettings) return;
  actionError = '';
  showError(null);

  if (currentState.tabId !== null) {
    void runToggle(() => sendBg({ type: 'BG_STOP_DUBBING' }));
    return;
  }

  const settings = currentSettings;
  const problem = validateSettingsForStart(settings) ??
    (isRestrictedPage(activeTab?.url) ? RESTRICTED_PAGE_ERROR : null);
  if (problem) {
    showError(problem);
    return;
  }

  void runToggle(async () => {
    // Request both permissions from the button gesture. No audio starts until both succeed.
    const [streamId] = await Promise.all([
      requestTabStreamIdSync(activeTab?.id), allowModelHosts(settings),
    ]);
    return sendBg({ type: 'BG_START_DUBBING', tabId: activeTab?.id, streamId });
  });
});

clearQueueBtn.addEventListener('click', () => {
  void sendBg({ type: 'BG_CLEAR_QUEUE' });
});

const openOptions = () => void chrome.runtime.openOptionsPage();
openOptionsBtn.addEventListener('click', openOptions);
bannerConfigBtn.addEventListener('click', openOptions);

engineSelect.addEventListener('change', async () => {
  const engine = engineSelect.value as EngineId;
  currentSettings = await patchSettings((cur) => ({ ...cur, engine }));
  renderSettings(currentSettings);
});

async function patchTranslation(patch: Partial<AppSettings['translation']>): Promise<void> {
  currentSettings = await patchSettings((cur) => ({
    ...cur,
    translation: { ...cur.translation, ...patch },
  }));
}
sourceLangSelect.addEventListener('change', () =>
  patchTranslation({ sourceLanguage: sourceLangSelect.value }));
targetLangSelect.addEventListener('change', () =>
  patchTranslation({ targetLanguage: targetLangSelect.value }));
showOverlayCheckbox.addEventListener('change', () =>
  patchTranslation({ showOverlay: showOverlayCheckbox.checked }));

function bindAudioLiveControl(input: HTMLInputElement, key: keyof AppSettings['audio']): void {
  input.addEventListener('input', () => {
    const patch = { [key]: input.type === 'checkbox' ? input.checked : Number(input.value) };
    if (currentSettings) {
      currentSettings = { ...currentSettings, audio: { ...currentSettings.audio, ...patch } };
      renderSettings(currentSettings);
    }
    void sendBg({ type: 'BG_UPDATE_AUDIO_CONFIG', audio: patch });
  });
}
bindAudioLiveControl(captureMutedCheckbox, 'captureMutedVideo');
bindAudioLiveControl(autoDuckingCheckbox, 'autoDucking');
bindAudioLiveControl(dubVolInput, 'dubVolume');
bindAudioLiveControl(origVolInput, 'originalVolume');
bindAudioLiveControl(duckVolInput, 'duckedOriginalVolume');
bindAudioLiveControl(speechRateInput, 'speechRate');

chrome.runtime.onMessage.addListener((message: OffscreenEvent) => {
  if (message?.type === 'OFFSCREEN_STATE_UPDATE') renderState(message.state);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[STORAGE_KEY]?.newValue) {
    currentSettings = changes[STORAGE_KEY].newValue as AppSettings;
    renderSettings(currentSettings);
  }
});

void init().catch((err) => {
  actionError = String(err);
  renderState(currentState);
});
