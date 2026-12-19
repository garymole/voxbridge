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
  validateSettingsForStart,
} from '../shared/storage';
import {
  SOURCE_LANGUAGES,
  TARGET_LANGUAGES,
  type AppSettings,
  type EngineId,
  type SessionState,
} from '../shared/types';

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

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
let activeTabInfo: { id?: number; title?: string; url?: string } = {};
let busy = false;
let actionError = '';

function sendBg<T = unknown>(msg: BackgroundRequest): Promise<RuntimeResponse<T>> {
  return chrome.runtime.sendMessage(msg) as Promise<RuntimeResponse<T>>;
}

function populateLanguages(): void {
  for (const item of SOURCE_LANGUAGES) {
    const opt = document.createElement('option');
    opt.value = item.code;
    opt.textContent = item.label;
    sourceLangSelect.appendChild(opt);
  }
  for (const item of TARGET_LANGUAGES) {
    const opt = document.createElement('option');
    opt.value = item.code;
    opt.textContent = item.label;
    targetLangSelect.appendChild(opt);
  }
}

function renderSettings(settings: AppSettings): void {
  const active = currentState.tabId !== null;
  const engine = active ? currentState.engine : settings.engine;
  engineSelect.value = engine;
  engineBadge.textContent = ENGINE_LABELS[engine];
  sourceLangSelect.value = active ? currentState.sourceLanguage : settings.translation.sourceLanguage;
  targetLangSelect.value = active ? currentState.targetLanguage : settings.translation.targetLanguage;

  autoDuckingCheckbox.checked = settings.audio.autoDucking;
  dubVolInput.value = String(settings.audio.dubVolume);
  dubVolVal.textContent = `${Math.round(settings.audio.dubVolume * 100)}%`;

  origVolInput.value = String(settings.audio.originalVolume);
  origVolVal.textContent = `${Math.round(settings.audio.originalVolume * 100)}%`;

  duckVolInput.value = String(settings.audio.duckedOriginalVolume);
  duckVolVal.textContent = `${Math.round(settings.audio.duckedOriginalVolume * 100)}%`;

  speechRateInput.value = String(settings.audio.speechRate);
  rateVal.textContent = `${settings.audio.speechRate.toFixed(2)}x`;

  showOverlayCheckbox.checked = settings.translation.showOverlay;
  captureMutedCheckbox.checked = settings.audio.captureMutedVideo;

  const missingMsg = validateSettingsForStart(settings);
  if (!active && missingMsg) {
    missingKeyText.textContent = missingMsg;
    missingKeyBanner.classList.remove('hidden');
  } else {
    missingKeyBanner.classList.add('hidden');
  }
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
  inputMeter.style.width = `${Math.round(Math.min(1, state.inputLevel) * 100)}%`;
  outputMeter.style.width = `${Math.round(Math.min(1, state.outputLevel) * 100)}%`;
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

  if (actionError || state.errorMessage) {
    errorBanner.textContent = actionError || state.errorMessage;
    errorBanner.classList.remove('hidden');
  } else {
    errorBanner.classList.add('hidden');
  }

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
  populateLanguages();
  currentSettings = await loadSettings();
  renderSettings(currentSettings);

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab) {
    activeTabInfo = { id: tab.id, title: tab.title, url: tab.url };
  }

  const resp = await sendBg<SessionState>({ type: 'BG_GET_STATE' });
  if (resp?.ok && resp.data) {
    renderState(resp.data);
  }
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

