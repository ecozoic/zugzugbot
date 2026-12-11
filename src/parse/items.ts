import type { ItemResponse, ItemSetResponse } from '../apis/blizzard/index.js';
import type { GearPiece, ParseProfile } from './profile.js';

/**
 * Item and item-set data from the Blizzard Game Data API, slimmed to what
 * the comparison uses (plan 2.14). Pure: fetching and caching live in
 * `blizzard-data.ts`.
 */
export interface ItemEffectText {
  spellId: number;
  spellName: string;
  /** "Equip: …" / "Use: …" tooltip text. */
  text: string;
}

export interface ItemInfo {
  id: number;
  name: string;
  /** Inventory type name ("Trinket", "Head"); null when not equippable. */
  slot: string | null;
  /** Base item level; the worn level is on the GearPiece. */
  baseItemLevel: number | null;
  quality: string | null;
  setId: number | null;
  effects: ItemEffectText[];
}

export interface ItemSetBonus {
  pieces: number;
  text: string;
}

export interface ItemSetInfo {
  id: number;
  name: string;
  itemIds: number[];
  bonuses: ItemSetBonus[];
}

export interface ItemCatalog {
  items: Map<number, ItemInfo>;
  sets: Map<number, ItemSetInfo>;
}

export function slimItem(r: ItemResponse): ItemInfo {
  const preview = r.preview_item;
  return {
    id: r.id,
    name: r.name,
    slot: r.inventory_type?.name ?? null,
    baseItemLevel: r.level ?? null,
    quality: r.quality?.name ?? null,
    setId: preview?.set?.item_set.id ?? null,
    effects: (preview?.spells ?? [])
      .filter((s) => s.description)
      .map((s) => ({
        spellId: s.spell.id,
        spellName: s.spell.name,
        text: cleanText(s.description!),
      })),
  };
}

export function slimItemSet(r: ItemSetResponse): ItemSetInfo {
  return {
    id: r.id,
    name: r.name,
    itemIds: (r.items ?? []).map((i) => i.id),
    bonuses: (r.effects ?? [])
      .map((e) => ({
        pieces: e.required_count,
        text: cleanText(e.display_string.replace(/^\(\d+\)\s*/, '')),
      }))
      .sort((a, b) => a.pieces - b.pieces),
  };
}

/** Blizzard text uses CRLF and runs of spaces for layout. */
export function cleanText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

/** Every equipped item id across the parses (gems and enchants excluded). */
export function gearItemIds(profiles: ParseProfile[]): number[] {
  const ids = new Set<number>();
  for (const p of profiles) for (const g of p.gear ?? []) ids.add(g.id);
  return [...ids].sort((a, b) => a - b);
}

/** The set a worn piece belongs to: Blizzard's item data, else WCL's set id. */
export function pieceSetId(
  piece: GearPiece,
  catalog: ItemCatalog,
): number | null {
  return catalog.items.get(piece.id)?.setId ?? piece.setId ?? null;
}

export function gearSetIds(
  profiles: ParseProfile[],
  catalog: ItemCatalog,
): number[] {
  const ids = new Set<number>();
  for (const p of profiles) {
    for (const g of p.gear ?? []) {
      const id = pieceSetId(g, catalog);
      if (id !== null) ids.add(id);
    }
  }
  return [...ids].sort((a, b) => a - b);
}

/**
 * Equipped pieces per set. A piece counts once per distinct item id: two
 * copies of one set ring would not both count in game either.
 */
export function setPieceCounts(
  gear: GearPiece[],
  catalog: ItemCatalog,
): Map<number, number> {
  const seen = new Map<number, Set<number>>();
  for (const g of gear) {
    const setId = pieceSetId(g, catalog);
    if (setId === null) continue;
    const items = seen.get(setId) ?? new Set<number>();
    items.add(g.id);
    seen.set(setId, items);
  }
  return new Map([...seen].map(([id, items]) => [id, items.size]));
}

export type ItemMatchBasis =
  | 'spell-id'
  | 'name'
  | 'set-bonus'
  | 'item-text'
  | 'icon'
  | 'spell-id-near'
  | 'co-occurrence';

export interface ItemMatch {
  kind: 'item' | 'set';
  /** Item id, or set id for a set bonus. */
  id: number;
  name: string;
  basis: ItemMatchBasis;
  /** Set bonuses: the pieces the bonus needs. */
  pieces?: number;
}

/** A buff, debuff or damage row to attribute to an item. */
export interface EffectQuery {
  name: string;
  /** Aura or ability ids seen for this name. */
  ids: number[];
  /** WCL icons seen for this name. */
  icons: string[];
  /** Indexes (into the matcher's profiles) of the parses that have it. */
  presentIn: number[];
}

/**
 * A proc aura's id usually sits just after its item's "Equip:" spell
 * (Gebbo's Bottomless Bag 1292291 → Seriously Sharp Seashell 1292299,
 * Brittle Torga Totem 1292300). Only the nearest worn item within this
 * distance counts, and only when it is unique.
 */
export const NEAR_SPELL_ID = 16;

