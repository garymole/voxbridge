import { afterEach, describe, expect, it, vi } from 'vitest';
import { allowModelHosts, modelHosts, pipelineKey } from '../src/shared/endpoints';
import { DEFAULT_SETTINGS, normalizeSettings, validateSettingsForStart } from '../src/shared/storage';

afterEach(() => vi.unstubAllGlobals());

describe('Configuration and endpoint isolation', () => {
  it('upgrades only the old OpenRouter default timing pair and preserves manual values', () => {
    const legacy = {
      ...DEFAULT_SETTINGS,
      schemaVersion: 2,
      openrouterAudio: { ...DEFAULT_SETTINGS.openrouterAudio, vadMaxSegmentMs: 5500, vadSilenceMs: 550 },
    };
    expect(normalizeSettings(legacy).openrouterAudio).toMatchObject({ vadMaxSegmentMs: 3000, vadSilenceMs: 400 });
    legacy.openrouterAudio.vadSilenceMs = 500;
    expect(normalizeSettings(legacy).openrouterAudio).toEqual(legacy.openrouterAudio);
    legacy.schemaVersion = DEFAULT_SETTINGS.schemaVersion!;
    legacy.openrouterAudio.vadSilenceMs = 550;
    legacy.openrouterAudio.vadThreshold = 0.015;
    expect(normalizeSettings(legacy).openrouterAudio).toEqual(legacy.openrouterAudio);
  });

  it('replaces retired models on official hosts, once, and leaves gateways alone', () => {
    const d = DEFAULT_SETTINGS;
    const old = {
      ...d, schemaVersion: 3,
      geminiLive: { ...d.geminiLive, apiKey: 'g', model: 'gemini-2.5-flash-native-audio-preview-12-2025' },
      openaiRealtime: { ...d.openaiRealtime, model: 'gpt-realtime-mini', protocol: 'beta' as const },
      openrouterAudio: {
        ...d.openrouterAudio, model: 'openai/gpt-audio-mini', outputMode: 'native-audio' as const,
        voice: 'coral', ttsModel: 'openai/tts-1', vadMaxSegmentMs: 2500,
      },
      openaiPipeline: {
        ...d.openaiPipeline, asrModel: 'whisper-1', llmModel: 'deepseek-chat',
        llmBaseUrl: 'https://api.deepseek.com/v1',
        ttsProvider: 'openai-api' as const, ttsModel: 'gpt-4o-mini-tts',
      },
    };
    const next = normalizeSettings(old);
    expect(next.geminiLive).toMatchObject({ apiKey: 'g', model: 'gemini-4-live-translate' });
    expect(next.openaiRealtime).toMatchObject({ model: 'gpt-realtime-2.1-mini', protocol: 'ga' });
    expect(next.openrouterAudio).toEqual({ ...d.openrouterAudio, vadMaxSegmentMs: 2500 });
    expect(next.openaiPipeline).toMatchObject({
      asrModel: 'gpt-transcribe', llmModel: 'deepseek-flash', ttsProvider: 'browser-speech', ttsModel: '',
    });

    const custom = structuredClone(old);
    custom.geminiLive.baseUrl = 'wss://proxy.example';
    custom.openaiRealtime.baseUrl = custom.openrouterAudio.baseUrl = 'https://proxy.example/v1';
    custom.openaiPipeline.baseUrl = custom.openaiPipeline.llmBaseUrl = 'https://proxy.example/v1';
    expect(normalizeSettings(custom)).toEqual({ ...custom, schemaVersion: d.schemaVersion });

    const chosen = { ...old, schemaVersion: d.schemaVersion };
    expect(normalizeSettings(chosen)).toEqual(chosen);
  });

  it('asks for a TTS model when the speech endpoint is selected without one', () => {
    const s = structuredClone(DEFAULT_SETTINGS);
    s.engine = 'openai-pipeline';
    s.openaiPipeline.apiKey = 'mock';
    expect(validateSettingsForStart(s)).toBeNull();
    s.openaiPipeline.ttsProvider = 'openai-api';
    expect(validateSettingsForStart(s)).toContain('TTS');
  });

  it('requires separate keys for cross-origin pipeline stages', () => {
    const s = structuredClone(DEFAULT_SETTINGS);
    s.engine = 'openai-pipeline';
    const p = s.openaiPipeline;
    p.apiKey = 'mock';
    p.asrBaseUrl = 'https://api.openai.com/alternate';
    expect(pipelineKey(p, 'asr')).toBe('mock');
    p.asrBaseUrl = 'https://other.example/v1';
    expect(pipelineKey(p, 'asr')).toBe('');
    expect(validateSettingsForStart(s)).toContain('ASR');
    p.asrApiKey = 'separate';
    expect(pipelineKey(p, 'asr')).toBe('separate');
    expect(validateSettingsForStart(s)).toBeNull();
    p.llmBaseUrl = 'http://api.openai.com/v1';
    expect(pipelineKey(p, 'llm')).toBe('');
  });

  it('requests only the custom hosts used by the selected engine', async () => {
    const request = vi.fn().mockResolvedValue(false);
    vi.stubGlobal('chrome', {
      permissions: { request },
      runtime: { getManifest: () => ({ host_permissions: ['https://api.openai.com/*'] }) },
    });
    const s = structuredClone(DEFAULT_SETTINGS);
    s.engine = 'openai-pipeline';
    s.openaiPipeline.ttsBaseUrl = 'https://not-in-use.example/v1';
    s.openaiPipeline.ttsProvider = 'browser-speech';
    await allowModelHosts(s);
    expect(request).not.toHaveBeenCalled();
    s.openaiPipeline.asrBaseUrl = 'http://localhost:8001/v1';
    expect(modelHosts(s)).toEqual(['http://localhost/*', 'https://api.openai.com/*']);
    await expect(allowModelHosts(s)).rejects.toThrow('访问权限');
    expect(request).toHaveBeenCalledWith({ origins: ['http://localhost/*'] });
  });

  it('clears stale preset keys and saves a manually entered threshold without re-migrating it', async () => {
    const element = () => ({
      value: '', checked: false, dataset: {} as Record<string, string>,
      classList: { contains: () => false }, appendChild: vi.fn(),
      events: {} as Record<string, () => void>,
      addEventListener(type: string, handler: () => void) { this.events[type] = handler; },
    });
    const fields = new Map<string, ReturnType<typeof element>>();
    const field = (id: string) => {
      if (!fields.has(id)) fields.set(id, element());
      return fields.get(id)!;
    };
    const radio = element();
    radio.value = 'openai-pipeline';
    const preset = element();
    preset.dataset.preset = 'siliconflow';
    vi.stubGlobal('document', {
      getElementById: field, createElement: element, addEventListener: vi.fn(),
      querySelectorAll: (q: string) => q === 'input[name="engine"]' ? [radio]
        : q === '[data-preset]' ? [preset] : [],
    });
    const initial = structuredClone(DEFAULT_SETTINGS);
    initial.engine = 'openai-pipeline';
    initial.openaiPipeline.apiKey = 'old';
    initial.openaiPipeline.asrBaseUrl = 'https://other.example/v1';
    initial.openaiPipeline.asrApiKey = 'independent';
    const save = vi.fn();
    vi.stubGlobal('chrome', {
      storage: { local: { get: async () => ({ voxbridge_settings_v1: initial }), set: save } },
      runtime: {
        getManifest: () => ({ host_permissions: ['https://api.siliconflow.cn/*'] }),
        sendMessage: async () => ({}),
      },
    });
    await import('../src/options/index');
    expect(field('opt-capture-muted').checked).toBe(true);
    field('opt-capture-muted').checked = false;
    expect(field('pipe-asr-key').value).toBe('independent');
    preset.events.click!();
    expect(field('pipe-asr-key').value).toBe('');
    expect(field('pipe-api-key').value).toBe('');
    field('pipe-api-key').value = 'new';
    field('or-vad-threshold').value = '0.015';
    field('save-btn').events.click!();
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]?.[0].voxbridge_settings_v1.openrouterAudio.vadThreshold).toBe(0.015);
    expect(save.mock.calls[0]?.[0].voxbridge_settings_v1.audio.captureMutedVideo).toBe(false);
  });
});
