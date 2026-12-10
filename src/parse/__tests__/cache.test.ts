import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cacheFileName, createCache } from '../cache.js';

const HOUR = 3_600_000;

describe('createCache', () => {
  let dir: string;
  let clock: number;
  const now = () => clock;
  const warn = vi.fn();

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'wcl-cache-test-'));
    clock = 1_000_000;
    warn.mockReset();
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('loads on miss, then serves a fresh hit without calling load', async () => {
    const cache = createCache({ dir, now, warn });
    const load = vi.fn(async () => ({ n: 1 }));

    expect(await cache.cached('report:abc', HOUR, load)).toEqual({ n: 1 });
    clock += HOUR / 2;
    expect(await cache.cached('report:abc', HOUR, load)).toEqual({ n: 1 });

    expect(load).toHaveBeenCalledTimes(1);
    expect(cache.stats()).toEqual({
      hits: 1,
      misses: 1,
      expired: 0,
      staleFallbacks: 0,
    });
  });

  it('persists across cache instances (i.e. CLI runs)', async () => {
    await createCache({ dir, now, warn }).cached('k', HOUR, async () => 'v1');
    const second = createCache({ dir, now, warn });
    const load = vi.fn(async () => 'v2');
    expect(await second.cached('k', HOUR, load)).toBe('v1');
    expect(load).not.toHaveBeenCalled();
  });

  it('refetches and overwrites an expired entry', async () => {
    const cache = createCache({ dir, now, warn });
    await cache.cached('k', HOUR, async () => 'old');
    clock += HOUR + 1;
    expect(await cache.cached('k', HOUR, async () => 'new')).toBe('new');
    clock += 1;
    expect(await cache.cached('k', HOUR, async () => 'newer')).toBe('new');
    expect(cache.stats()).toMatchObject({ misses: 1, expired: 1, hits: 1 });
  });

  it('falls back to the stale entry with a warning when the refetch fails', async () => {
    const cache = createCache({ dir, now, warn });
    await cache.cached('k', HOUR, async () => 'old');
    clock += 2 * HOUR;
    const out = await cache.cached('k', HOUR, async () => {
      throw new Error('Warcraft Logs API 429');
    });
    expect(out).toBe('old');
    expect(cache.stats().staleFallbacks).toBe(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/429.*2\.0h ago/));
  });

  it('rethrows when the load fails and nothing is cached', async () => {
    const cache = createCache({ dir, now, warn });
    await expect(
      cache.cached('k', HOUR, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
  });

  it('refresh skips reads but still writes', async () => {
    await createCache({ dir, now, warn }).cached('k', HOUR, async () => 'old');
    const refreshing = createCache({ dir, now, warn, refresh: true });
    expect(await refreshing.cached('k', HOUR, async () => 'new')).toBe('new');
    expect(refreshing.stats()).toMatchObject({ misses: 1, hits: 0 });

    const after = createCache({ dir, now, warn });
    expect(await after.cached('k', HOUR, async () => 'unused')).toBe('new');
  });

  it('ttl 0 disables caching: always loads, never writes', async () => {
    const cache = createCache({ dir, now, warn });
    const load = vi.fn(async () => 'v');
    await cache.cached('k', 0, load);
    await cache.cached('k', 0, load);
    expect(load).toHaveBeenCalledTimes(2);
    await expect(readdir(dir)).resolves.toEqual([]);
  });

  it('treats an unreadable entry as a miss and warns', async () => {
    await writeFile(join(dir, cacheFileName('k')), '{not json');
    const cache = createCache({ dir, now, warn });
    expect(await cache.cached('k', HOUR, async () => 'v')).toBe('v');
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/unreadable/));
  });
});

describe('cacheFileName', () => {
  it('is filesystem-safe', () => {
    expect(cacheFileName('parse:AbC:1:10')).toMatch(/^[A-Za-z0-9._-]+\.json$/);
  });

  it('keeps keys that differ only by case apart', () => {
    expect(cacheFileName('report:AbC').toLowerCase()).not.toBe(
      cacheFileName('report:abc').toLowerCase(),
    );
  });
});
