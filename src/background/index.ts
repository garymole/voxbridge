import {
  respondWith,
  type BackgroundRequest,
  type ContentScriptMessage,
  type OffscreenEvent,
  type OffscreenRequest,
  type RuntimeResponse,
} from '../shared/messages';
import {
  INITIAL_SESSION_STATE,
  DEFAULT_SETTINGS,
  loadSettings,
  patchSettings,
  STORAGE_KEY,
  validateSettingsForStart,
} from '../shared/storage';
import {
  ENGINE_SETTINGS,
  type AppSettings,
  type SessionPhase,
  type SessionState,
} from '../shared/types';
import { errorMessage, isRestrictedPage, RESTRICTED_PAGE_ERROR } from '../shared/util';

const OFFSCREEN_PATH = 'offscreen.html';
void chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });

let currentState: SessionState = structuredClone(INITIAL_SESSION_STATE);
let cachedSettings: AppSettings | null = null;

async function hasOffscreenDocument(): Promise<boolean> {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
  });
  return contexts.length > 0;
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
      if (!errorMessage(err).includes('Only a single offscreen document')) throw err;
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

const BADGES: Record<SessionPhase, [text: string, color?: string]> = {
  idle: [''],
  connecting: ['...', '#f59e0b'],
  running: ['LIVE', '#10b981'],
  reconnecting: ['...', '#f59e0b'],
  error: ['ERR', '#ef4444'],
};

function setState(state: SessionState): void {
  currentState = state;
  const [text, color] = BADGES[state.phase];
  void chrome.action.setBadgeText({ text });
  if (color) void chrome.action.setBadgeBackgroundColor({ color });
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
  const settings = cachedSettings ??= await loadSettings();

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
  requestedTabId: number | undefined,
  streamId: string
): Promise<SessionState> {
  const settings = await loadSettings();
  cachedSettings = settings;

  const validationError = validateSettingsForStart(settings);
  if (validationError) {
    throw new Error(validationError);
  }

  const tab = requestedTabId === undefined
    ? (await chrome.tabs.query({ active: true, currentWindow: true }))[0]
    : await chrome.tabs.get(requestedTabId).catch(() => undefined);
  const tabId = requestedTabId ?? tab?.id;
  if (tabId === undefined) {
    throw new Error('未找到当前活动标签页，请切换到视频页面后再开启同传。');
  }
  if (isRestrictedPage(tab?.url)) throw new Error(RESTRICTED_PAGE_ERROR);

  const prevTabId = currentState.tabId;
  if (currentState.phase !== 'idle') {
    await stopDubbing();
  }

  await ensureOffscreenDocument();

  // Keep inactive providers' credentials out of runtime messages.
  const engineKey = ENGINE_SETTINGS[settings.engine];
  const resp = await sendToOffscreen<SessionState>({
    type: 'OFFSCREEN_START',
    streamId,
    tabId,
    settings: {
      ...DEFAULT_SETTINGS,
      engine: settings.engine,
      translation: settings.translation,
      audio: settings.audio,
      [engineKey]: settings[engineKey],
    },
  });

  if (!resp?.ok || !resp.data) {
    await closeOffscreenDocumentIfOpen();
    throw new Error(resp?.ok === false ? resp.error : '启动同传引擎失败');
  }

  setState(resp.data);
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

  setState(structuredClone(INITIAL_SESSION_STATE));
  await syncTabOverlay(currentState, prevTabId);
  return currentState;
}

async function recoverState(): Promise<SessionState> {
  // The service worker may have restarted while the offscreen session kept running.
  if (currentState.phase === 'idle' && await hasOffscreenDocument().catch(() => false)) {
    const ping = await sendToOffscreen<SessionState>({ type: 'OFFSCREEN_PING' }).catch(() => null);
    if (ping?.ok && ping.data) setState(ping.data);
  }
  return currentState;
}

async function clearQueue(): Promise<void> {
  if (await hasOffscreenDocument()) await sendToOffscreen({ type: 'OFFSCREEN_CLEAR_QUEUE' });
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
  if (areaName === 'local' && changes[STORAGE_KEY]?.newValue) {
    cachedSettings = changes[STORAGE_KEY].newValue as AppSettings;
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

    switch (message.type) {
      // Events emitted by Offscreen Document
      case 'OFFSCREEN_STATE_UPDATE': {
        const prevTabId = currentState.tabId;
        setState(message.state);
        void syncTabOverlay(currentState, prevTabId);
        return false;
      }

      case 'OFFSCREEN_STOPPED_UNEXPECTEDLY':
        void stopDubbing();
        return false;

      case 'BG_GET_STATE':
        return respondWith(recoverState(), sendResponse);

      case 'BG_START_DUBBING':
        return respondWith(startDubbing(message.tabId, message.streamId), sendResponse);

      case 'BG_STOP_DUBBING':
        return respondWith(stopDubbing(), sendResponse);

      case 'BG_UPDATE_AUDIO_CONFIG':
        return respondWith(
          patchSettings((cur) => ({ ...cur, audio: { ...cur.audio, ...message.audio } }))
            .then((updated) => updated.audio),
          sendResponse
        );

      case 'BG_CLEAR_QUEUE':
        return respondWith(clearQueue(), sendResponse);

      default:
        return false;
    }
  }
);
