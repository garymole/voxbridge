import { pipelineBaseUrl, pipelineKey, trimBaseUrl } from '../shared/endpoints';
import { encodeWavFromInt16, normalizePcm16ForSpeech } from '../audio/pcm';
import type { VadSegment } from '../audio/vad';
import {
  buildPipelineTranslationPrompt,
  getWhisperLanguageCode,
} from '../shared/prompts';
import type { OpenAIPipelineConfig, TranslationConfig } from '../shared/types';
import type { TranslationEngineCallbacks } from './types';
import { httpError } from './request-error';
import { readSpeech, SegmentedEngine, type SegmentTask } from './segmented';

interface ContextTurn {
  source: string;
  translated: string;
}

const MAX_CONTEXT_TURNS = 4;

const HALLUCINATION_PATTERNS = [
  /^thanks?\s+for\s+watching[.!]?$/i,
  /^thank\s+you\s+for\s+watching[.!]?$/i,
  /^please\s+subscribe[.!]?$/i,
  /^subtitles?\s+by/i,
  /^amara\.org$/i,
  /^ご視聴ありがとうございました[。!！]?$/,
  /^字幕由.*提供$/,
  /^谢谢观看[。!！]?$/,
  /^\.+$/,
];

export function isLikelyAsrHallucination(text: string): boolean {
  const cleaned = text.trim();
  if (!cleaned || cleaned.length < 2) return true;
  return HALLUCINATION_PATTERNS.some((re) => re.test(cleaned));
}

/**
 * These models reason before answering unless told not to, which adds delay to every
 * sentence. Compatible servers may reject unknown fields, so only send the switch to
 * models that document it.
 */
export function lowLatencyChatOptions(model: string): Record<string, unknown> {
  if (model.startsWith('gpt-6-luna')) return { reasoning_effort: 'none' };
  if (/^deepseek-(flash|v4-)/.test(model)) return { thinking: { type: 'disabled' } };
  return {};
}

/**
 * Universal OpenAI-compatible cascaded dubbing pipeline:
 * Tab PCM (16kHz) -> Smart VAD Segmenter -> ASR (/audio/transcriptions)
 * -> Context-aware LLM (/chat/completions) -> TTS (/audio/speech or Browser SpeechSynthesis).
 *
 * Runs up to 2 segments concurrently while strictly preserving spoken output order.
 */
export class OpenAIPipelineEngine extends SegmentedEngine {
  private contextHistory: ContextTurn[] = [];

  constructor(
    private readonly config: OpenAIPipelineConfig,
    private readonly translation: TranslationConfig,
    callbacks: TranslationEngineCallbacks
  ) {
    super(config, callbacks, '流水线', 18000);
  }

  protected clearContext(): void {
    this.contextHistory = [];
  }

  protected async processSegment(task: SegmentTask): Promise<void> {
    const { signal } = task;
    const source = await this.request(task, (attempt) => this.runAsr(task.segment, attempt));
    signal.throwIfAborted();
    if (isLikelyAsrHallucination(source)) {
      this.callbacks.onStatusDetail?.('');
      this.callbacks.onSegmentEmpty?.();
      return;
    }
    const translated = await this.request(task, (attempt) => this.runLlmTranslate(source, attempt));
    signal.throwIfAborted();
    if (!translated) {
      this.callbacks.onStatusDetail?.('');
      this.callbacks.onSegmentEmpty?.();
      return;
    }
    const audio = this.config.ttsProvider === 'openai-api'
      ? await this.request(task, (attempt) => this.runOpenAiTts(translated, attempt)) : undefined;
    signal.throwIfAborted();
    await this.playSpeech(task, translated, this.translation.targetLanguage, audio);
    signal.throwIfAborted();
    this.contextHistory.push({ source, translated });
    if (this.contextHistory.length > MAX_CONTEXT_TURNS) this.contextHistory.shift();
    this.callbacks.onTranscriptUpdate({ role: 'source', delta: source, isFinal: true });
    this.callbacks.onTranscriptUpdate({ role: 'translated', delta: translated, isFinal: true });
    this.callbacks.onPhaseChange('running', null);
    this.callbacks.onSegmentCompleted();
  }

  private async runAsr(segment: VadSegment, signal: AbortSignal): Promise<string> {
    const wavBuffer = encodeWavFromInt16(normalizePcm16ForSpeech(segment.pcm), segment.sampleRate);
    this.callbacks.onStatusDetail?.(
      `已捕获 ${(segment.durationMs / 1000).toFixed(1)}s 语音，正在语音识别...`
    );

    const formData = new FormData();
    formData.append(
      'file',
      new Blob([wavBuffer], { type: 'audio/wav' }),
      'segment.wav'
    );
    const model = this.config.asrModel.trim();
    formData.append('model', model);

    const whisperLang = getWhisperLanguageCode(this.translation.sourceLanguage);
    if (whisperLang) {
      // gpt-transcribe replaced the single language field with a list.
      formData.append(model.startsWith('gpt-transcribe') ? 'languages[]' : 'language', whisperLang);
    }

    const res = await this.post('asr', '/audio/transcriptions', formData, signal);
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      const json = (await res.json()) as { text?: string };
      return (json.text ?? '').trim();
    }
    return (await res.text()).trim();
  }

  private async runLlmTranslate(sourceText: string, signal: AbortSignal): Promise<string> {
    const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      {
        role: 'system',
        content: buildPipelineTranslationPrompt(this.translation),
      },
    ];

    for (const turn of this.contextHistory) {
      messages.push({ role: 'user', content: turn.source });
      messages.push({ role: 'assistant', content: turn.translated });
    }
    messages.push({ role: 'user', content: sourceText });
    const model = this.config.llmModel.trim();

    const res = await this.post('llm', '/chat/completions', {
      model,
      temperature: 0.25,
      ...lowLatencyChatOptions(model),
      messages,
    }, signal);
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return (json.choices?.[0]?.message?.content ?? '').trim();
  }

  private async runOpenAiTts(text: string, signal: AbortSignal): Promise<ArrayBuffer> {
    const res = await this.post('tts', '/audio/speech', {
      model: this.config.ttsModel.trim(),
      voice: this.config.ttsVoice.trim() || 'coral',
      input: text,
      response_format: 'mp3',
    }, signal);
    return readSpeech(res);
  }

  private async post(
    stage: 'asr' | 'llm' | 'tts', path: string, payload: FormData | object, signal: AbortSignal
  ): Promise<Response> {
    const form = payload instanceof FormData;
    const res = await fetch(trimBaseUrl(pipelineBaseUrl(this.config, stage)) + path, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${pipelineKey(this.config, stage)}`,
        ...(form ? {} : { 'Content-Type': 'application/json' }),
      },
      body: form ? payload : JSON.stringify(payload),
      signal,
    });
    if (!res.ok) {
      const reason = (await res.text().catch(() => res.statusText)).slice(0, 240);
      throw httpError(res, `${stage.toUpperCase()} HTTP ${res.status}: ${reason}`);
    }
    return res;
  }
}
