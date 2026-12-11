import { describe, expect, it } from 'vitest';
import { parseBotEnv } from '../bot-env.js';

const full = {
  BOT_TOKEN: 'token',
  DISCORD_CLIENT_ID: '123',
  ANTHROPIC_API_KEY: 'sk-ant-test',
  VOYAGE_API_KEY: 'pa-test',
  WCL_CLIENT_ID: 'wcl-id',
  WCL_CLIENT_SECRET: 'wcl-secret',
  BLIZZARD_CLIENT_ID: 'blizz-id',
  BLIZZARD_CLIENT_SECRET: 'blizz-secret',
};

describe('parseBotEnv', () => {
  it('accepts the full bot env and applies the cache TTL defaults', () => {
    const env = parseBotEnv(full);
    expect(env.WCL_CLIENT_ID).toBe('wcl-id');
    expect(env.WCL_CACHE_TTL_PARSE_HOURS).toBe(720);
    expect(env.WCL_CACHE_TTL_RANKINGS_HOURS).toBe(24);
  });

  it.each([
    'WCL_CLIENT_ID',
    'WCL_CLIENT_SECRET',
    'BLIZZARD_CLIENT_ID',
    'BLIZZARD_CLIENT_SECRET',
    'ANTHROPIC_API_KEY',
    'BOT_TOKEN',
  ])('requires %s for /zzparse', (key) => {
    expect(() => parseBotEnv({ ...full, [key]: undefined })).toThrow();
    expect(() => parseBotEnv({ ...full, [key]: '' })).toThrow();
  });
});