toggleBtn.addEventListener('click', () => {
  if (busy || !currentSettings) return;
  actionError = '';
  errorBanner.classList.add('hidden');

  if (currentState.tabId === null) {
    const err = validateSettingsForStart(currentSettings);
    if (err) {
      errorBanner.textContent = err;
      errorBanner.classList.remove('hidden');
      return;
    }

    const tabUrl = activeTabInfo.url || '';
    if (
      tabUrl.startsWith('chrome://') ||
      tabUrl.startsWith('edge://') ||
      tabUrl.startsWith('chrome-extension://') ||
      tabUrl.startsWith('about:')
    ) {
      errorBanner.textContent =
        'Chrome 不允许捕获浏览器内置页面音频，请切换到普通视频网页（如 YouTube / B站 / 网课页面）。';
      errorBanner.classList.remove('hidden');
      return;
    }

    busy = true;
    renderState(currentState);

    // Request both permissions from the button gesture. No audio starts until both succeed.
    Promise.all([requestTabStreamIdSync(activeTabInfo.id), allowModelHosts(currentSettings)])
      .then(([streamId]) =>
        sendBg<SessionState>({
          type: 'BG_START_DUBBING',
          tabId: activeTabInfo.id,
          tabTitle: activeTabInfo.title,
          streamId,
        })
      )
      .then((resp) => {
        if (!resp.ok) {
          actionError = resp.error;
        } else if (resp.data) {
          renderState(resp.data);
        }
      })
      .catch((err) => {
        actionError = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        busy = false;
        renderState(currentState);
      });
    return;
  }

  busy = true;
  renderState(currentState);
  sendBg<SessionState>({ type: 'BG_STOP_DUBBING' })
    .then((resp) => {
      if (!resp.ok) throw new Error(resp.error);
      if (resp.data) renderState(resp.data);
    })
    .catch((err) => { actionError = err instanceof Error ? err.message : String(err); })
    .finally(() => {
      busy = false;
      renderState(currentState);
    });
});

clearQueueBtn.addEventListener('click', () => {
  void sendBg({ type: 'BG_CLEAR_QUEUE' });
});

const openOptions = () => {
  void sendBg({ type: 'BG_OPEN_OPTIONS' });
};
openOptionsBtn.addEventListener('click', openOptions);
bannerConfigBtn.addEventListener('click', openOptions);

engineSelect.addEventListener('change', async () => {
  const engine = engineSelect.value as EngineId;
  currentSettings = await patchSettings((cur) => ({ ...cur, engine }));
  renderSettings(currentSettings);
});

sourceLangSelect.addEventListener('change', async () => {
  const sourceLanguage = sourceLangSelect.value;
  currentSettings = await patchSettings((cur) => ({
    ...cur,
    translation: { ...cur.translation, sourceLanguage },
  }));
});

targetLangSelect.addEventListener('change', async () => {
  const targetLanguage = targetLangSelect.value;
  currentSettings = await patchSettings((cur) => ({
    ...cur,
    translation: { ...cur.translation, targetLanguage },
  }));
});

showOverlayCheckbox.addEventListener('change', async () => {
  const showOverlay = showOverlayCheckbox.checked;
  currentSettings = await patchSettings((cur) => ({
    ...cur,
    translation: { ...cur.translation, showOverlay },
  }));
});

function bindAudioLiveControl(
  input: HTMLInputElement,
  onRead: () => Partial<AppSettings['audio']>
): void {
  const handler = () => {
    const patch = onRead();
    if (currentSettings) {
      currentSettings = {
        ...currentSettings,
        audio: { ...currentSettings.audio, ...patch },
      };
      renderSettings(currentSettings);
    }
    void sendBg({ type: 'BG_UPDATE_AUDIO_CONFIG', audio: patch });
  };
  input.addEventListener('input', handler);
}

bindAudioLiveControl(captureMutedCheckbox, () => ({
  captureMutedVideo: captureMutedCheckbox.checked,
}));
bindAudioLiveControl(autoDuckingCheckbox, () => ({
  autoDucking: autoDuckingCheckbox.checked,
}));
bindAudioLiveControl(dubVolInput, () => ({
  dubVolume: Number(dubVolInput.value),
}));
bindAudioLiveControl(origVolInput, () => ({
  originalVolume: Number(origVolInput.value),
}));
bindAudioLiveControl(duckVolInput, () => ({
  duckedOriginalVolume: Number(duckVolInput.value),
}));
bindAudioLiveControl(speechRateInput, () => ({
  speechRate: Number(speechRateInput.value),
}));

chrome.runtime.onMessage.addListener((message: OffscreenEvent) => {
  if (message?.type === 'OFFSCREEN_STATE_UPDATE') {
    renderState(message.state);
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.voxbridge_settings_v1?.newValue) {
    currentSettings = changes.voxbridge_settings_v1.newValue as AppSettings;
    renderSettings(currentSettings);
  }
});

void init().catch((err) => {
  actionError = String(err);
  renderState(currentState);
});
