import { DubbingAudioMixer } from '../audio/mixer';
import { VideoInput } from './video-input';
import { createTranslationEngine } from '../engines/factory';
import type { TranslationEngine, TranscriptUpdate } from '../engines/types';
import {
  respondWith,
  type OffscreenEvent,
  type OffscreenRequest,
  type RuntimeResponse,
} from '../shared/messages';
import { INITIAL_SESSION_STATE } from '../shared/storage';
import type { AppSettings, SessionState } from '../shared/types';
import { errorMessage } from '../shared/util';

function emit(event: OffscreenEvent): void {
  chrome.runtime.sendMessage(event).catch(() => {});
}

class OffscreenSessionController {
  private mixer: DubbingAudioMixer | null = null;
  private engine: TranslationEngine | null = null;
  private captureMutedVideo = false;
  private readonly input = new VideoInput((pcm, rms) => this.engine?.pushAudio(pcm, rms));
  private state: SessionState = structuredClone(INITIAL_SESSION_STATE);
  private currentSourceDraft = '';
  private currentTranslatedDraft = '';
  private lastFinalTranslation = '';
  private engineStatusDetail = '';
  private lastBroadcastAt = 0;

  async start(streamId: string, tabId: number, settings: AppSettings): Promise<SessionState> {
    await this.stop();

    this.state = {
      ...this.state,
      phase: 'connecting',
      tabId,
      engine: settings.engine,
      sourceLanguage: settings.translation.sourceLanguage,
      targetLanguage: settings.translation.targetLanguage,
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
      onBrowserTtsOut: (text, lang, signal, behindMs) =>
        mixer.speakBrowserTts(text, lang, signal, behindMs),
      onDiscardDraft: () => {
        if (this.currentTranslatedDraft) {
          this.currentTranslatedDraft = '';
          this.state.lastTranslatedText = this.lastFinalTranslation;
        }
      },
      onTranscriptUpdate: (update) => this.handleTranscript(update),
      onLatency: (latencyMs, detail) => {
        this.state.latencyDetail = detail ?? null;
        this.state.latencyMs = latencyMs;
      },
      onSegmentCompleted: () => {
        this.state.segmentsTranslated += 1;
        this.engineStatusDetail = '';
        this.broadcastState(true);
      },
      onSegmentSkipped: (durationMs) => { this.state.skippedMs += durationMs; },
      onSegmentEmpty: () => {
        this.state.segmentsEmpty += 1;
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
          this.state.statusDetail =
            telemetry.audioCtxState !== 'running' ? `音频引擎状态：${telemetry.audioCtxState}（正在恢复...）`
            : source === 'detecting' ? '播放器已静音，正在检测视频音轨…'
            : source === 'unavailable' ? '未收到视频音轨，已切回标签页输入。'
            : source === 'video' ? `播放器已静音，正在读取视频音轨（${this.state.inputDb} dB）`
            : telemetry.capturedChunks === 0 ? '正在初始化音频采集节点...'
            : telemetry.inputDb <= -62 ? `未检测到视频声音（${telemetry.inputDb} dB），请确认视频正在播放且未静音`
            : `监听人声中（输入音量 ${telemetry.inputDb} dB）...`;
        }
        this.broadcastState(false);
      },
      onStreamEnded: () => {
        void this.stop().then(() => emit({ type: 'OFFSCREEN_STOPPED_UNEXPECTEDLY' }));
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
      return this.state;
    } catch (err) {
      const message = errorMessage(err);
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

    await engine?.stop().catch(() => {});
    await mixer?.dispose().catch(() => {});

    this.currentSourceDraft = '';
    this.currentTranslatedDraft = '';
    this.lastFinalTranslation = '';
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

  getState(): SessionState {
    return this.state;
  }

  private handleTranscript(update: TranscriptUpdate): void {
    if (update.role === 'source') {
      if (update.isFinal) {
        const text = (update.delta || this.currentSourceDraft).trim();
        if (text) this.state.lastSourceText = text;
        this.currentSourceDraft = '';
      } else {
        this.currentSourceDraft += update.delta;
        this.state.lastSourceText = this.currentSourceDraft.trim();
      }
    } else {
      this.currentTranslatedDraft += update.delta;
      const text = this.currentTranslatedDraft.trim();
      if (text || !update.isFinal) this.state.lastTranslatedText = text;
      if (update.isFinal) {
        if (text) this.lastFinalTranslation = text;
        this.currentTranslatedDraft = '';
      }
    }

    this.broadcastState(true);
  }

  private broadcastState(immediate: boolean): void {
    const now = performance.now();
    if (!immediate && now - this.lastBroadcastAt < 140) return;
    this.lastBroadcastAt = now;
    emit({ type: 'OFFSCREEN_STATE_UPDATE', state: this.state });
  }
}

const controller = new OffscreenSessionController();
chrome.runtime.onConnect.addListener(port => controller.connectVideo(port));

chrome.runtime.onMessage.addListener(
  (message: OffscreenRequest, _sender, sendResponse: (resp: RuntimeResponse) => void) => {
    switch (message?.type) {
      case 'OFFSCREEN_PING':
        sendResponse({ ok: true, data: controller.getState() });
        return false;

      case 'OFFSCREEN_START':
        return respondWith(
          controller.start(message.streamId, message.tabId, message.settings), sendResponse
        );

      case 'OFFSCREEN_STOP':
        return respondWith(controller.stop(), sendResponse);

      case 'OFFSCREEN_UPDATE_AUDIO':
        controller.updateAudio(message.audio);
        sendResponse({ ok: true });
        return false;

      case 'OFFSCREEN_CLEAR_QUEUE':
        controller.clearQueue();
        sendResponse({ ok: true });
        return false;

      default: // Messages for the background, or events emitted by this document.
        return false;
    }
  }
);
