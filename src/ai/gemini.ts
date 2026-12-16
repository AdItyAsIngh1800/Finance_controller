/**
 * Gemini client construction and configuration.
 *
 * The model id is configuration rather than a literal: Gemini's naming has
 * iterated repeatedly this year, and a stale id fails as a 404 at whatever
 * moment it is first exercised. Keeping it in the environment means correcting
 * it does not require a code change.
 *
 * @module
 */

import { GoogleGenAI, ThinkingLevel, type ThinkingConfig } from '@google/genai';

/**
 * Reads a required environment variable, stripping surrounding quotes.
 *
 * A value pasted into `.env.local` as `MODEL="gemini-3.6-flash"` will arrive
 * with its quotes intact under some loaders. Stripping them here turns a
 * confusing 404 into a value that simply works.
 */
function required(name: string): string {
  // A computed index is safe here and only here: these are server-only values
  // with no `NEXT_PUBLIC_` prefix, read in a real Node `process.env`. The same
  // pattern silently breaks in the browser, where Next inlines only statically
  // written `process.env.NEXT_PUBLIC_X` references — see src/lib/supabase/env.ts.
  const raw = process.env[name];
  if (raw === undefined || raw.trim().length === 0) {
    throw new Error(
      `Missing required environment variable ${name}. ` +
        `Copy .env.example to .env.local and fill it in.`,
    );
  }
  return raw.trim().replace(/^["']|["']$/g, '');
}

/** The configured model id. */
export function geminiModelId(): string {
  return required('GEMINI_MODEL_ID');
}

/** Levels a deployment may ask for. Not every model accepts every one. */
const THINKING_LEVELS: readonly ThinkingLevel[] = [
  ThinkingLevel.MINIMAL,
  ThinkingLevel.LOW,
  ThinkingLevel.MEDIUM,
  ThinkingLevel.HIGH,
];

/**
 * How much the model reasons before answering, from `GEMINI_THINKING_LEVEL`.
 *
 * Optional, unlike the model id: every model has its own default, so leaving it
 * unset is a working configuration. A value that is set but not recognised is an
 * error, because ignoring it would leave the operator believing it had applied.
 *
 * @returns The setting to send, or `undefined` to use the model's default.
 * @throws {Error} If the variable is set to something that is not a level.
 */
export function geminiThinkingConfig(): ThinkingConfig | undefined {
  if ((process.env.GEMINI_THINKING_LEVEL ?? '').trim().length === 0) return undefined;

  const value = required('GEMINI_THINKING_LEVEL').toUpperCase();
  const thinkingLevel = THINKING_LEVELS.find((level) => level === value);
  if (thinkingLevel === undefined) {
    throw new Error(
      `GEMINI_THINKING_LEVEL is "${value}". Use one of: ${THINKING_LEVELS.join(', ')}.`,
    );
  }
  return { thinkingLevel };
}

/**
 * Creates a Gemini client.
 *
 * Server-side only. The API key is never exposed to the browser, which is why
 * every model call in this application originates from a route handler.
 */
export function createGeminiClient(): GoogleGenAI {
  return new GoogleGenAI({ apiKey: required('GEMINI_API_KEY') });
}
