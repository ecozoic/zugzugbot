import { describe, expect, it } from 'vitest';
import { parseWclEnv } from '../wcl-env.js';

describe('parseWclEnv', () => {
  it('defaults cache TTLs to 720h (parse) and 24h (rankings)', () => {
    const out = parseWclEnv({});
    expect(out.WCL_CACHE_TTL_PARSE_HOURS).toBe(720);
    expect(out.WCL_CACHE_TTL_RANKINGS_HOURS).toBe(24);
  });

  it('treats blank TTL values as unset', () => {
    const out = parseWclEnv({
      WCL_CACHE_TTL_PARSE_HOURS: '',
      WCL_CACHE_TTL_RANKINGS_HOURS: '',
    });
    expect(out.WCL_CACHE_TTL_PARSE_HOURS).toBe(720);
    expect(out.WCL_CACHE_TTL_RANKINGS_HOURS).toBe(24);
  });

  it('coerces numeric strings and allows 0 to disable caching', () => {
    const out = parseWclEnv({
      WCL_CACHE_TTL_PARSE_HOURS: '0',
      WCL_CACHE_TTL_RANKINGS_HOURS: '1.5',
    });
    expect(out.WCL_CACHE_TTL_PARSE_HOURS).toBe(0);
    expect(out.WCL_CACHE_TTL_RANKINGS_HOURS).toBe(1.5);
  });

  it('rejects negative or non-numeric TTLs', () => {
    expect(() => parseWclEnv({ WCL_CACHE_TTL_PARSE_HOURS: '-1' })).toThrow();
    expect(() =>
      parseWclEnv({ WCL_CACHE_TTL_RANKINGS_HOURS: 'soon' }),
    ).toThrow();
  });

  it('does not require Discord, Anthropic or Voyage vars', () => {
    expect(() =>
      parseWclEnv({ WCL_CLIENT_ID: 'id', WCL_CLIENT_SECRET: 'secret' }),
    ).not.toThrow();
  });
});
