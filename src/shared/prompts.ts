import {
  SOURCE_LANGUAGES,
  TARGET_LANGUAGES,
  type TranslationConfig,
} from './types';

function sourceLanguageName(code: string, auto: string): string {
  if (code === 'auto') return auto;
  return SOURCE_LANGUAGES.find((item) => item.code === code)?.englishName ?? code;
}

export function getTargetLanguageName(code: string): string {
  return TARGET_LANGUAGES.find((item) => item.code === code)?.englishName ?? code;
}

export function getWhisperLanguageCode(code: string): string | undefined {
  if (code === 'auto') return undefined;
  return SOURCE_LANGUAGES.find((item) => item.code === code)?.whisperCode;
}

function getStyleGuidance(style: TranslationConfig['style']): string {
  switch (style) {
    case 'concise':
      return 'Word the spoken translation tightly so it is easy to follow at normal video pace, but never leave out a statement, number, or name.';
    case 'literal':
      return 'Translate faithfully and preserve technical accuracy, numbers, and specific terminology.';
    case 'natural':
    default:
      return 'Translate into idiomatic, expressive spoken phrasing that sounds like a skilled live voice actor.';
  }
}

function withGlossary(lines: string[], config: TranslationConfig, note = ''): string {
  const glossary = config.glossary.trim();
  if (glossary) lines.push(``, `DOMAIN CONTEXT / GLOSSARY${note}:`, glossary);
  return lines.join('\n');
}

/**
 * System prompt for end-to-end Speech-to-Speech models (Gemini Live / OpenAI Realtime).
 */
export function buildSimultaneousInterpreterPrompt(
  config: TranslationConfig
): string {
  const src = sourceLanguageName(config.sourceLanguage, 'any spoken language you hear');
  const dst = getTargetLanguageName(config.targetLanguage);

  return withGlossary([
    `You are a professional real-time simultaneous voice interpreter (同声传译员).`,
    `Your ONLY task is to listen to the incoming video audio stream and immediately speak the translation from ${src} into ${dst}.`,
    ``,
    `STRICT RULES:`,
    `1. ONLY output the spoken translation in ${dst}.`,
    `2. NEVER reply to the speaker, NEVER answer questions asked in the video, NEVER greet, NEVER explain, and NEVER add prefixes like "The speaker says" or "Translation:".`,
    `3. Speak in the first person, matching the speaker's pacing, intent, and emotional tone.`,
    `4. ${getStyleGuidance(config.style)}`,
    `5. If the incoming audio is already in ${dst}, remain silent unless translating non-${dst} segments.`,
    `6. If the audio contains only silence, background music, laughter, applause, or unintelligible noise, stay completely silent and do not hallucinate speech.`,
  ], config, ' (respect these terms)');
}

/**
 * Dedicated live-translation models already interpret. Google documents that they
 * only follow terminology, register and context hints, so send nothing else.
 */
export function buildLiveTranslatePrompt(config: TranslationConfig): string {
  const dst = getTargetLanguageName(config.targetLanguage);
  const src = sourceLanguageName(config.sourceLanguage, '');
  const from = src && ` from ${src}`;
  return withGlossary([
    `You are translating the soundtrack of a video${from} into ${dst} for live dubbing.`,
    getStyleGuidance(config.style),
  ], config, ' (respect these terms)');
}

/**
 * System prompt for text-based LLM translation in Cascaded Pipeline mode (ASR -> LLM -> TTS).
 */
export function buildPipelineTranslationPrompt(
  config: TranslationConfig
): string {
  const src = sourceLanguageName(config.sourceLanguage, 'the detected source language');
  const dst = getTargetLanguageName(config.targetLanguage);

  return withGlossary([
    `You are a real-time video dubbing translator translating speech transcripts from ${src} into spoken ${dst}.`,
    `Rules:`,
    `- Output ONLY the translated spoken text in ${dst} ready to be read aloud by TTS.`,
    `- No quotes, no markdown, no notes, no speaker labels, no explanations.`,
    `- ${getStyleGuidance(config.style)}`,
    `- Keep continuity with any recent context turns provided, without repeating already-translated text.`,
    `- If the input is just filler noise, music symbols, or empty, output an empty string.`,
  ], config);
}