/**
 * Words that appear in item text as stat names; a single-word aura named
 * after one (a racial "Haste" buff) must not match by text.
 */
const STAT_WORDS = new Set([
  'haste',
  'mastery',
  'versatility',
  'critical',
  'strike',
  'intellect',
  'agility',
  'strength',
  'stamina',
  'armor',
  'leech',
  'avoidance',
  'speed',
]);

/**
 * Verbs Blizzard uses when an item or set bonus produces an effect:
 * "grants Divine Arbiter", "applying Venomfang", "calling forth an
 * Acidbrood Scourge", "rending a Necrotic Tear". A bare mention is not
 * enough: the Frost set's "Shatter damage increased by 5%" and the
 * Vengeance set's "generates 2 Soul Fragments" name class mechanics the
 * set only modifies.
 */
const GRANT_VERBS =
  'grants?|granting|gains?|gaining|apply|applies|applying|inflicts?|inflicting|rends?|rending|summons?|summoning|calls? forth|calling forth|emits?|emitting|unleash(?:es|ing)?|discharges?|discharging|fires?|firing|launch(?:es|ing)?';

/**
 * Whether `text` says it grants, applies or summons `name` (see
 * GRANT_VERBS), with the same name rules as `mentions`.
 */
export function grants(text: string, name: string): boolean {
  if (!mentions(text, name)) return false;
  const words = name.trim().split(/\s+/);
  const nameRe = escapeRegExp(name.trim());
  const re = new RegExp(
    `\\b(?:${GRANT_VERBS})\\s+(?:(?:an?|the|your)\\s+)?${nameRe}($|[^\\w'])`,
    words.length === 1 ? '' : 'i',
  );
  // Single-word names stay case-sensitive (see `mentions`); the verbs are
  // lowercase in Blizzard text anyway.
  return re.test(text);
}

/**
 * Co-occurrence alone matched a racial (Visage, id 372014) to a ring worn
 * by the same 8 tops. Effects of current items have ids close to their
 * item's own effect ids (Gebbo's Bottomless Bag 1292291: its fish and
 * scroll buffs 1306870–1308014), so a co-occurrence match also needs an
 * id within this distance of one of the item's effect spell ids.
 */
export const CO_OCCURRENCE_MAX_ID_GAP = 20_000;

interface WornItem {
  info: ItemInfo;
  wearers: Set<number>;
  icons: Set<string>;
}

function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Whether `text` names `name` as a game term. Multi-word names match
 * case-insensitively on word boundaries; a single word must be at least
 * 6 letters, not a stat, and capitalized in the text as Blizzard writes
 * spell names ("applying Venomfang").
 */
export function mentions(text: string, name: string): boolean {
  const trimmed = name.trim();
  if (trimmed.length < 4) return false;
  const words = trimmed.split(/\s+/);
  if (words.length === 1) {
    if (trimmed.length < 6 || STAT_WORDS.has(trimmed.toLowerCase())) {
      return false;
    }
    return new RegExp(`(^|[^\\w'])${escapeRegExp(trimmed)}($|[^\\w'])`).test(
      text,
    );
  }
  return new RegExp(`(^|[^\\w'])${escapeRegExp(trimmed)}($|[^\\w'])`, 'i').test(
    text,
  );
}

/**
 * Attributes buffs, debuffs and damage rows to items, from the items the
 * parses wear (plan 2.14). In order, the first that matches wins:
 * 1. `spell-id`: the effect's id is an item's "Use:"/"Equip:" spell id.
 * 2. `name`: the effect is named after the item or its spell.
 * 3. `set-bonus`: a worn set's bonus text grants or applies it (see
 *    `grants`: Divine Arbiter and Divine Power from the Retribution set,
 *    Venomfang from Bite of Zul'jan).
 * 4. `item-text`: a worn item's effect text grants or applies it.
 * 5. `icon`: WCL gave the effect a worn item's icon (the old heuristic).
 * 6. `spell-id-near`: the nearest worn item spell id is within
 *    NEAR_SPELL_ID, and no other worn item is as near.
 * 7. `co-occurrence`: exactly the parses wearing one item have the
 *    effect, no other worn item has that exact set of wearers, and the
 *    effect's id is within CO_OCCURRENCE_MAX_ID_GAP of the item's. Only
 *    for effects 2 or more parses have and 2 or more lack: "every top
 *    but not the target" matched whichever single item had that pattern
 *    (Arcanoweave Insight, an embellishment, to a trinket on Biqqi's set).
 * Talent and cast checks happen before this, in the caller. With
 * `strongOnly` icon and co-occurrence are skipped: used for damage rows,
 * where pets and class passives would otherwise ride on coincidences
 * (the icon test for damage rows lives in `itemDamageNames`, with its
 * share guard). Searing Lightwood (1296735) is Sharpened Lightwood
 * Slasher's proc (1296732) by spell id.
 */
export type ItemMatcher = (
  q: EffectQuery,
  opts?: { strongOnly?: boolean },
) => ItemMatch | null;

