import { distinctUses, median, type ParseProfile } from './profile.js';

export type ConsumableSlot =
  | 'flask'
  | 'food'
  | 'augment-rune'
  | 'vantus-rune'
  | 'potion';

/**
 * Consumables are compared by slot, not by name: a player on Flask of
 * the Blood Knights has the flask slot covered even when the tops run
 * Flask of the Shattered Sun. Slots are matched on the buff/cast name,
 * using naming Blizzard has kept for years (checked against the cached
 * Midnight logs, 2026-12):
 *
 * - flask: "Flask of …" / "Phial of …". Items with "Flask" elsewhere in
 *   the name don't match: Freightrunner's Flask is an on-use trinket.
 * - food: "Well Fed", "Hearty Well Fed".
 * - augment rune: "… Augmentation" / "… Augment Rune" (Ethereal
 *   Augmentation). Repeating "Rune of …" procs (Rune of Critical Power)
 *   are weapon enchants, not augment runes.
 * - vantus rune: "Vantus Rune: <boss>".
 * - potion: any "… Potion …" (combat potions, in-fight or pre-pull), or
 *   an item icon with "potion" in it (see `POTION_ICON`).
 *
 * First match wins, so the order matters only for overlapping names.
 */
const SLOT_PATTERNS: ReadonlyArray<[ConsumableSlot, RegExp]> = [
  ['flask', /\b(flask|phial) of\b/i],
  ['food', /\bwell fed\b/i],
  ['augment-rune', /\baugment(ation| rune)\b/i],
  ['vantus-rune', /^vantus rune\b/i],
  ['potion', /\bpotion\b/i],
];

export const CONSUMABLE_SLOTS: readonly ConsumableSlot[] = SLOT_PATTERNS.map(
  ([slot]) => slot,
);

/**
 * Midnight combat potions often have no "Potion" in the name (Light's
 * Potential, Liquid Luster), but WCL gives the cast and the buff the
 * potion's item icon (`inv_12_profession_alchemy_lightpotion_yellow`,
 * `inv_121_professions_alchemy_potion_amani_blue`). Flask icons contain
 * "potion" too (`…_flask_sindoreipotion_white`), so flask/phial icons
 * are excluded; flasks are matched by name first anyway.
 */
const POTION_ICON = /potion/i;
const FLASK_ICON = /flask|phial/i;

export function consumableSlot(
  name: string,
  icon?: string,
): ConsumableSlot | null {
  for (const [slot, pattern] of SLOT_PATTERNS) {
    if (pattern.test(name)) return slot;
  }
  if (icon && POTION_ICON.test(icon) && !FLASK_ICON.test(icon)) {
    return 'potion';
  }
  return null;
}

/**
 * Names (casts, damage rows, buffs) that are consumables in any of the
 * parses. The icon test needs the icon, which only some rows carry, so
 * a name seen as a potion anywhere is a consumable everywhere.
 */
export function consumableNames(profiles: ParseProfile[]): Set<string> {
  const out = new Set<string>();
  for (const p of profiles) {
    for (const x of [...p.abilities, ...p.buffUptimes]) {
      if (consumableSlot(x.name, x.icon)) out.add(x.name);
    }
  }
  return out;
}

export interface ConsumableRow {
  slot: ConsumableSlot;
  /** Matching buffs/casts on the target (e.g. "Flask of the Blood Knights"). */
  targetNames: string[];
  /** Potions: uses. Other slots: best uptime % of a matching buff. */
  target: number;
  median: number;
  /** Tops with the slot covered. */
  topsWith: number;
  /** Below the median: ≥ 10pp uptime, or fewer potion uses. */
  flagged: boolean;
}

// Same threshold as the buff table (compare.ts BUFF_FLAG_PP).
const FLAG_PP = 10;

interface SlotUse {
  names: string[];
  value: number;
}

/**
 * One parse's use of a slot. Potions count distinct casts, and at least
 * one when the potion buff shows without a cast (pre-pull potion, cast
 * before the fight started).
 */
export function slotUse(p: ParseProfile, slot: ConsumableSlot): SlotUse {
  const buffs = p.buffUptimes.filter(
    (b) => consumableSlot(b.name, b.icon) === slot,
  );
  if (slot !== 'potion') {
    return {
      names: buffs.map((b) => b.name),
      value: Math.max(0, ...buffs.map((b) => b.uptimePct)),
    };
  }
  const casts = p.abilities.filter(
    (a) => a.casts > 0 && consumableSlot(a.name, a.icon) === slot,
  );
  const uses = distinctUses(
    casts.flatMap((a) => a.castTimesMs).sort((x, y) => x - y),
  ).length;
  const names = [...new Set([...casts, ...buffs].map((x) => x.name))];
  return { names, value: Math.max(uses, buffs.length > 0 ? 1 : 0) };
}

/** Slots the target or any top used, in a fixed order. */
export function compareConsumables(
  target: ParseProfile,
  tops: ParseProfile[],
): ConsumableRow[] {
  const rows: ConsumableRow[] = [];
  for (const slot of CONSUMABLE_SLOTS) {
    const t = slotUse(target, slot);
    const perTop = tops.map((p) => slotUse(p, slot).value);
    const topsWith = perTop.filter((v) => v > 0).length;
    if (t.value === 0 && topsWith === 0) continue;
    const med = median(perTop);
    rows.push({
      slot,
      targetNames: t.names,
      target: t.value,
      median: med,
      topsWith,
      flagged: slot === 'potion' ? t.value < med : med - t.value >= FLAG_PP,
    });
  }
  return rows;
}
