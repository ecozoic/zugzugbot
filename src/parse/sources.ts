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
 * `maintained` when any parse casts a spell of its name, or a spell
 * whose id is the buff's id. Item evidence wins over the talent index
 * only for names that aren't class talents.
 */
export function classifyBuffs(
  profiles: ParseProfile[],
  classTalents: ReadonlySet<string>,
): Map<string, BuffSource> {
  const cast = castNames(profiles);
  const sources = new Map<string, BuffSource>();
  const item = new Set<string>();
  for (const p of profiles) {
    const castIds = new Set(
      p.abilities.filter((a) => a.casts > 0).map((a) => a.id),
    );
    for (const b of p.buffUptimes) {
      if (cast.has(b.name) || castIds.has(b.id)) {
        sources.set(b.name, 'maintained');
      }
      if (isItemEffect(b.icon, p.gearIcons)) item.add(b.name);
    }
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
 * Damage/healing rows from items, embellishments and enchants (Void
 * Eruption, Acidbrood Scourge, Omnium Folio, Venomfang): no parse casts
 * them, they aren't a class talent, and their icon is item art or an
 * equipped item's icon. Pet rows and class passives (Shadow Weaving,
 * Blood Plague) have spell icons and stay in execution.
 */
export function itemDamageNames(
  profiles: ParseProfile[],
  classTalents: ReadonlySet<string>,
): Set<string> {
  const cast = castNames(profiles);
  const out = new Set<string>();
  for (const p of profiles) {
    for (const a of p.abilities) {
      if (a.amount <= 0 || cast.has(a.name) || classTalents.has(a.name)) {
        continue;
      }
      if (isItemEffect(a.icon, p.gearIcons)) out.add(a.name);
    }
  }
  return out;
}
