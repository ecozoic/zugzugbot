import type { TalentIndex } from '../sync/wcl/talent-index.js';
import type { ParseProfile } from './profile.js';

/**
 * Buffs other players put on you: heals over time, absorbs and raid
 * buffs. Their uptime says how much the healers/raid cared for you, not
 * how you played, so they are listed but never scored.
 *
 * WCL's Buffs table has no aura source, so the source can't be read per
 * parse without extra requests. This list covers the common ones,
 * including baseline spells the talent index doesn't know (Renew, Power
 * Word: Shield, raid buffs). `otherClassBuffs` covers the rest
 * data-driven.
 */
export const EXTERNAL_BUFFS: readonly string[] = [
  // Priest
  'Renew',
  'Echo of Light',
  'Power Word: Shield',
  'Atonement',
  'Prayer of Mending',
  'Guardian Spirit',
  'Pain Suppression',
  'Body and Soul',
  'Divine Hymn',
  'Power Word: Fortitude',
  // Druid
  'Rejuvenation',
  'Rejuvenation (Germination)',
  'Regrowth',
  'Lifebloom',
  'Wild Growth',
  'Cenarion Ward',
  'Ironbark',
  'Mark of the Wild',
  // Monk
  'Renewing Mist',
  'Enveloping Mist',
  'Soothing Mist',
  'Chi Cocoon',
  'Life Cocoon',
  // Shaman
  'Riptide',
  'Earth Shield',
  'Earthliving Weapon',
  'Healing Stream Totem',
  'Wind Rush',
  'Skyfury',
  // Paladin
  'Beacon of Light',
  'Beacon of Faith',
  'Beacon of Virtue',
  'Blessing of Sacrifice',
  'Devotion Aura',
  'Concentration Aura',
  'Retribution Aura',
  // Evoker
  'Echo',
  'Reversion',
  'Dream Breath',
  'Verdant Embrace',
  'Blessing of the Bronze',
  // Others
  'Arcane Intellect',
  'Battle Shout',
  'Windwalking',
  // Bloodlust family: one per raid, timed by the raid leader. Baseline
  // spells the talent index doesn't list, so they read as "other" procs
  // (Bloodlust 0% vs 7%, Time Warp 12% vs 20% on the Heroic Nek'zali sets).
  'Bloodlust',
  'Heroism',
  'Time Warp',
  'Fury of the Aspects',
  'Primal Rage',
];

export interface IgnoredBuffReason {
  reason: 'external-list' | 'other-class';
  /** For `other-class`: the class whose spell it is. */
  className?: string;
}

/**
 * Buff name → why it is not scored, for one target. A buff named after
 * another class's talent is someone else's (a Monk's Renewing Mist on a
 * Priest), unless the target's class has a talent of that name too or
 * the target cast it themselves.
 */
export function ignoredBuffs(
  index: TalentIndex,
  classSlug: string,
  target: ParseProfile,
): Record<string, IgnoredBuffReason> {
  const own = normalize(classSlug);
  const classesByName = new Map<string, Set<string>>();
  for (const entry of Object.values(index.file.by_id)) {
    const set = classesByName.get(entry.name) ?? new Set<string>();
    set.add(entry.class);
    classesByName.set(entry.name, set);
  }
  const cast = new Set(
    target.abilities.filter((a) => a.casts > 0).map((a) => a.name),
  );
  const out: Record<string, IgnoredBuffReason> = {};
  for (const name of EXTERNAL_BUFFS) out[name] = { reason: 'external-list' };
  for (const [name, classes] of classesByName) {
    if (out[name] || cast.has(name)) continue;
    const list = [...classes];
    if (list.some((c) => normalize(c) === own)) continue;
    out[name] = { reason: 'other-class', className: list.sort()[0]! };
  }
  return out;
}

function normalize(name: string): string {
  return name.replace(/[^a-z]/gi, '').toLowerCase();
}
