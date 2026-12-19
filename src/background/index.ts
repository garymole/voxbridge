import type {
  BackgroundRequest,
  ContentScriptMessage,
  OffscreenEvent,
  OffscreenRequest,
  RuntimeResponse,
} from '../shared/messages';
import {
  INITIAL_SESSION_STATE,
  DEFAULT_SETTINGS,
  loadSettings,
  patchSettings,
  validateSettingsForStart,
} from '../shared/storage';
import type { AppSettings, SessionState } from '../shared/types';

const OFFSCREEN_PATH = 'offscreen.html';
void chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });

let currentState: SessionState = structuredClone(INITIAL_SESSION_STATE);
let cachedSettings: AppSettings | null = null;

async function getSettingsCached(): Promise<AppSettings> {
  if (!cachedSettings) {
    cachedSettings = await loadSettings();
  }
  return cachedSettings;
}

async function hasOffscreenDocument(): Promise<boolean> {
  const runtimeAny = chrome.runtime as unknown as {
    getContexts?: (filter: {
      contextTypes?: string[];
      documentUrls?: string[];
    }) => Promise<Array<unknown>>;
  };
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_PATH);
  if (typeof runtimeAny.getContexts === 'function') {
    const contexts = await runtimeAny.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl],
    });
    return contexts.length > 0;
  }
  return false;
}

let creatingOffscreen: Promise<void> | null = null;

async function ensureOffscreenDocument(): Promise<void> {
  if (await hasOffscreenDocument()) return;
  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }
  creatingOffscreen = (async () => {
    try {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_PATH,
        reasons: [
          chrome.offscreen.Reason.USER_MEDIA,
          chrome.offscreen.Reason.AUDIO_PLAYBACK,
        ],
        justification:
          'Capture active tab audio for real-time simultaneous voice translation and mix translated dubbing playback with original audio ducking.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('Only a single offscreen document')) {
        throw err;
      }
    }
  })();

  try {
    await creatingOffscreen;
  } finally {
    creatingOffscreen = null;
  }

  await waitForOffscreenReady();
}

async function waitForOffscreenReady(): Promise<void> {
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const resp = await sendToOffscreen({ type: 'OFFSCREEN_PING' });
      if (resp?.ok) return;
    } catch {
      // Offscreen listener not yet registered
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('后台音频页面未就绪，请重试');
}

async function closeOffscreenDocumentIfOpen(): Promise<void> {
  try {
    if (await hasOffscreenDocument()) {
      await chrome.offscreen.closeDocument();
    }
  } catch {
    // ignore
  }
}

function sendToOffscreen<T = unknown>(
  message: OffscreenRequest
): Promise<RuntimeResponse<T>> {
  return chrome.runtime.sendMessage(message) as Promise<RuntimeResponse<T>>;
}

function updateActionBadge(state: SessionState): void {
  switch (state.phase) {
    case 'running':
      void chrome.action.setBadgeText({ text: 'LIVE' });
      void chrome.action.setBadgeBackgroundColor({ color: '#10b981' });
      break;
    case 'connecting':
    case 'reconnecting':
      void chrome.action.setBadgeText({ text: '...' });
      void chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
      break;
    case 'error':
      void chrome.action.setBadgeText({ text: 'ERR' });
      void chrome.action.setBadgeBackgroundColor({ color: '#ef4444' });
      break;
    case 'idle':
    default:
      void chrome.action.setBadgeText({ text: '' });
      break;
  }
}

const injectedTabs = new Set<number>();

async function sendOverlayMessage(
  tabId: number,
  msg: ContentScriptMessage
): Promise<void> {
  try {
    await chrome.tabs.sendMessage(tabId, msg);
  } catch {
    if ((!msg.showOverlay && !msg.captureMutedVideo) || injectedTabs.has(tabId)) return;
    injectedTabs.add(tabId);
    try {
      await chrome.scripting.insertCSS({
        target: { tabId },
        files: ['content.css'],
      });
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['content.js'],
      });
      await chrome.tabs.sendMessage(tabId, msg);
    } catch {
      // Restricted or unloaded page
    }
  }
}

