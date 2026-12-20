import type { BackgroundRequest, ContentScriptMessage } from '../shared/messages';
import type { SessionState } from '../shared/types';
import { MutedVideoCapture } from './muted-video';

const HOST_ID = 'voxbridge-hud-host';

// Always dark, because it lies over the video. Fonts are set on .hud because content.css
// resets the host, and page styles win over :host.
const SHADOW_CSS = `
  :host {
    all: initial;
  }
  .hud {
    font-family: "Inter Variable", "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    -webkit-font-smoothing: antialiased;
    position: fixed;
    left: 50%;
    bottom: 28px;
    transform: translateX(-50%);
    pointer-events: auto;
    min-width: 280px;
    max-width: min(760px, 88vw);
    background: rgba(15, 16, 17, 0.88);
    backdrop-filter: blur(20px);
    color: #f0f1f2;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 12px;
    box-shadow: 0 8px 32px rgba(0, 0, 0, 0.45);
    user-select: none;
  }
  .hud.error {
    border-color: rgba(242, 119, 122, 0.5);
  }
  .top-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    padding: 7px 8px 7px 14px;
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
  }
  .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #4cb782;
    flex-shrink: 0;
  }
  .dot.connecting {
    background: #e5b84b;
  }
  .dot.error {
    background: #f2777a;
  }
  .badge {
    font-weight: 500;
  }
  .meta {
    color: #a3a8b0;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
  }
  .actions {
    display: flex;
    gap: 4px;
  }
  .btn {
    height: 24px;
    padding: 0 10px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 12px;
    background: rgba(255, 255, 255, 0.06);
    color: #f0f1f2;
    font-family: inherit;
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    transition: background 0.1s;
  }
  .btn:hover {
    background: rgba(255, 255, 255, 0.14);
  }
  .btn.stop {
    color: #f5999b;
  }
  .caption-wrap {
    padding: 9px 14px 11px;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
  }
  .translated {
    font-size: 15px;
    line-height: 1.45;
    font-weight: 500;
    color: #ffffff;
  }
  .source {
    margin-top: 2px;
    font-size: 12px;
    line-height: 1.4;
    color: #a3a8b0;
  }
  .err-text {
    padding: 0 14px 10px;
    font-size: 12px;
    line-height: 1.45;
    color: #f5999b;
  }
`;

function el<K extends 'div' | 'span' | 'button'>(
  tag: K, className: string, ...children: Array<Node | string>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.append(...children);
  return node;
}

function requestButton(className: string, label: string, type: BackgroundRequest['type']) {
  const button = el('button', className, label);
  button.addEventListener('click', (e) => {
    e.stopPropagation();
    chrome.runtime.sendMessage({ type }).catch(() => {});
  });
  return button;
}

function buildHud() {
  const dot = el('span', 'dot');
  const badge = el('span', 'badge');
  const meta = el('span', 'meta');
  const clearBtn = requestButton('btn', '追赶', 'BG_CLEAR_QUEUE');
  clearBtn.title = '清空当前积压的配音队列';
  const stopBtn = requestButton('btn stop', '停止', 'BG_STOP_DUBBING');
  const handle = el('div', 'top-row',
    el('div', 'status-group', dot, badge, meta),
    el('div', 'actions', clearBtn, stopBtn));
  const error = el('div', 'err-text');
  const translated = el('div', 'translated');
  const source = el('div', 'source');
  const captions = el('div', 'caption-wrap', translated, source);
  const hud = el('div', 'hud', handle, error, captions);

  const host = document.createElement('div');
  host.id = HOST_ID;
  const style = document.createElement('style');
  style.textContent = SHADOW_CSS;
  host.attachShadow({ mode: 'open' }).append(style, hud);
  return { host, hud, handle, dot, badge, meta, error, captions, translated, source };
}

// Hides the element when there is nothing to show.
function showText(node: HTMLElement, text: string | null): void {
  if (text) node.textContent = text;
  node.style.display = text ? 'block' : 'none';
}

function phaseLabel({ phase, isDubbing }: SessionState): string {
  switch (phase) {
    case 'connecting': return '正在连接同传模型...';
    case 'reconnecting': return '正在重连...';
    case 'error': return '同传异常';
    default: return isDubbing ? '同传配音中' : '正在监听视频原声';
  }
}

class PageHudOverlay {
  private ui: ReturnType<typeof buildHud> | null = null;
  private visible = false;

  constructor() {
    document.addEventListener('fullscreenchange', () => {
      if (this.visible) this.mountHost();
    });
  }

  sync(state: SessionState, showOverlay: boolean, showTranscript: boolean): void {
    this.visible = showOverlay && state.phase !== 'idle';
    if (!this.visible) {
      this.ui?.host.remove();
      return;
    }

    if (!this.ui) {
      this.ui = buildHud();
      this.enableDragging(this.ui.handle, this.ui.hud);
    }
    this.mountHost();

    const { hud, dot, badge, meta, error, captions, translated, source } = this.ui;
    const connecting = state.phase === 'connecting' || state.phase === 'reconnecting';
    hud.classList.toggle('error', state.phase === 'error');
    dot.className = connecting ? 'dot connecting' : state.phase === 'error' ? 'dot error' : 'dot';
    badge.textContent = phaseLabel(state);

    const metaParts: string[] = [];
    if (state.captureSource === 'video') metaParts.push('静音直采');
    if (state.captureSource === 'detecting') metaParts.push('检测音轨中');
    if (state.captureSource === 'unavailable') metaParts.push('未收到直采音频');
    if (state.latencyMs !== null) metaParts.push(`${state.latencyMs}ms`);
    if (state.queuedAudioMs > 250) {
      metaParts.push(`缓冲 ${(state.queuedAudioMs / 1000).toFixed(1)}s`);
    }
    meta.textContent = metaParts.join(' · ');

    showText(error, state.errorMessage);
    const hasCaption = showTranscript &&
      Boolean(state.lastTranslatedText || state.lastSourceText || state.statusDetail);
    captions.style.display = hasCaption ? 'block' : 'none';
    if (hasCaption) {
      translated.textContent = state.lastTranslatedText || state.statusDetail || '...';
      showText(source, state.lastSourceText);
    }
  }

  private mountHost(): void {
    if (!this.ui) return;
    const container = document.fullscreenElement || document.documentElement;
    if (this.ui.host.parentElement !== container) container.appendChild(this.ui.host);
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
      hud.style.left = `${x}px`;
      hud.style.top = `${y}px`;
      hud.style.bottom = 'auto';
      hud.style.transform = 'none';
    });

    // The browser releases pointer capture by itself after pointerup.
    handle.addEventListener('pointerup', () => { dragging = false; });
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
