import { describe, expect, it } from 'vitest';
import { parseAnthropicEnv } from '../anthropic-env.js';

describe('parseAnthropicEnv', () => {
  it('needs only ANTHROPIC_API_KEY (no Discord or Voyage vars)', () => {
    expect(parseAnthropicEnv({ ANTHROPIC_API_KEY: 'sk-ant-test' })).toEqual({
      ANTHROPIC_API_KEY: 'sk-ant-test',
    });
  });

  it('rejects a missing or malformed key', () => {
    expect(() => parseAnthropicEnv({})).toThrow();
    expect(() =>
      parseAnthropicEnv({ ANTHROPIC_API_KEY: 'pa-wrong' }),
    ).toThrow();
  });
});