async function syncTabOverlay(state: SessionState, prevTabId?: number | null): Promise<void> {
  const settings = await getSettingsCached();

  if (prevTabId && prevTabId !== state.tabId) {
    const hideMsg: ContentScriptMessage = {
      type: 'CONTENT_STATE_SYNC',
      state: structuredClone(INITIAL_SESSION_STATE),
      captureMutedVideo: false,
      showOverlay: false,
      showTranscript: false,
    };
    chrome.tabs.sendMessage(prevTabId, hideMsg).catch(() => {});
  }

  if (state.tabId !== null) {
    const show = settings.translation.showOverlay;
    const captions = show && settings.translation.showOverlayTranscript;
    const syncMsg: ContentScriptMessage = {
      type: 'CONTENT_STATE_SYNC',
      state: {
        ...state,
        history: [],
        tabTitle: '',
        lastSourceText: captions ? state.lastSourceText : '',
        lastTranslatedText: captions ? state.lastTranslatedText : '',
        statusDetail: captions ? state.statusDetail : '',
        errorMessage: state.errorMessage ? '请在扩展面板查看详细信息' : null,
      },
      captureMutedVideo: settings.audio.captureMutedVideo,
      showOverlay: show,
      showTranscript: captions,
    };
    await sendOverlayMessage(state.tabId, syncMsg);
  }
}

async function startDubbing(
  requestedTabId?: number,
  requestedTitle?: string,
  preAllocatedStreamId?: string
): Promise<SessionState> {
  const settings = await loadSettings();
  cachedSettings = settings;

  const validationError = validateSettingsForStart(settings);
  if (validationError) {
    throw new Error(validationError);
  }

  let tabId = requestedTabId;
  let tabTitle = requestedTitle || '';
  let tabUrl = '';

  if (tabId === undefined) {
    const [activeTab] = await chrome.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (!activeTab?.id) {
      throw new Error('未找到当前活动标签页，请切换到视频页面后再开启同传。');
    }
    tabId = activeTab.id;
    tabTitle = activeTab.title || '当前视频页';
    tabUrl = activeTab.url || '';
  } else {
    try {
      const tab = await chrome.tabs.get(tabId);
      tabTitle = tabTitle || tab.title || '当前视频页';
      tabUrl = tab.url || '';
    } catch {
      // ignore
    }
  }

  if (
    tabUrl.startsWith('chrome://') ||
    tabUrl.startsWith('edge://') ||
    tabUrl.startsWith('chrome-extension://') ||
    tabUrl.startsWith('about:')
  ) {
    throw new Error(
      'Chrome 不允许捕获浏览器内置页面音频，请切换到普通视频网页（如 YouTube / B站 / 网课页面）。'
    );
  }

  const prevTabId = currentState.tabId;
  if (currentState.phase !== 'idle') {
    await stopDubbing();
  }

  await ensureOffscreenDocument();

  const streamId =
    preAllocatedStreamId ||
    (await new Promise<string>((resolve, reject) => {
      chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
        if (chrome.runtime.lastError || !id) {
          reject(
            new Error(
              chrome.runtime.lastError?.message ||
                '无法获取标签页音频捕获权限，请重新点击插件图标启动。'
            )
          );
          return;
        }
        resolve(id);
      });
    }));

  // Keep inactive providers' credentials out of runtime messages.
  const activeSettings: AppSettings = {
    ...DEFAULT_SETTINGS,
    engine: settings.engine,
    translation: settings.translation,
    audio: settings.audio,
    geminiLive: settings.engine === 'gemini-live' ? settings.geminiLive : DEFAULT_SETTINGS.geminiLive,
    openaiRealtime: settings.engine === 'openai-realtime' ? settings.openaiRealtime : DEFAULT_SETTINGS.openaiRealtime,
    openrouterAudio: settings.engine === 'openrouter-audio' ? settings.openrouterAudio : DEFAULT_SETTINGS.openrouterAudio,
    openaiPipeline: settings.engine === 'openai-pipeline' ? settings.openaiPipeline : DEFAULT_SETTINGS.openaiPipeline,
  };
  const resp = await sendToOffscreen<SessionState>({
    type: 'OFFSCREEN_START',
    streamId,
    tabId,
    tabTitle,
    settings: activeSettings,
  });

  if (!resp?.ok || !resp.data) {
    await closeOffscreenDocumentIfOpen();
    throw new Error(resp?.ok === false ? resp.error : '启动同传引擎失败');
  }

  currentState = resp.data;
  updateActionBadge(currentState);
  await syncTabOverlay(currentState, prevTabId);
  return currentState;
}

