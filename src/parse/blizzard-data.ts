import { fetchItem, fetchItemSet, fetchSpell } from '../apis/blizzard/index.js';
import { createCache, type WclCache } from './cache.js';
import type { SpellInfo } from './game-data.js';
import {
  cleanText,
  gearItemIds,
  gearSetIds,
  slimItem,
  slimItemSet,
  type ItemCatalog,
  type ItemInfo,
  type ItemSetInfo,
} from './items.js';
import type { ParseProfile } from './profile.js';

/**
 * Blizzard item, item-set and spell responses, slimmed, one JSON file per
 * id. Committed like the rest of `data/blizz/` (synced game data): a
 * fresh checkout or a Fly deploy needs no Blizzard calls for gear the
 * cache already covers. Items and sets rarely change within a patch.
 */
export const BLIZZ_CACHE_DIR = 'data/blizz/cache';
export const BLIZZ_CACHE_TTL_MS = 30 * 24 * 3_600_000;

export function createBlizzardCache(): WclCache {
  return createCache({ dir: BLIZZ_CACHE_DIR });
}

const POOL = 4;

async function inPool<T, R>(
  values: T[],
  fn: (v: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array<R>(values.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(POOL, values.length) }, async () => {
      while (next < values.length) {
        const i = next++;
        out[i] = await fn(values[i]!);
      }
    }),
  );
  return out;
}

/**
 * Items worn by any of the parses and the sets they belong to. A 404
 * (unknown or hidden item) is cached as null and left out.
 */
export async function loadItemCatalog(
  cache: WclCache,
  profiles: ParseProfile[],
): Promise<ItemCatalog> {
  const items = new Map<number, ItemInfo>();
  const itemIds = gearItemIds(profiles);
  const loaded = await inPool(itemIds, (id) =>
    cache.cached<ItemInfo | null>(
      `item:${id}`,
      BLIZZ_CACHE_TTL_MS,
      async () => {
        const r = await fetchItem(id);
        return r ? slimItem(r) : null;
      },
    ),
  );
  for (const info of loaded) if (info) items.set(info.id, info);

  const sets = new Map<number, ItemSetInfo>();
  const setIds = gearSetIds(profiles, { items, sets });
  const loadedSets = await inPool(setIds, (id) =>
    cache.cached<ItemSetInfo | null>(
      `item-set:${id}`,
      BLIZZ_CACHE_TTL_MS,
      async () => {
        const r = await fetchItemSet(id);
        return r ? slimItemSet(r) : null;
      },
    ),
  );
  for (const info of loadedSets) if (info) sets.set(info.id, info);
  return { items, sets };
}

/** Spell tooltips by id; ids the endpoint doesn't expose map to null. */
export async function loadSpellInfo(
  cache: WclCache,
  ids: number[],
): Promise<Map<number, SpellInfo | null>> {
  const unique = [...new Set(ids)].sort((a, b) => a - b);
  const loaded = await inPool(unique, (id) =>
    cache.cached<SpellInfo | null>(
      `spell:${id}`,
      BLIZZ_CACHE_TTL_MS,
      async () => {
        const r = await fetchSpell(id);
        return r
          ? {
              id: r.id,
              name: r.name,
              description: cleanText(r.description ?? ''),
            }
          : null;
      },
    ),
  );
  return new Map(unique.map((id, i) => [id, loaded[i] ?? null]));
}
