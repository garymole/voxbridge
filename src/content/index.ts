import type { BackgroundRequest, ContentScriptMessage } from '../shared/messages';
import type { SessionState } from '../shared/types';
import { MutedVideoCapture } from './muted-video';

const HOST_ID = 'voxbridge-hud-host';

const SHADOW_CSS = `
  :host {
    all: initial;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  .hud {
    position: fixed;
    left: 50%;
    bottom: 28px;
    transform: translateX(-50%);
    pointer-events: auto;
    min-width: 280px;
    max-width: min(760px, 88vw);
    background: rgba(11, 15, 28, 0.86);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    color: #f8fafc;
    border: 1px solid rgba(56, 189, 248, 0.28);
    border-radius: 14px;
    box-shadow: 0 12px 34px rgba(0, 0, 0, 0.42);
    padding: 10px 14px;
    user-select: none;
    transition: opacity 0.2s ease, border-color 0.2s ease;
  }
  .hud.dubbing {
    border-color: rgba(16, 185, 129, 0.6);
    box-shadow: 0 12px 36px rgba(16, 185, 129, 0.18);
  }
  .hud.error {
    border-color: rgba(239, 68, 68, 0.7);
  }
  .top-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    cursor: grab;
  }
  .top-row:active {
    cursor: grabbing;
  }
  .status-group {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    color: #cbd5e1;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    background: #10b981;
    box-shadow: 0 0 8px #10b981;
    flex-shrink: 0;
  }
  .dot.connecting {
    background: #f59e0b;
    box-shadow: 0 0 8px #f59e0b;
  }
  .dot.error {
    background: #ef4444;
    box-shadow: 0 0 8px #ef4444;
  }
  .badge {
    font-weight: 600;
    color: #e2e8f0;
  }
  .meta {
    color: #94a3b8;
    font-size: 11px;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .btn {
    border: 1px solid rgba(148, 163, 184, 0.28);
    background: rgba(30, 41, 59, 0.75);
    color: #e2e8f0;
    font-size: 11px;
    padding: 3px 8px;
    border-radius: 7px;
    cursor: pointer;
    transition: background 0.15s ease;
  }
  .btn:hover {
    background: rgba(51, 65, 85, 0.95);
  }
  .btn.stop {
    border-color: rgba(239, 68, 68, 0.45);
    color: #fca5a5;
  }
  .btn.stop:hover {
    background: rgba(239, 68, 68, 0.24);
  }
  .caption-wrap {
    margin-top: 8px;
    padding-top: 7px;
    border-top: 1px solid rgba(148, 163, 184, 0.16);
  }
  .translated {
    font-size: 15px;
    line-height: 1.45;
    font-weight: 500;
    color: #ffffff;
    text-shadow: 0 1px 2px rgba(0, 0, 0, 0.6);
  }
  .source {
    margin-top: 3px;
    font-size: 12px;
    line-height: 1.35;
    color: #94a3b8;
  }
  .err-text {
    margin-top: 6px;
    font-size: 12px;
    color: #fca5a5;
  }
`;

class PageHudOverlay {
  private host: HTMLDivElement | null = null;
  private shadow: ShadowRoot | null = null;
  private hudEl: HTMLDivElement | null = null;
  private dotEl: HTMLSpanElement | null = null;
  private badgeEl: HTMLSpanElement | null = null;
  private metaEl: HTMLSpanElement | null = null;
  private captionWrapEl: HTMLDivElement | null = null;
  private translatedEl: HTMLDivElement | null = null;
  private sourceEl: HTMLDivElement | null = null;
  private errorEl: HTMLDivElement | null = null;

  private customPos: { x: number; y: number } | null = null;
  private visible = false;

  constructor() {
    document.addEventListener('fullscreenchange', () => {
      if (this.visible) {
        this.mountHost();
      }
    });
  }

  sync(state: SessionState, showOverlay: boolean, showTranscript: boolean): void {
    const shouldShow = showOverlay && state.phase !== 'idle';
    if (!shouldShow) {
      this.hide();
      return;
    }

    this.visible = true;
    this.ensureDom();
    this.mountHost();

    if (
      !this.hudEl ||
      !this.dotEl ||
      !this.badgeEl ||
      !this.metaEl ||
      !this.captionWrapEl ||
      !this.translatedEl ||
      !this.sourceEl ||
      !this.errorEl
    ) {
      return;
    }

    this.hudEl.classList.toggle('dubbing', state.isDubbing);
    this.hudEl.classList.toggle('error', state.phase === 'error');

    this.dotEl.className = 'dot';
    if (state.phase === 'connecting' || state.phase === 'reconnecting') {
      this.dotEl.classList.add('connecting');
    } else if (state.phase === 'error') {
      this.dotEl.classList.add('error');
    }

    const phaseLabel =
      state.phase === 'connecting'
        ? '正在连接同传模型...'
        : state.phase === 'reconnecting'
          ? '正在重连...'
          : state.phase === 'error'
            ? '同传异常'
            : state.isDubbing
              ? '同传配音中'
              : '正在监听视频原声';
    this.badgeEl.textContent = phaseLabel;

    const metaParts: string[] = [];
    if (state.captureSource === 'video') metaParts.push('静音直采');
    if (state.captureSource === 'detecting') metaParts.push('检测音轨中');
    if (state.captureSource === 'unavailable') metaParts.push('未收到直采音频');
    if (state.latencyMs !== null) metaParts.push(`${state.latencyMs}ms`);
    if (state.queuedAudioMs > 250) {
      metaParts.push(`缓冲 ${(state.queuedAudioMs / 1000).toFixed(1)}s`);
    }
    this.metaEl.textContent = metaParts.join(' · ');

    if (state.errorMessage) {
      this.errorEl.textContent = state.errorMessage;
      this.errorEl.style.display = 'block';
    } else {
      this.errorEl.style.display = 'none';
    }

    const hasCaption =
      showTranscript &&
      Boolean(
        state.lastTranslatedText || state.lastSourceText || state.statusDetail
      );
    if (hasCaption) {
      this.captionWrapEl.style.display = 'block';
      this.translatedEl.textContent =
        state.lastTranslatedText || state.statusDetail || '...';
      if (state.lastSourceText) {
        this.sourceEl.textContent = state.lastSourceText;
        this.sourceEl.style.display = 'block';
      } else {
        this.sourceEl.style.display = 'none';
      }
    } else {
      this.captionWrapEl.style.display = 'none';
    }
  }

