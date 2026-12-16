/**
 * Tests for how the thinking level is read from the environment.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { geminiThinkingConfig } from './gemini';

describe('geminiThinkingConfig', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(['MEDIUM', 'medium', ' "MEDIUM" '])('reads %s', (value) => {
    vi.stubEnv('GEMINI_THINKING_LEVEL', value);
    expect(geminiThinkingConfig()).toEqual({ thinkingLevel: 'MEDIUM' });
  });

  it.each([undefined, '', '  '])('leaves the model default when it is %j', (value) => {
    vi.stubEnv('GEMINI_THINKING_LEVEL', value);
    expect(geminiThinkingConfig()).toBeUndefined();
  });

  it('refuses a value that is not a level', () => {
    vi.stubEnv('GEMINI_THINKING_LEVEL', 'MAXIMUM');
    expect(() => geminiThinkingConfig()).toThrow('MAXIMUM');
  });
});