export function buildItemMatcher(
  profiles: ParseProfile[],
  catalog: ItemCatalog,
): ItemMatcher {
  const worn = new Map<number, WornItem>();
  const wornSets = new Set<number>();
  profiles.forEach((p, i) => {
    for (const g of p.gear ?? []) {
      const info = catalog.items.get(g.id);
      if (!info) continue;
      const w = worn.get(g.id) ?? {
        info,
        wearers: new Set<number>(),
        icons: new Set<string>(),
      };
      w.wearers.add(i);
      if (g.icon) w.icons.add(g.icon);
      worn.set(g.id, w);
      const setId = pieceSetId(g, catalog);
      if (setId !== null) wornSets.add(setId);
    }
  });
  const items = [...worn.values()];
  const sets = [...wornSets]
    .map((id) => catalog.sets.get(id))
    .filter((s): s is ItemSetInfo => s !== undefined);
  const asMatch = (w: WornItem, basis: ItemMatchBasis): ItemMatch => ({
    kind: 'item',
    id: w.info.id,
    name: w.info.name,
    basis,
  });
  const wearerKey = (s: Iterable<number>) =>
    [...s].sort((a, b) => a - b).join(',');
  const byWearers = new Map<string, WornItem[]>();
  for (const w of items) {
    const key = wearerKey(w.wearers);
    byWearers.set(key, [...(byWearers.get(key) ?? []), w]);
  }

  return (q, opts) => {
    const ids = new Set(q.ids);
    const n = norm(q.name);
    const bySpellId = items.find((w) =>
      w.info.effects.some((e) => ids.has(e.spellId)),
    );
    if (bySpellId) return asMatch(bySpellId, 'spell-id');
    const byName = items.find(
      (w) =>
        norm(w.info.name) === n ||
        w.info.effects.some((e) => norm(e.spellName) === n),
    );
    if (byName) return asMatch(byName, 'name');
    for (const s of sets) {
      const bonus = s.bonuses.find((b) => grants(b.text, q.name));
      if (bonus) {
        return {
          kind: 'set',
          id: s.id,
          name: s.name,
          basis: 'set-bonus',
          pieces: bonus.pieces,
        };
      }
    }
    const byText = items.find((w) =>
      w.info.effects.some((e) => grants(e.text, q.name)),
    );
    if (byText) return asMatch(byText, 'item-text');
    if (!opts?.strongOnly) {
      const byIcon = items.find((w) => q.icons.some((i) => w.icons.has(i)));
      if (byIcon) return asMatch(byIcon, 'icon');
    }

    let nearest: { w: WornItem; d: number } | null = null;
    let tie = false;
    for (const w of items) {
      for (const e of w.info.effects) {
        for (const id of ids) {
          const d = Math.abs(id - e.spellId);
          if (d > NEAR_SPELL_ID) continue;
          if (!nearest || d < nearest.d) {
            nearest = { w, d };
            tie = false;
          } else if (d === nearest.d && nearest.w !== w) {
            tie = true;
          }
        }
      }
    }
    if (nearest && !tie) return asMatch(nearest.w, 'spell-id-near');
    if (opts?.strongOnly) return null;

    const present = q.presentIn.length;
    if (present >= 2 && present <= profiles.length - 2) {
      const same = byWearers.get(wearerKey(q.presentIn)) ?? [];
      const w = same[0];
      const close =
        w !== undefined &&
        w.info.effects.some((e) =>
          q.ids.some(
            (id) => Math.abs(id - e.spellId) <= CO_OCCURRENCE_MAX_ID_GAP,
          ),
        );
      if (same.length === 1 && close) return asMatch(w, 'co-occurrence');
    }
    return null;
  };
}

/** Effect queries for every name in a list, from the profiles' rows. */
export function effectQuery(
  name: string,
  profiles: ParseProfile[],
  rows: (p: ParseProfile) => Array<{ id: number; name: string; icon?: string }>,
): EffectQuery {
  const ids = new Set<number>();
  const icons = new Set<string>();
  const presentIn: number[] = [];
  profiles.forEach((p, i) => {
    const hits = rows(p).filter((r) => r.name === name);
    if (hits.length === 0) return;
    presentIn.push(i);
    for (const h of hits) {
      ids.add(h.id);
      if (h.icon) icons.add(h.icon);
    }
  });
  return { name, ids: [...ids], icons: [...icons], presentIn };
}

/** "item: Gebbo's Bottomless Bag (spell id next to the item's)". */
export function itemMatchLabel(m: ItemMatch): string {
  const basis: Record<ItemMatchBasis, string> = {
    'spell-id': "the item's spell",
    name: 'named after it',
    'set-bonus': 'the set bonus grants it',
    'item-text': "the item's text grants it",
    icon: "the item's icon",
    'spell-id-near': "spell id next to the item's",
    'co-occurrence': 'only parses wearing it have it',
  };
  return m.kind === 'set'
    ? `set: ${m.name} ${m.pieces}pc (${basis[m.basis]})`
    : `item: ${m.name} (${basis[m.basis]})`;
}