async function stopDubbing(): Promise<SessionState> {
  const prevTabId = currentState.tabId;

  if (await hasOffscreenDocument()) {
    try {
      await sendToOffscreen({ type: 'OFFSCREEN_STOP' });
    } catch {
      // ignore
    }
    await closeOffscreenDocumentIfOpen();
  }

  currentState = structuredClone(INITIAL_SESSION_STATE);
  updateActionBadge(currentState);
  await syncTabOverlay(currentState, prevTabId);
  return currentState;
}

chrome.tabs.onUpdated.addListener((tabId, changes) => {
  if (changes.status === 'loading') injectedTabs.delete(tabId);
});

chrome.tabs.onRemoved.addListener((closedTabId) => {
  injectedTabs.delete(closedTabId);
  if (currentState.tabId === closedTabId && currentState.phase !== 'idle') {
    void stopDubbing();
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && changes.voxbridge_settings_v1?.newValue) {
    cachedSettings = changes.voxbridge_settings_v1.newValue as AppSettings;
    if (currentState.tabId !== null) {
      void syncTabOverlay(currentState);
      void sendToOffscreen({
        type: 'OFFSCREEN_UPDATE_AUDIO', audio: cachedSettings.audio,
      }).catch(() => {});
    }
  }
});

chrome.runtime.onMessage.addListener(
  (
    message: BackgroundRequest | OffscreenEvent,
    sender,
    sendResponse: (resp: RuntimeResponse) => void
  ) => {
    if (!message || typeof message.type !== 'string') return false;

    if (sender.tab && !sender.url?.startsWith(chrome.runtime.getURL(''))) {
      if (sender.tab.id !== currentState.tabId ||
          (message.type !== 'BG_CLEAR_QUEUE' && message.type !== 'BG_STOP_DUBBING')) {
        return false;
      }
    }

    // Events emitted by Offscreen Document
    if (message.type === 'OFFSCREEN_STATE_UPDATE') {
      const prevTabId = currentState.tabId;
      currentState = message.state;
      updateActionBadge(currentState);
      void syncTabOverlay(currentState, prevTabId);
      return false;
    }

    if (message.type === 'OFFSCREEN_STOPPED_UNEXPECTEDLY') {
      void stopDubbing();
      return false;
    }

    if (!message.type.startsWith('BG_')) return false;

    switch (message.type) {
      case 'BG_GET_STATE':
        if (currentState.phase === 'idle') {
          hasOffscreenDocument()
            .then(async (open) => {
              if (open) {
                const ping = await sendToOffscreen<SessionState>({
                  type: 'OFFSCREEN_PING',
                }).catch(() => null);
                if (ping?.ok && ping.data) {
                  currentState = ping.data;
                  updateActionBadge(currentState);
                }
              }
              sendResponse({ ok: true, data: currentState });
            })
            .catch(() => sendResponse({ ok: true, data: currentState }));
          return true;
        }
        sendResponse({ ok: true, data: currentState });
        return false;

      case 'BG_START_DUBBING':
        startDubbing(message.tabId, message.tabTitle, message.streamId)
          .then((state) => sendResponse({ ok: true, data: state }))
          .catch((err) =>
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })
          );
        return true;

      case 'BG_STOP_DUBBING':
        stopDubbing()
          .then((state) => sendResponse({ ok: true, data: state }))
          .catch((err) =>
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })
          );
        return true;

      case 'BG_UPDATE_AUDIO_CONFIG':
        patchSettings((cur) => ({
          ...cur,
          audio: { ...cur.audio, ...message.audio },
        }))
          .then((updated) => sendResponse({ ok: true, data: updated.audio }))
          .catch((err) =>
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })
          );
        return true;

      case 'BG_CLEAR_QUEUE':
        hasOffscreenDocument()
          .then(async (open) => {
            if (open) {
              await sendToOffscreen({ type: 'OFFSCREEN_CLEAR_QUEUE' });
            }
            sendResponse({ ok: true });
          })
          .catch((err) =>
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })
          );
        return true;

      case 'BG_OPEN_OPTIONS':
        chrome.runtime.openOptionsPage();
        sendResponse({ ok: true });
        return false;

      default:
        return false;
    }
  }
);
