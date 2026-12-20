import { ENGINE_SETTINGS, type AppSettings, type OpenAIPipelineConfig } from './types';

type PipelineStage = 'asr' | 'llm' | 'tts';

export function trimBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export function webSocketBase(url: string): string {
  return trimBaseUrl(url).replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
}

export function originOf(value: string): string {
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return '';
    return url.origin;
  } catch {
    return '';
  }
}

export function pipelineBaseUrl(config: OpenAIPipelineConfig, stage: PipelineStage): string {
  return config[`${stage}BaseUrl`] || config.baseUrl;
}

export function pipelineKey(config: OpenAIPipelineConfig, stage: PipelineStage): string {
  const explicit = config[`${stage}ApiKey`].trim();
  if (explicit) return explicit;
  const origin = originOf(pipelineBaseUrl(config, stage));
  return origin && origin === originOf(config.baseUrl) ? config.apiKey.trim() : '';
}

export function modelHosts(settings: AppSettings): string[] {
  let urls = [settings[ENGINE_SETTINGS[settings.engine]].baseUrl];
  if (settings.engine === 'openai-pipeline') {
    const p = settings.openaiPipeline;
    urls = [pipelineBaseUrl(p, 'asr'), pipelineBaseUrl(p, 'llm')];
    if (p.ttsProvider === 'openai-api') urls.push(pipelineBaseUrl(p, 'tts'));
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
