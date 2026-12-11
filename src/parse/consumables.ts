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

// A secondary buff starts with its consumable's buff (same event batch)
// and lasts as long.
const CO_START_MS = 1000;
const UPTIME_MATCH_PP = 1;

/**
 * Name → slot for every consumable seen in any of the parses (casts,
 * damage rows, buffs). The icon test needs the icon, which only some
 * rows carry, so a name seen as a potion anywhere is a consumable
 * everywhere.
 *
 * Secondary buffs join their consumable's slot: Liquid Luster also
 * applies Lustrous Gleam, which has a spell icon and its own id, so it
 * read as a buff the target "never had". A buff is a secondary when no
 * parse casts it, at least one parse applies it in combat, and in every
 * parse that has it a consumable buff of the same slot has the same
 * uptime (±1pp) and starts with each of its in-combat applications
 * (within 1s). In-combat only:
 * flask, food and rune buffs start at the pull together with every other
 * pre-pull aura. "Every parse" and "never cast" keep out an on-use
 * trinket that a top happens to press with the potion.
 */
export function consumableSlots(
  profiles: ParseProfile[],
): Map<string, ConsumableSlot> {
  const out = new Map<string, ConsumableSlot>();
  for (const p of profiles) {
    for (const x of [...p.abilities, ...p.buffUptimes]) {
      const slot = consumableSlot(x.name, x.icon);
      if (slot && !out.has(x.name)) out.set(x.name, slot);
    }
  }
  const cast = new Set(
    profiles.flatMap((p) =>
      p.abilities.filter((a) => a.casts > 0).map((a) => a.name),
    ),
  );
  const candidates = new Set(
    profiles.flatMap((p) =>
      p.buffUptimes
        .map((b) => b.name)
        .filter((n) => !out.has(n) && !cast.has(n)),
    ),
  );
  for (const name of candidates) {
    let slot: ConsumableSlot | null = null;
    let seenInCombat = false;
    let ok = true;
    for (const p of profiles) {
      const b = p.buffUptimes.find((x) => x.name === name);
      if (!b) continue;
      const starts = inCombat(b.bandStartsMs);
      if (starts.length > 0) seenInCombat = true;
      const parent = p.buffUptimes.find((c) => {
        if (!out.has(c.name)) return false;
        if (Math.abs(c.uptimePct - b.uptimePct) > UPTIME_MATCH_PP) return false;
        const parentStarts = inCombat(c.bandStartsMs);
        return starts.every((s) =>
          parentStarts.some((t) => Math.abs(s - t) <= CO_START_MS),
        );
      });
      const parentSlot = parent ? out.get(parent.name)! : null;
      if (!parentSlot || (slot !== null && slot !== parentSlot)) {
        ok = false;
        break;
      }
      slot = parentSlot;
    }
    if (ok && seenInCombat && slot) out.set(name, slot);
  }
  return out;
}

function inCombat(starts: number[] | undefined): number[] {
  return (starts ?? []).filter((s) => s > CO_START_MS);
}

/** Names (casts, damage rows, buffs) that are consumables in any of the parses. */
export function consumableNames(profiles: ParseProfile[]): Set<string> {
  return new Set(consumableSlots(profiles).keys());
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
 * before the fight started). `slots` defaults to this parse's own
 * consumables; pass the set-wide map so names seen elsewhere count too.
 */
export function slotUse(
  p: ParseProfile,
  slot: ConsumableSlot,
  slots: Map<string, ConsumableSlot> = consumableSlots([p]),
): SlotUse {
  const buffs = p.buffUptimes.filter((b) => slots.get(b.name) === slot);
  if (slot !== 'potion') {
    return {
      names: buffs.map((b) => b.name),
      value: Math.max(0, ...buffs.map((b) => b.uptimePct)),
    };
  }
  const casts = p.abilities.filter(
    (a) => a.casts > 0 && slots.get(a.name) === slot,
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
  const slots = consumableSlots([target, ...tops]);
  for (const slot of CONSUMABLE_SLOTS) {
    const t = slotUse(target, slot, slots);
    const perTop = tops.map((p) => slotUse(p, slot, slots).value);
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
