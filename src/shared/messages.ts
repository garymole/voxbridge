import type { AppSettings, AudioMixerConfig, SessionState } from './types';
import { errorMessage } from './util';

export type BackgroundRequest =
  | { type: 'BG_GET_STATE' }
  | {
      type: 'BG_START_DUBBING';
      tabId?: number;
      streamId: string;
    }
  | { type: 'BG_STOP_DUBBING' }
  | { type: 'BG_UPDATE_AUDIO_CONFIG'; audio: Partial<AudioMixerConfig> }
  | { type: 'BG_CLEAR_QUEUE' };

export type OffscreenRequest =
  | {
      type: 'OFFSCREEN_START';
      streamId: string;
      tabId: number;
      settings: AppSettings;
    }
  | { type: 'OFFSCREEN_STOP' }
  | { type: 'OFFSCREEN_UPDATE_AUDIO'; audio: AudioMixerConfig }
  | { type: 'OFFSCREEN_CLEAR_QUEUE' }
  | { type: 'OFFSCREEN_PING' };

export type OffscreenEvent =
  | { type: 'OFFSCREEN_STATE_UPDATE'; state: SessionState }
  | { type: 'OFFSCREEN_STOPPED_UNEXPECTEDLY' };

export interface ContentScriptMessage {
  type: 'CONTENT_STATE_SYNC';
  captureMutedVideo: boolean;
  state: SessionState;
  showOverlay: boolean;
  showTranscript: boolean;
}

export type RuntimeResponse<T = unknown> =
  | { ok: true; data?: T }
  | { ok: false; error: string };

// Returns true so a message listener can keep the channel open until work settles.
export function respondWith(
  work: Promise<unknown>, sendResponse: (resp: RuntimeResponse) => void
): true {
  work.then(
    (data) => sendResponse({ ok: true, data }),
    (err) => sendResponse({ ok: false, error: errorMessage(err) })
  );
  return true;
}

// A content-script port carries only audio and capture status. Model credentials
// and the translation session stay in the trusted extension contexts.
export const VIDEO_AUDIO_PORT = 'voxbridge-video-audio-v1';

export interface VideoAudioFormat {
  sampleRate: number;
  chunkMs: number;
}

export type VideoAudioMessage =
  | { type: 'tab' | 'detecting' | 'unavailable' }
  | { type: 'pcm'; data: string };
