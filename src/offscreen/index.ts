import { DubbingAudioMixer } from '../audio/mixer';
import { VideoInput } from './video-input';
import { createTranslationEngine } from '../engines/factory';
import type { TranslationEngine, TranscriptUpdate } from '../engines/types';
import type {
  OffscreenEvent,
  OffscreenRequest,
  RuntimeResponse,
} from '../shared/messages';
import { INITIAL_SESSION_STATE } from '../shared/storage';
import type { AppSettings, SessionState, TranscriptEntry } from '../shared/types';

const MAX_HISTORY_ITEMS = 20;

class OffscreenSessionController {
  private mixer: DubbingAudioMixer | null = null;
  private engine: TranslationEngine | null = null;
  private captureMutedVideo = false;
  private readonly input = new VideoInput((pcm, rms) => this.engine?.pushAudio(pcm, rms));
  private state: SessionState = structuredClone(INITIAL_SESSION_STATE);
  private currentSourceDraft = '';
  private currentTranslatedDraft = '';
  private engineStatusDetail = '';
  private lastBroadcastAt = 0;

  async start(
    streamId: string,
    tabId: number,
    tabTitle: string,
    settings: AppSettings
  ): Promise<SessionState> {
    await this.stop();

    this.currentSourceDraft = '';
    this.currentTranslatedDraft = '';
    this.engineStatusDetail = '';
    this.state = {
      ...structuredClone(INITIAL_SESSION_STATE),
      phase: 'connecting',
      tabId,
      tabTitle,
      engine: settings.engine,
      sourceLanguage: settings.translation.sourceLanguage,
      targetLanguage: settings.translation.targetLanguage,
      startedAt: Date.now(),
    };
    this.broadcastState(true);

    const engine = createTranslationEngine(settings, {
      onPhaseChange: (phase, errorMessage) => {
        this.state.phase = phase;
        if (errorMessage !== undefined) {
          this.state.errorMessage = errorMessage;
        }
        this.broadcastState(true);
      },
      onStatusDetail: (detail) => {
        this.engineStatusDetail = detail;
        this.state.statusDetail = detail;
        this.broadcastState(true);
      },
      onPcmAudioOut: (pcm, sampleRate) => mixer.enqueuePcm16(pcm, sampleRate),
      onEncodedAudioOut: (audio, signal) => mixer.enqueueEncodedAudio(audio, signal),
      onBrowserTtsOut: (text, lang, signal) => mixer.speakBrowserTts(text, lang, signal),
      onDiscardDraft: () => {
        if (this.currentTranslatedDraft) {
          this.currentTranslatedDraft = '';
          this.state.lastTranslatedText = this.state.history.at(-1)?.translatedText ?? '';
        }
      },
      onTranscriptUpdate: (update) => {
        this.handleTranscript(update);
      },
      onLatency: (latencyMs, detail) => {
        this.state.latencyDetail = detail ?? null;
        this.state.latencyMs = latencyMs;
      },
      onSegmentCompleted: () => {
        this.state.segmentsTranslated += 1;
        this.engineStatusDetail = '';
        this.broadcastState(true);
      },
    });

    const mixer = new DubbingAudioMixer(settings.audio, {
      onPcmChunk: (pcm, rms) => this.input.tabAudio(pcm, rms),
      onTelemetry: (telemetry) => {
        const source = this.input.source;
        this.state.captureSource = source;
        const direct = source === 'video' ? this.input.meter : null;
        this.state.inputLevel = direct?.level ?? telemetry.inputLevel;
        this.state.inputDb = direct?.db ?? telemetry.inputDb;
        this.state.outputLevel = telemetry.outputLevel;
        this.state.isDubbing = telemetry.isDubbing;
        this.state.queuedAudioMs = telemetry.queuedAudioMs;
        if (this.engineStatusDetail) {
          this.state.statusDetail = this.engineStatusDetail;
        } else if (this.state.phase === 'running') {
          if (telemetry.audioCtxState !== 'running') {
            this.state.statusDetail = `音频引擎状态：${telemetry.audioCtxState}（正在恢复...）`;
          } else if (source === 'detecting') {
            this.state.statusDetail = '播放器已静音，正在检测视频音轨…';
          } else if (source === 'unavailable') {
            this.state.statusDetail = '未收到视频音轨，已切回标签页输入。';
          } else if (source === 'video') {
            this.state.statusDetail = `播放器已静音，正在读取视频音轨（${this.state.inputDb} dB）`;
          } else if (telemetry.capturedChunks === 0) {
            this.state.statusDetail = '正在初始化音频采集节点...';
          } else if (telemetry.inputDb <= -62) {
            this.state.statusDetail = `未检测到视频声音（${telemetry.inputDb} dB），请确认视频正在播放且未静音`;
          } else {
            this.state.statusDetail = `监听人声中（输入音量 ${telemetry.inputDb} dB）...`;
          }
        }
        this.broadcastState(false);
      },
      onStreamEnded: () => {
        void this.handleUnexpectedStop('标签页音频流已结束');
      },
      onAudioError: (message) => {
        this.state.phase = 'error';
        this.state.errorMessage = message;
        this.broadcastState(true);
      },
    });

    this.engine = engine;
    this.mixer = mixer;
    this.captureMutedVideo = settings.audio.captureMutedVideo;

    try {
      await mixer.start(streamId, engine.captureSampleRate, engine.chunkMs);
      await engine.start();
      return this.getStateSnapshot();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.stop();
      this.state.phase = 'error';
      this.state.errorMessage = message;
      this.broadcastState(true);
      throw new Error(message);
    }
  }

