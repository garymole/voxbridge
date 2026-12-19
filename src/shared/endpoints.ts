import type { AppSettings, OpenAIPipelineConfig } from './types';

export function originOf(value: string): string {
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return '';
    return url.origin;
  } catch {
    return '';
  }
}

export function pipelineKey(config: OpenAIPipelineConfig, stage: 'asr' | 'llm' | 'tts'): string {
  const explicit = config[`${stage}ApiKey`].trim();
  if (explicit) return explicit;
  const destination = config[`${stage}BaseUrl`] || config.baseUrl;
  const origin = originOf(destination);
  return origin && origin === originOf(config.baseUrl) ? config.apiKey.trim() : '';
}

export function modelHosts(settings: AppSettings): string[] {
  const p = settings.openaiPipeline;
  let urls: string[];
  switch (settings.engine) {
    case 'openrouter-audio': urls = [settings.openrouterAudio.baseUrl]; break;
    case 'gemini-live': urls = [settings.geminiLive.baseUrl]; break;
    case 'openai-realtime': urls = [settings.openaiRealtime.baseUrl]; break;
    case 'openai-pipeline':
      urls = [p.asrBaseUrl || p.baseUrl, p.llmBaseUrl || p.baseUrl];
      if (p.ttsProvider === 'openai-api') urls.push(p.ttsBaseUrl || p.baseUrl);
      break;
  }
  return [...new Set(urls.map((url) => {
    if (!originOf(url)) throw new Error('请检查所选模型的 Base URL');
    const parsed = new URL(url);
    const scheme = parsed.protocol.replace(/^ws/, 'http');
    return `${scheme}//${parsed.hostname}/*`;
  }))];
}

// Call from a user action. Built-in providers need no extra permission dialog.
export async function allowModelHosts(settings: AppSettings): Promise<void> {
  const granted = chrome.runtime.getManifest().host_permissions ?? [];
  const origins = modelHosts(settings).filter((host) => !granted.includes(host));
  if (origins.length && !await chrome.permissions.request({ origins })) {
    throw new Error('未获得自定义模型接口的访问权限，请在设置中重新授权');
  }
}
