import { describe, expect, it } from 'vitest';
import {
  buildGeminiLiveWebSocketUrl,
  buildGeminiSetupPayload,
} from '../src/engines/gemini-live';
import { isLikelyAsrHallucination } from '../src/engines/openai-pipeline';
import {
  buildOpenAIRealtimeSessionUpdate,
  buildOpenAIRealtimeWsUrl,
} from '../src/engines/openai-realtime';
import {
  buildOpenRouterAudioRequestBody,
  decodeStreamingPcm16Fragment,
} from '../src/engines/openrouter-audio';
import { bytesToBase64 } from '../src/audio/pcm';
import {
  DEFAULT_SETTINGS,
  normalizeSettings,
  validateSettingsForStart,
} from '../src/shared/storage';

describe('Translation engines & protocol builders', () => {
  it('builds Gemini Live WebSocket URL from https or wss base', () => {
    const url = buildGeminiLiveWebSocketUrl(
      'https://generativelanguage.googleapis.com/',
      'AIzaTestKey'
    );
    expect(url).toBe(
      'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=AIzaTestKey'
    );
  });

  it('sets the target language and sends only documented fields to the translation model', () => {
    const build = (targetLanguage: string) => buildGeminiSetupPayload(
      DEFAULT_SETTINGS.geminiLive,
      { ...DEFAULT_SETTINGS.translation, targetLanguage, glossary: 'KV Cache' }
    ) as { setup: Record<string, any> };
    const { setup } = build('zh-CN');
    expect(setup.model).toBe('models/gemini-4-live-translate');
    expect(setup.generationConfig.translationConfig).toEqual({
      targetLanguageCode: 'zh-Hans', echoTargetLanguage: false,
    });
    expect(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe('Kore');
    expect(setup.systemInstruction.parts[0].text).toContain('KV Cache');
    expect(setup.realtimeInputConfig).toBeUndefined();
    expect(setup.contextWindowCompression).toBeUndefined();
    expect(build('zh-TW').setup.generationConfig.translationConfig.targetLanguageCode).toBe('zh-Hant');
    expect(build('ja').setup.generationConfig.translationConfig.targetLanguageCode).toBe('ja');
  });

  it('builds a conversational Gemini setup with NO_INTERRUPTION and audio transcription', () => {
    const payload = buildGeminiSetupPayload(
      { ...DEFAULT_SETTINGS.geminiLive, model: 'gemini-live-1' },
      DEFAULT_SETTINGS.translation
    ) as { setup: Record<string, any> };

    expect(payload.setup.model).toBe('models/gemini-live-1');
    expect(payload.setup.generationConfig.translationConfig).toBeUndefined();
    expect(payload.setup.realtimeInputConfig).toEqual({
      activityHandling: 'NO_INTERRUPTION',
    });
    expect(payload.setup.inputAudioTranscription).toEqual({});
    expect(payload.setup.outputAudioTranscription).toEqual({});
    expect(payload.setup.contextWindowCompression).toEqual({
      slidingWindow: {},
    });
  });

  it('builds OpenAI Realtime WS URL and both GA & Beta session.update schemas', () => {
    const wsUrl = buildOpenAIRealtimeWsUrl(
      'https://api.openai.com/v1/',
      'gpt-realtime'
    );
    expect(wsUrl).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime');

    const gaUpdate = buildOpenAIRealtimeSessionUpdate(
      { ...DEFAULT_SETTINGS.openaiRealtime, protocol: 'ga', noInterruption: true },
      DEFAULT_SETTINGS.translation
    ) as { type: string; session: Record<string, unknown> };

    expect(gaUpdate.type).toBe('session.update');
    expect(gaUpdate.session.type).toBe('realtime');
    expect(gaUpdate.session.output_modalities).toEqual(['audio']);
    const gaAudio = gaUpdate.session.audio as {
      input: { turn_detection: { interrupt_response: boolean } };
    };
    expect(gaAudio.input.turn_detection.interrupt_response).toBe(false);

    const betaUpdate = buildOpenAIRealtimeSessionUpdate(
      {
        ...DEFAULT_SETTINGS.openaiRealtime,
        protocol: 'beta',
        noInterruption: true,
      },
      DEFAULT_SETTINGS.translation
    ) as { session: Record<string, unknown> };

    expect(betaUpdate.session.modalities).toEqual(['audio', 'text']);
    expect(betaUpdate.session.input_audio_format).toBe('pcm16');
  });

  it('filters common Whisper silence hallucinations while allowing real speech', () => {
    expect(isLikelyAsrHallucination('')).toBe(true);
    expect(isLikelyAsrHallucination('Thank you for watching.')).toBe(true);
    expect(isLikelyAsrHallucination('ご視聴ありがとうございました。')).toBe(true);
    expect(
      isLikelyAsrHallucination('Today we will look at how GPUs execute kernels.')
    ).toBe(false);
  });

  it('validates API keys per active engine cleanly', () => {
    const s1 = normalizeSettings({ engine: 'gemini-live' });
    expect(validateSettingsForStart(s1)).toContain('Gemini');

    const s2 = normalizeSettings({
      engine: 'gemini-live',
      geminiLive: { ...DEFAULT_SETTINGS.geminiLive, apiKey: 'AIza123' },
    });
    expect(validateSettingsForStart(s2)).toBeNull();

    const s3 = normalizeSettings({
      engine: 'openai-pipeline',
      openaiPipeline: {
        ...DEFAULT_SETTINGS.openaiPipeline,
        apiKey: 'sk-test',
        ttsProvider: 'browser-speech',
      },
    });
    expect(validateSettingsForStart(s3)).toBeNull();

    const s4 = normalizeSettings({ engine: 'openrouter-audio' });
    expect(validateSettingsForStart(s4)).toContain('OpenRouter');

    const s5 = normalizeSettings({
      engine: 'openrouter-audio',
      openrouterAudio: {
        ...DEFAULT_SETTINGS.openrouterAudio,
        apiKey: 'sk-or-v1-demo',
      },
    });
    expect(validateSettingsForStart(s5)).toBeNull();
  });

  it('builds OpenRouter native-audio streaming request and text-mode request accurately', () => {
    const nativeBody = buildOpenRouterAudioRequestBody(
      { ...DEFAULT_SETTINGS.openrouterAudio, model: 'openai/gpt-audio', outputMode: 'native-audio', voice: 'coral' },
      DEFAULT_SETTINGS.translation,
      'AAAA',
      ['上一句译文']
    ) as Record<string, unknown>;

    expect(nativeBody.model).toBe('openai/gpt-audio');
    expect(nativeBody.modalities).toEqual(['text', 'audio']);
    expect(nativeBody.audio).toEqual({ voice: 'coral', format: 'pcm16' });
    expect(nativeBody.stream).toBe(true);

    const textBody = buildOpenRouterAudioRequestBody(
      {
        ...DEFAULT_SETTINGS.openrouterAudio,
        outputMode: 'text-browser-tts',
      },
      DEFAULT_SETTINGS.translation,
      'AAAA',
      []
    ) as Record<string, unknown>;

    expect(textBody.model).toBe('google/gemini-3.5-flash-lite');
    expect(textBody.modalities).toBeUndefined();
    expect(textBody.stream).toBeUndefined();
  });

  it('preserves odd-byte PCM16 alignment across OpenRouter SSE fragments', () => {
    // Two Int16 samples: 0x1234 (LE: 0x34, 0x12) and -1 (LE: 0xff, 0xff)
    // Split awkwardly as 3 bytes in chunk 1 + 1 byte in chunk 2
    const chunk1 = bytesToBase64(new Uint8Array([0x34, 0x12, 0xff]));
    const chunk2 = bytesToBase64(new Uint8Array([0xff]));

    const r1 = decodeStreamingPcm16Fragment(chunk1, null);
    expect(Array.from(r1.pcm)).toEqual([0x1234]);
    expect(r1.nextCarryByte).toBe(0xff);

    const r2 = decodeStreamingPcm16Fragment(chunk2, r1.nextCarryByte);
    expect(Array.from(r2.pcm)).toEqual([-1]);
    expect(r2.nextCarryByte).toBeNull();
  });

  it('migrates legacy v1 0.015 VAD threshold down to 0.0035 automatically', () => {
    const migrated = normalizeSettings({
      engine: 'openrouter-audio',
      openrouterAudio: {
        ...DEFAULT_SETTINGS.openrouterAudio,
        vadThreshold: 0.015,
      },
    });
    expect(migrated.schemaVersion).toBe(DEFAULT_SETTINGS.schemaVersion);
    expect(migrated.openrouterAudio.vadThreshold).toBe(0.0035);
  });
});