  hide(): void {
    this.visible = false;
    if (this.host && this.host.parentElement) {
      this.host.remove();
    }
  }

  private ensureDom(): void {
    if (this.host && this.shadow) return;

    const host = document.createElement('div');
    host.id = HOST_ID;
    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = SHADOW_CSS;

    const hud = document.createElement('div');
    hud.className = 'hud';

    const topRow = document.createElement('div');
    topRow.className = 'top-row';

    const statusGroup = document.createElement('div');
    statusGroup.className = 'status-group';

    const dot = document.createElement('span');
    dot.className = 'dot';
    const badge = document.createElement('span');
    badge.className = 'badge';
    const meta = document.createElement('span');
    meta.className = 'meta';

    statusGroup.append(dot, badge, meta);

    const actions = document.createElement('div');
    actions.className = 'actions';

    const clearBtn = document.createElement('button');
    clearBtn.className = 'btn';
    clearBtn.textContent = '追赶';
    clearBtn.title = '清空当前积压的配音队列';
    clearBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const req: BackgroundRequest = { type: 'BG_CLEAR_QUEUE' };
      chrome.runtime.sendMessage(req).catch(() => {});
    });

    const stopBtn = document.createElement('button');
    stopBtn.className = 'btn stop';
    stopBtn.textContent = '停止';
    stopBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const req: BackgroundRequest = { type: 'BG_STOP_DUBBING' };
      chrome.runtime.sendMessage(req).catch(() => {});
    });

    actions.append(clearBtn, stopBtn);
    topRow.append(statusGroup, actions);

    const errorEl = document.createElement('div');
    errorEl.className = 'err-text';
    errorEl.style.display = 'none';

    const captionWrap = document.createElement('div');
    captionWrap.className = 'caption-wrap';
    captionWrap.style.display = 'none';

    const translatedEl = document.createElement('div');
    translatedEl.className = 'translated';
    const sourceEl = document.createElement('div');
    sourceEl.className = 'source';

    captionWrap.append(translatedEl, sourceEl);
    hud.append(topRow, errorEl, captionWrap);

    shadow.append(style, hud);

    this.enableDragging(topRow, hud);

    this.host = host;
    this.shadow = shadow;
    this.hudEl = hud;
    this.dotEl = dot;
    this.badgeEl = badge;
    this.metaEl = meta;
    this.captionWrapEl = captionWrap;
    this.translatedEl = translatedEl;
    this.sourceEl = sourceEl;
    this.errorEl = errorEl;
  }

  private mountHost(): void {
    if (!this.host) return;
    const container = document.fullscreenElement || document.documentElement;
    if (this.host.parentElement !== container) {
      container.appendChild(this.host);
    }
    if (this.customPos && this.hudEl) {
      this.hudEl.style.left = `${this.customPos.x}px`;
      this.hudEl.style.top = `${this.customPos.y}px`;
      this.hudEl.style.bottom = 'auto';
      this.hudEl.style.transform = 'none';
    }
  }

  private enableDragging(handle: HTMLElement, hud: HTMLElement): void {
    let dragging = false;
    let offsetX = 0;
    let offsetY = 0;

    handle.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      dragging = true;
      const rect = hud.getBoundingClientRect();
      offsetX = e.clientX - rect.left;
      offsetY = e.clientY - rect.top;
      handle.setPointerCapture(e.pointerId);
    });

    handle.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const x = Math.max(8, Math.min(window.innerWidth - 180, e.clientX - offsetX));
      const y = Math.max(8, Math.min(window.innerHeight - 60, e.clientY - offsetY));
      this.customPos = { x, y };
      hud.style.left = `${x}px`;
      hud.style.top = `${y}px`;
      hud.style.bottom = 'auto';
      hud.style.transform = 'none';
    });

    handle.addEventListener('pointerup', (e) => {
      if (!dragging) return;
      dragging = false;
      try {
        handle.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
    });
  }
}

const overlay = new PageHudOverlay();
const capture = new MutedVideoCapture();

chrome.runtime.onMessage.addListener((message: ContentScriptMessage) => {
  if (message?.type === 'CONTENT_STATE_SYNC') {
    const { phase, tabId } = message.state;
    capture.sync(message.captureMutedVideo && tabId !== null && phase !== 'idle' && phase !== 'connecting');
    overlay.sync(message.state, message.showOverlay, message.showTranscript);
  }
});
