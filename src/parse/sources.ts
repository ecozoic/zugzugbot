import type { TalentIndex } from '../sync/wcl/talent-index.js';
import type { ParseProfile } from './profile.js';

/**
 * Where a buff on the player comes from, as far as the logs tell:
 * - `maintained`: the player presses a button for it (a cast of the same
 *   name or id: Immolation Aura, Metamorphosis, Voidform). The only kind
 *   whose uptime is scored as execution.
 * - `talent`: a talent of the player's class that no one in the set
 *   casts: a proc (Mind's Eyes, Entropic Rift, Voracious). Its uptime
 *   follows from casts and luck, not a button.
 * - `item`: an item, embellishment or enchant proc (see `isItemEffect`).
 * - `other`: anything else not cast: enchants with spell icons, racials,
 *   class passives the talent index doesn't list (Soul Fragments).
 *
 * WCL's Buffs table has no aura source, so this is inferred from casts,
 * the talent index and icons. Buffs cast on the player by others are
 * handled before this (`ignoredBuffs` in buffs.ts).
 */
export type BuffSource = 'maintained' | 'talent' | 'item' | 'other';

/**
 * Blizzard's icon naming for item art. Profession items (Omnium Folio,
 * whetstone Rituals), trinket art (Venomfang, Soulcoil Barrier), crafted
 * reagent art used by embellishments (Arcanoweave Insight
 * `inv_elemental_primal_mana`, Void Eruption `…_primal_shadow`) and
 * enchanting/inscription items. Class spells use `ability_`/`spell_`
 * icons, and the few class `inv_` icons seen in Midnight logs (Voidfall
 * `inv_12_dh_void_ability_voidfall`, Idol of N'Zoth `inv_eyeofnzothpet`,
 * Summon Gloomhound `inv_felhound3_…`) don't match. Checked against the
 * four cached Nek'zali sets (2026-12).
 */
const ITEM_ICON =
  /^inv_.*(profession|trinket|enchanting|inscription|jewelcrafting)|^inv_elemental_primal_/i;

/**
 * An item effect: its icon is the icon of an item the player wears (WCL
 * gives an item's proc the item's own icon: Acidbrood Scourge's
 * `8268560.jpg` is a ring, Devastating Power's a trinket), or follows
 * the item-art naming in `ITEM_ICON`.
 */
export function isItemEffect(icon: string | undefined, gearIcons?: string[]) {
  if (!icon) return false;
  return ITEM_ICON.test(icon) || (gearIcons?.includes(icon) ?? false);
}

/** Every talent name of a class (all specs and hero trees), from the talent index. */
export function classTalentNames(
  index: TalentIndex,
  classSlug: string,
): string[] {
  const wanted = normalize(classSlug);
  const out = new Set<string>();
  for (const entry of Object.values(index.file.by_id)) {
    if (normalize(entry.class) === wanted) out.add(entry.name);
  }
  return [...out].sort();
}

function normalize(name: string): string {
  return name.replace(/[^a-z]/gi, '').toLowerCase();
}

/** Names cast (casts > 0) by any of the parses. */
function castNames(profiles: ParseProfile[]): Set<string> {
  const out = new Set<string>();
  for (const p of profiles) {
    for (const a of p.abilities) if (a.casts > 0) out.add(a.name);
  }
  return out;
}

/**
 * Source of every buff seen on the target or any top. A buff is
 * `maintained` when at least half of the parses that have it cast a
 * spell of its name, or a spell whose id is the buff's id, themselves.
 * "Any parse casts it" was too loose: on Mountain Thane Fury the
 * Whirlwind buff comes from Thunder Clap/Thunder Blast (1 of 11 parses
 * cast Whirlwind), and Outlaw Slice and Dice was up ~97% on tops that
 * never cast it (1 of 8), so both read as buttons the player let drop.
 * Item evidence wins over the talent index only for names that aren't
 * class talents.
 */
export function classifyBuffs(
  profiles: ParseProfile[],
  classTalents: ReadonlySet<string>,
): Map<string, BuffSource> {
  const sources = new Map<string, BuffSource>();
  const item = new Set<string>();
  const have = new Map<string, number>();
  const haveAndCast = new Map<string, number>();
  for (const p of profiles) {
    const cast = p.abilities.filter((a) => a.casts > 0);
    const castIds = new Set(cast.map((a) => a.id));
    const castNamesHere = new Set(cast.map((a) => a.name));
    const casting = new Set<string>();
    for (const b of p.buffUptimes) {
      if (castNamesHere.has(b.name) || castIds.has(b.id)) casting.add(b.name);
      if (isItemEffect(b.icon, p.gearIcons)) item.add(b.name);
    }
    for (const name of new Set(p.buffUptimes.map((b) => b.name))) {
      have.set(name, (have.get(name) ?? 0) + 1);
      if (casting.has(name)) {
        haveAndCast.set(name, (haveAndCast.get(name) ?? 0) + 1);
      }
    }
  }
  for (const [name, n] of have) {
    if ((haveAndCast.get(name) ?? 0) * 2 >= n) sources.set(name, 'maintained');
  }
  for (const p of profiles) {
    for (const b of p.buffUptimes) {
      if (sources.has(b.name)) continue;
      sources.set(
        b.name,
        classTalents.has(b.name)
          ? 'talent'
          : item.has(b.name)
            ? 'item'
            : 'other',
      );
    }
  }
  return sources;
}

