import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const DEFAULT_CACHE_DIR = 'data/wcl-cache';

export interface CacheEntry<T> {
  fetchedAt: number;
  key: string;
  value: T;
}

export interface CacheStats {
  /** Fresh entry served from disk. */
  hits: number;
  /** No usable entry (absent, `--refresh`, or unreadable); loaded live. */
  misses: number;
  /** Entry existed but was past its TTL; reloaded live. */
  expired: number;
  /** Live load failed; an older entry was served instead. */
  staleFallbacks: number;
}

export interface CacheOptions {
  dir?: string;
  /** Skip reads (still writes) — the CLI's `--refresh`. */
  refresh?: boolean;
  now?: () => number;
  warn?: (message: string) => void;
}

export interface WclCache {
  cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T>;
  stats(): CacheStats;
}

/**
 * Key → filename. Keys contain `:` (invalid on Windows) and WCL report
 * codes are case-sensitive while Windows/macOS filesystems usually
 * aren't, so a readable slug alone could collide; the hash suffix keeps
 * `AbC` and `abc` apart.
 */
export function cacheFileName(key: string): string {
  const slug = key.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120);
  const hash = createHash('sha1').update(key).digest('hex').slice(0, 10);
  return `${slug}-${hash}.json`;
}

/**
 * Read-through JSON file cache. One file per key under `dir`.
 * `ttlMs <= 0` disables caching for that call entirely (no read, no
 * write, no stale fallback).
 */
export function createCache(options: CacheOptions = {}): WclCache {
  const dir = options.dir ?? DEFAULT_CACHE_DIR;
  const refresh = options.refresh ?? false;
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((m: string) => console.warn(m));
  const stats: CacheStats = {
    hits: 0,
    misses: 0,
    expired: 0,
    staleFallbacks: 0,
  };

  async function readEntry<T>(key: string): Promise<CacheEntry<T> | null> {
    const path = join(dir, cacheFileName(key));
    let raw: string;
    try {
      raw = await readFile(path, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    try {
      const entry = JSON.parse(raw) as CacheEntry<T>;
      if (typeof entry.fetchedAt !== 'number' || !('value' in entry)) {
        throw new Error('missing fetchedAt/value');
      }
      return entry;
    } catch (err) {
      warn(
        `[wcl-cache] ignoring unreadable entry ${path}: ${(err as Error).message}`,
      );
      return null;
    }
  }

  async function writeEntry<T>(key: string, value: T): Promise<void> {
    await mkdir(dir, { recursive: true });
    const entry: CacheEntry<T> = { fetchedAt: now(), key, value };
    await writeFile(join(dir, cacheFileName(key)), JSON.stringify(entry));
  }

  async function cached<T>(
    key: string,
    ttlMs: number,
    load: () => Promise<T>,
  ): Promise<T> {
    if (ttlMs <= 0) {
      stats.misses++;
      return load();
    }

    const existing = await readEntry<T>(key);
    if (!refresh && existing && now() - existing.fetchedAt < ttlMs) {
      stats.hits++;
      return existing.value;
    }

    let value: T;
    try {
      value = await load();
    } catch (err) {
      if (!existing) throw err;
      stats.staleFallbacks++;
      const ageH = ((now() - existing.fetchedAt) / 3_600_000).toFixed(1);
      warn(
        `[wcl-cache] live load failed for ${key} (${(err as Error).message}); serving cached copy from ${ageH}h ago`,
      );
      return existing.value;
    }

    if (existing && !refresh) stats.expired++;
    else stats.misses++;
    await writeEntry(key, value);
    return value;
  }

  return {
    cached,
    stats: () => ({ ...stats }),
  };
}

export function hoursToMs(hours: number): number {
  return hours * 3_600_000;
}