  async stop(): Promise<void> {
    const engine = this.engine;
    const mixer = this.mixer;
    this.engine = null;
    this.mixer = null;
    this.captureMutedVideo = false;
    this.input.close();

    if (engine) {
      try {
        await engine.stop();
      } catch {
        // ignore
      }
    }
    if (mixer) {
      try {
        await mixer.dispose();
      } catch {
        // ignore
      }
    }

    this.currentSourceDraft = '';
    this.currentTranslatedDraft = '';
    this.engineStatusDetail = '';
    this.state = structuredClone(INITIAL_SESSION_STATE);
    this.broadcastState(true);
  }

  updateAudio(audio: AppSettings['audio']): void {
    this.captureMutedVideo = audio.captureMutedVideo;
    if (!this.captureMutedVideo) this.input.close();
    this.mixer?.updateConfig(audio);
  }

  connectVideo(port: chrome.runtime.Port): void {
    const engine = this.engine;
    this.input.connect(port, this.state.tabId, this.captureMutedVideo && engine
      ? { sampleRate: engine.captureSampleRate, chunkMs: engine.chunkMs }
      : null);
  }

  clearQueue(): void {
    if (this.engine?.clearQueue) {
      this.engine.clearQueue();
      this.currentSourceDraft = '';
      this.currentTranslatedDraft = '';
      this.engineStatusDetail = '';
      this.state.statusDetail = '';
      this.state.lastTranslatedText = '';
      this.state.lastSourceText = '';
      this.state.latencyDetail = null;
      this.state.latencyMs = null;
    }
    this.mixer?.clearQueue();
    this.state.queuedAudioMs = 0;
    this.state.isDubbing = false;
    this.broadcastState(true);
  }

  getStateSnapshot(): SessionState {
    return {
      ...this.state,
      history: this.state.history.slice(-MAX_HISTORY_ITEMS),
    };
  }

  private handleTranscript(update: TranscriptUpdate): void {
    if (update.role === 'source') {
      if (update.isFinal) {
        const text = (update.delta || this.currentSourceDraft).trim();
        if (text) {
          this.state.lastSourceText = text;
        }
        this.currentSourceDraft = '';
      } else {
        this.currentSourceDraft += update.delta;
        this.state.lastSourceText = this.currentSourceDraft.trim();
      }
    } else {
      if (update.isFinal) {
        const finalTranslated = (
          this.currentTranslatedDraft + update.delta
        ).trim();
        if (finalTranslated) {
          this.state.lastTranslatedText = finalTranslated;
          const entry: TranscriptEntry = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            timestamp: Date.now(),
            sourceText: this.state.lastSourceText,
            translatedText: finalTranslated,
          };
          this.state.history = [...this.state.history, entry].slice(
            -MAX_HISTORY_ITEMS
          );
        }
        this.currentTranslatedDraft = '';
      } else {
        this.currentTranslatedDraft += update.delta;
        this.state.lastTranslatedText = this.currentTranslatedDraft.trim();
      }
    }

    this.broadcastState(true);
  }

  private async handleUnexpectedStop(reason: string): Promise<void> {
    await this.stop();
    const event: OffscreenEvent = {
      type: 'OFFSCREEN_STOPPED_UNEXPECTEDLY',
      reason,
    };
    chrome.runtime.sendMessage(event).catch(() => {});
  }

  private broadcastState(immediate: boolean): void {
    const now = performance.now();
    if (!immediate && now - this.lastBroadcastAt < 140) {
      return;
    }
    this.lastBroadcastAt = now;
    const event: OffscreenEvent = {
      type: 'OFFSCREEN_STATE_UPDATE',
      state: this.getStateSnapshot(),
    };
    chrome.runtime.sendMessage(event).catch(() => {});
  }
}

const controller = new OffscreenSessionController();
chrome.runtime.onConnect.addListener(port => controller.connectVideo(port));

chrome.runtime.onMessage.addListener(
  (
    message: OffscreenRequest,
    _sender,
    sendResponse: (resp: RuntimeResponse) => void
  ) => {
    if (!message || typeof message.type !== 'string') return false;
    if (!message.type.startsWith('OFFSCREEN_')) return false;
    // Ignore outbound events emitted by this document
    if (
      message.type === ('OFFSCREEN_STATE_UPDATE' as string) ||
      message.type === ('OFFSCREEN_STOPPED_UNEXPECTEDLY' as string)
    ) {
      return false;
    }

    switch (message.type) {
      case 'OFFSCREEN_PING':
        sendResponse({ ok: true, data: controller.getStateSnapshot() });
        return false;

      case 'OFFSCREEN_START':
        controller
          .start(
            message.streamId,
            message.tabId,
            message.tabTitle,
            message.settings
          )
          .then((state) => sendResponse({ ok: true, data: state }))
          .catch((err) =>
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })
          );
        return true;

      case 'OFFSCREEN_STOP':
        controller
          .stop()
          .then(() => sendResponse({ ok: true }))
          .catch((err) =>
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            })
          );
        return true;

      case 'OFFSCREEN_UPDATE_AUDIO':
        controller.updateAudio(message.audio);
        sendResponse({ ok: true });
        return false;

      case 'OFFSCREEN_CLEAR_QUEUE':
        controller.clearQueue();
        sendResponse({ ok: true });
        return false;

      default:
        return false;
    }
  }
);