/**
 * Where a debuff on enemies comes from, as far as the logs tell:
 * - `maintained`: the player casts a spell of its name or id (Shadow
 *   Word: Pain, Vampiric Touch, Garrote, Rupture). Same majority rule as
 *   buffs (`classifyBuffs`). Scored.
 * - `applied`: never cast by name, but the player's own damage row of
 *   that name exists and it is neither a class talent nor an item effect:
 *   a class DoT applied by another button (Blood Plague from Blood Boil).
 *   Scored like `maintained`.
 * - `channel`: the debuff of a channel (Mind Flay, Void Torrent, Rapid
 *   Fire): the same-named buff sits on the caster for the same time, so
 *   its uptime is cast time, already in the casts table. Left out.
 * - `talent`, `item`, `other`: procs and passives, listed, not scored
 *   (Horrific Visions, Caustic Spatter, Rune of Lingering).
 */
export type DebuffSource =
  | 'maintained'
  | 'applied'
  | 'channel'
  | 'talent'
  | 'item'
  | 'other';

// A channel's debuff and its buff on the caster cover the same time.
const CHANNEL_MATCH_PP = 3;

export function classifyDebuffs(
  profiles: ParseProfile[],
  classTalents: ReadonlySet<string>,
): Map<string, DebuffSource> {
  const have = new Map<string, number>();
  const cast = new Map<string, number>();
  const damage = new Map<string, number>();
  const withBuff = new Map<string, number>();
  const channelLike = new Map<string, number>();
  const item = new Set<string>();
  for (const p of profiles) {
    const casts = p.abilities.filter((a) => a.casts > 0);
    const castIds = new Set(casts.map((a) => a.id));
    const castNamesHere = new Set(casts.map((a) => a.name));
    const damageNames = new Set(
      p.abilities.filter((a) => a.amount > 0).map((a) => a.name),
    );
    const bump = (m: Map<string, number>, k: string) =>
      m.set(k, (m.get(k) ?? 0) + 1);
    for (const d of p.debuffUptimes ?? []) {
      bump(have, d.name);
      if (castNamesHere.has(d.name) || castIds.has(d.id)) bump(cast, d.name);
      if (damageNames.has(d.name)) bump(damage, d.name);
      if (isItemEffect(d.icon, p.gearIcons)) item.add(d.name);
      const buff = p.buffUptimes.find((b) => b.name === d.name);
      if (buff) {
        bump(withBuff, d.name);
        if (Math.abs(buff.uptimePct - d.uptimePct) <= CHANNEL_MATCH_PP) {
          bump(channelLike, d.name);
        }
      }
    }
  }
  const out = new Map<string, DebuffSource>();
  for (const [name, n] of have) {
    const half = (m: Map<string, number>, of = n) =>
      (m.get(name) ?? 0) * 2 >= of;
    if (
      (withBuff.get(name) ?? 0) > 0 &&
      half(channelLike, withBuff.get(name))
    ) {
      out.set(name, 'channel');
    } else if (half(cast)) {
      out.set(name, 'maintained');
    } else if (classTalents.has(name)) {
      out.set(name, 'talent');
    } else if (item.has(name)) {
      out.set(name, 'item');
    } else if (half(damage)) {
      out.set(name, 'applied');
    } else {
      out.set(name, 'other');
    }
  }
  return out;
}

/**
 * Damage/healing rows from items, embellishments and enchants (Void
 * Eruption, Acidbrood Scourge, Omnium Folio, Venomfang): no parse casts
 * them, they aren't a class talent, and their icon is item art or an
 * equipped item's icon. Pet rows and class passives (Shadow Weaving,
 * Blood Plague) have spell icons and stay in execution.
 *
 * Item art alone isn't enough for a big row: Mistweaver's Ancient
 * Teachings (a class passive the talent index doesn't list) carries
 * `inv_jewelcrafting_jadeserpent` and was 43% of Ee's healing. No item
 * in the cached sets passes ~3% of a parse, so a row at or above
 * ITEM_ART_MAX_SHARE_PCT counts as an item only when its icon is an
 * equipped item's.
 */
export const ITEM_ART_MAX_SHARE_PCT = 10;

export function itemDamageNames(
  profiles: ParseProfile[],
  classTalents: ReadonlySet<string>,
): Set<string> {
  const cast = castNames(profiles);
  const out = new Set<string>();
  const big = new Set<string>();
  for (const p of profiles) {
    for (const a of p.abilities) {
      if (a.amount <= 0 || cast.has(a.name) || classTalents.has(a.name)) {
        continue;
      }
      const worn = !!a.icon && (p.gearIcons?.includes(a.icon) ?? false);
      if (!worn && a.sharePct >= ITEM_ART_MAX_SHARE_PCT) big.add(a.name);
      if (isItemEffect(a.icon, p.gearIcons)) out.add(a.name);
    }
  }
  for (const name of big) out.delete(name);
  return out;
}
