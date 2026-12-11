import type {
  AbilityTable,
  BuffAura,
  BuffsTable,
  CastEvent,
  CombatantInfoData,
  CombatantInfoGearItem,
  DeathsTable,
  TableAbilityEntry,
} from '../apis/warcraftlogs/index.js';
import { summarizeHeroTrees } from '../sync/wcl/aggregate.js';
import { extractLoadout, TRINKET_SLOTS } from '../sync/wcl/loadouts.js';
import type { WclMetric } from '../sync/wcl/specs.js';
import {
  lookupTalentByNode,
  type TalentIndex,
} from '../sync/wcl/talent-index.js';

/** Raw WCL responses for one player in one fight (what fetch.ts caches). */
export interface RawParseData {
  metric: WclMetric;
  /** DamageDone table for dps specs, Healing for hps specs. */
  amountTable: AbilityTable;
  casts: AbilityTable;
  buffs: BuffsTable;
  deaths: DeathsTable;
  castEvents: CastEvent[];
  /** null when WCL has no CombatantInfo for this player/fight. */
  combatantInfo: CombatantInfoData | null;
  /** Debuffs the player applied to enemies (`loadDebuffs`, cached separately); absent when not loaded. */
  debuffs?: RawDebuffData | null;
  /** Healers only: their DamageDone table (dps contribution, listed). */
  damageTable?: AbilityTable;
  /** Healers only: raid-wide numbers for the fight (`loadRaidContext`). */
  raid?: RaidContext | null;
}

/** Raid-wide totals for one fight (see `loadRaidContext`). */
export interface RaidContext {
  /** Effective healing by everyone in the raid. */
  healing: number;
  /** Damage taken by everyone in the raid. */
  damageTaken: number;
  healers: number;
  players: number;
}

/** Mana over the fight, from cast events with `includeResources` (type 0). */
export interface ManaSummary {
  /** At the last cast, % of max. */
  endPct: number;
  /** Lowest seen at any cast, % of max. */
  minPct: number;
  /** Mana spent on casts per minute, % of max. */
  spentPctPerMin: number;
}

/** Healer-only additions to a profile. */
export interface HealerProfile {
  /** Effective healing (the `amount` total). */
  effective: number;
  overheal: number;
  /** Damage done per second (dps contribution). */
  damagePerSec: number;
  /** Damage rows, total over the fight, biggest first. */
  damageAbilities: Array<{ name: string; amount: number }>;
  mana: ManaSummary | null;
  raid: RaidContext | null;
}

/** Debuff tables for one player (see `loadDebuffs` in fetch.ts). */
export interface RawDebuffData {
  /** The fight name, used to find the boss among the enemies. */
  bossName: string;
  /** Debuffs the player applied, merged over every enemy. */
  all: BuffAura[];
  /** The same, on the enemy named after the fight; empty when none is. */
  boss: BuffAura[];
}

export interface ProfileDebuff {
  id: number;
  name: string;
  /** Share of the fight with the debuff on at least one enemy. */
  uptimePct: number;
  /** Share of the fight on the boss; null when the boss wasn't identified. */
  bossUptimePct: number | null;
  icon?: string;
}

export interface ParseRef {
  player: string;
  reportCode: string;
  fightId: number;
  /** Report-clock ms, as in `report.fights[]`. */
  fightStartMs: number;
  fightEndMs: number;
}

export interface ProfileAbility {
  /** Cast id when the ability was cast, otherwise its damage/heal id. */
  id: number;
  name: string;
  casts: number;
  cpm: number;
  /** Total damage/healing over the fight (not per second). */
  amount: number;
  sharePct: number;
  /** Cast timestamps, ms from fight start. */
  castTimesMs: number[];
  /** WCL ability icon; for item abilities it is the item's own icon. */
  icon?: string;
  /** A pet's row named after the pet itself (see `isPetNamedRow`, `alignPetNames`). */
  petNamed?: true;
  /** Healing tables only: healing lost to overheal over the fight. */
  overheal?: number;
  /** Healers only: damage this ability dealt over the fight. */
  damage?: number;
}

export interface ParseProfile {
  player: string;
  reportCode: string;
  fightId: number;
  durationMs: number;
  /** Fight-wide dps or hps (matches WCL's ranking amount). */
  amount: number;
  activeTimePct: number;
  cpm: number;
  abilities: ProfileAbility[];
  /** Empty until `applyCooldowns` runs with the top-set cooldown list. */
  cooldowns: Array<DetectedCooldown & { useTimesMs: number[] }>;
  buffUptimes: ProfileBuff[];
  /** Debuffs the player applied to enemies; absent when they weren't loaded. */
  debuffUptimes?: ProfileDebuff[];
  deaths: Array<{ atMs: number; killingAbility?: string }>;
  itemLevel?: number;
  stats?: {
    crit: number;
    haste: number;
    mastery: number;
    vers: number;
    primary: number;
  };
  talents?: ProfileTalent[];
  /** Icons of the equipped trinkets, to tell trinket abilities apart (see compare.ts). */
  trinketIcons?: string[];
  /** Icons of every equipped item (no shirt/tabard): an item's proc carries its icon. */
  gearIcons?: string[];
  /** Equipped items (no shirt/tabard, no empty slots), for item and set data. */
  gear?: GearPiece[];
  /** Hero talent tree slug (e.g. `voidweaver`); null without CombatantInfo or a talent index. */
  heroTree: string | null;
  /** Set for hps (healer) parses only. */
  healer?: HealerProfile;
}

/** One equipped item, from CombatantInfo. */
export interface GearPiece {
  /** CombatantInfo slot index (0 head … 12/13 trinkets, 15/16 weapons). */
  slot: number;
  id: number;
  itemLevel?: number;
  icon?: string;
  /** WCL's set id; the Blizzard item's own set wins when known. */
  setId?: number;
  bonusIds?: number[];
  /** Enchant id: no Blizzard Game Data endpoint resolves it. */
  enchantId?: number;
  gemIds?: number[];
}

export interface ProfileBuff {
  id: number;
  name: string;
  uptimePct: number;
  /** WCL aura icon; a potion's buff carries the potion's item icon. */
  icon?: string;
  /** When each application started, ms from fight start (≤ 0 for pre-pull). */
  bandStartsMs?: number[];
}

export interface ProfileTalent {
  id: number;
  nodeId?: number;
  name?: string;
  rank: number;
  /** Set only for hero-tree talents. */
  heroTree?: string;
}

// Fixed, un-hasted GCD. Every cast "covers" this much time; with haste
// the real GCD is shorter, so back-to-back casts still overlap and read
// as fully active. Only true gaps (> 1.5s with nothing cast, cast bar
// or channel running) count as downtime.
const GCD_MS = 1500;
// A buff band that starts this close to a cast of the same spell id is
// that cast's channel (Mind Flay, Void Torrent, Fists of Fury...).
const CHANNEL_MATCH_MS = 250;
// Longer self-buffs sharing a cast's id (Desperate Prayer, shields)
// aren't channels; cap so they can't mask idle time.
const MAX_CHANNEL_MS = 8000;

export const COOLDOWN_MIN_INTERVAL_MS = 45_000;

/**
 * Auto attacks that WCL logs as casts. They swing on their own timer
 * whenever the player is in range, so they say nothing about GCD use and
 * are left out of active time and total CPM (their own ability row
 * stays). Crusading Strikes (Retribution talent, 408385) replaces melee
 * swings and logged ~46 "casts" a minute on the Heroic Nek'zali tops,
 * which covered every gap with a fake GCD. Hunter Auto Shot is not in
 * the Casts table, so it needs no entry. Add ids here only when seen in
 * a real log.
 */
export const AUTO_ATTACK_CAST_IDS: ReadonlySet<number> = new Set([408_385]);

export function buildProfile(
  ref: ParseRef,
  raw: RawParseData,
  talentIndex?: TalentIndex,
): ParseProfile {
  const durationMs = ref.fightEndMs - ref.fightStartMs;
  if (durationMs <= 0) {
    throw new Error(
      `Fight ${ref.reportCode}#${ref.fightId} has non-positive duration`,
    );
  }
  const minutes = durationMs / 60_000;

  const castEvents = raw.castEvents.filter((e) => !e.fake);
  const abilities = buildAbilities(
    raw,
    castEvents,
    ref.fightStartMs,
    minutes,
    talentIndex,
  );
  const totalCasts = castEntries(raw.casts, castEvents)
    .filter((e) => !AUTO_ATTACK_CAST_IDS.has(e.guid))
    .reduce((s, e) => s + e.total, 0);
  const totalAmount = raw.amountTable.data.entries.reduce(
    (s, e) => s + e.total,
    0,
  );

  const profile: ParseProfile = {
    player: ref.player,
    reportCode: ref.reportCode,
    fightId: ref.fightId,
    durationMs,
    amount: totalAmount / (durationMs / 1000),
    activeTimePct: activeTimePct(
      castEvents.filter((e) => !AUTO_ATTACK_CAST_IDS.has(e.abilityGameID)),
      raw.buffs,
      ref,
    ),
    cpm: totalCasts / minutes,
    abilities,
    cooldowns: [],
    buffUptimes: raw.buffs.data.auras
      .map((a) => ({
        id: a.guid,
        name: a.name,
        uptimePct: Math.min(100, (a.totalUptime / durationMs) * 100),
        ...(a.abilityIcon ? { icon: a.abilityIcon } : {}),
        ...(a.bands && a.bands.length > 0
          ? {
              bandStartsMs: a.bands.map((b) => b.startTime - ref.fightStartMs),
            }
          : {}),
      }))
      .sort((a, b) => b.uptimePct - a.uptimePct),
    deaths: raw.deaths.data.entries.map((d) => {
      const death: { atMs: number; killingAbility?: string } = {
        atMs: d.timestamp - ref.fightStartMs,
      };
      if (d.killingBlow?.name) death.killingAbility = d.killingBlow.name;
      return death;
    }),
    heroTree: detectHeroTree(raw.combatantInfo, talentIndex),
  };
  if (raw.debuffs) {
    profile.debuffUptimes = debuffUptimes(raw.debuffs, durationMs);
  }
  if (raw.metric === 'hps') {
    const damageAbilities = (raw.damageTable?.data.entries ?? [])
      .map((e) => ({ name: e.name, amount: e.total }))
      .filter((e) => e.amount > 0)
      .sort((a, b) => b.amount - a.amount);
    profile.healer = {
      effective: totalAmount,
      overheal: raw.amountTable.data.entries.reduce(
        (s, e) => s + (e.overheal ?? 0),
        0,
      ),
      damagePerSec:
        damageAbilities.reduce((s, e) => s + e.amount, 0) / (durationMs / 1000),
      damageAbilities,
      mana: manaSummary(castEvents, minutes),
      raid: raw.raid ?? null,
    };
  }

  if (raw.combatantInfo) {
    const loadout = extractLoadout(raw.combatantInfo);
    // Raw gear, not loadout.gear: the latter drops empty slots, which
    // would shift the slot indices averageItemLevel relies on.
    const ilvl = averageItemLevel(raw.combatantInfo.gear ?? []);
    if (ilvl !== undefined) profile.itemLevel = ilvl;
    const gear = raw.combatantInfo.gear ?? [];
    profile.trinketIcons = TRINKET_SLOTS.flatMap((slot) => {
      const item = gear[slot];
      return item && item.id > 0 && item.icon ? [item.icon] : [];
    });
    profile.gearIcons = gear.flatMap((item, slot) =>
      slot !== SHIRT_SLOT &&
      slot !== TABARD_SLOT &&
      item &&
      item.id > 0 &&
      item.icon
        ? [item.icon]
        : [],
    );
    profile.gear = gearPieces(gear);
    profile.stats = {
      crit: loadout.stats.crit,
      haste: loadout.stats.haste,
      mastery: loadout.stats.mastery,
      vers: loadout.stats.versatility,
      primary: Math.max(
        loadout.stats.strength,
        loadout.stats.agility,
        loadout.stats.intellect,
      ),
    };
    if (loadout.talents.length > 0) {
      profile.talents = loadout.talents.map((t) => {
        const talent: ProfileTalent = { id: t.id, rank: t.rank };
        if (t.nodeID !== undefined) {
          talent.nodeId = t.nodeID;
          const meta = talentIndex
            ? lookupTalentByNode(talentIndex, t.nodeID)
            : undefined;
          if (meta?.name) talent.name = meta.name;
          if (meta?.tree === 'hero_talent' && meta.hero_tree) {
            talent.heroTree = meta.hero_tree;
          }
        }
        return talent;
      });
    }
  }

  return profile;
}

/** CombatantInfo gear → `GearPiece`s: empty slots, shirt and tabard dropped. */
export function gearPieces(gear: CombatantInfoGearItem[]): GearPiece[] {
  return gear.flatMap((item, slot) => {
    if (!item || item.id <= 0 || slot === SHIRT_SLOT || slot === TABARD_SLOT) {
      return [];
    }
    const piece: GearPiece = { slot, id: item.id };
    if (item.itemLevel !== undefined) piece.itemLevel = item.itemLevel;
    if (item.icon) piece.icon = item.icon;
    if (item.setID) piece.setId = item.setID;
    if (item.bonusIDs?.length) piece.bonusIds = item.bonusIDs;
    if (item.permanentEnchant) piece.enchantId = item.permanentEnchant;
    const gems = (item.gems ?? []).map((g) => g.id).filter((id) => id > 0);
    if (gems.length > 0) piece.gemIds = gems;
    return [piece];
  });
}

const MANA_RESOURCE_TYPE = 0;

/**
 * Mana from the casts' resource snapshots (`includeResources`). Null
 * when no cast carries mana (resources not fetched, or not a mana user).
 * `amount` is the pool when the cast went off; `cost` is on spells that
 * spend mana. Spending is a share of max mana per minute, so specs and
 * gear with different pools compare.
 */
export function manaSummary(
  castEvents: CastEvent[],
  minutes: number,
): ManaSummary | null {
  const snaps = castEvents
    .filter((e) => e.type === 'cast')
    .flatMap((e) =>
      (e.classResources ?? []).filter(
        (r) => r.type === MANA_RESOURCE_TYPE && r.max > 0,
      ),
    );
  if (snaps.length === 0 || minutes <= 0) return null;
  const pct = (r: { amount: number; max: number }) => (r.amount / r.max) * 100;
  const last = snaps[snaps.length - 1]!;
  const spent = snaps.reduce((s, r) => s + ((r.cost ?? 0) / r.max) * 100, 0);
  return {
    endPct: pct(last),
    minPct: Math.min(...snaps.map(pct)),
    spentPctPerMin: spent / minutes,
  };
}

/**
 * One row per debuff name. A name with several aura ids (Mind Flay
 * 15407 and 193473; Execution Sentence twice) keeps the highest uptime:
 * they are the same debuff from different spell variants, and summing
 * could pass 100%. Boss uptime is null when no debuff of the player's
 * was on an enemy named after the fight (boss not identified), else 0
 * for a debuff that never touched the boss.
 */
export function debuffUptimes(
  raw: RawDebuffData,
  durationMs: number,
): ProfileDebuff[] {
  const pct = (ms: number) => Math.min(100, (ms / durationMs) * 100);
  const bossKnown = raw.boss.length > 0;
  const bossBy = new Map<string, number>();
  for (const a of raw.boss) {
    bossBy.set(a.name, Math.max(bossBy.get(a.name) ?? 0, a.totalUptime));
  }
  const byName = new Map<string, ProfileDebuff>();
  for (const a of raw.all) {
    const prev = byName.get(a.name);
    if (prev && prev.uptimePct >= pct(a.totalUptime)) continue;
    byName.set(a.name, {
      id: a.guid,
      name: a.name,
      uptimePct: pct(a.totalUptime),
      bossUptimePct: bossKnown ? pct(bossBy.get(a.name) ?? 0) : null,
      ...(a.abilityIcon ? { icon: a.abilityIcon } : {}),
    });
  }
  return [...byName.values()].sort((a, b) => b.uptimePct - a.uptimePct);
}

/** The hero tree the player took the most talents from, via `summarizeHeroTrees`. */
export function detectHeroTree(
  combatantInfo: CombatantInfoData | null,
  talentIndex: TalentIndex | undefined,
): string | null {
  if (!combatantInfo || !talentIndex) return null;
  return summarizeHeroTrees([extractLoadout(combatantInfo)], talentIndex)
    .dominant;
}

/**
 * A damage/healing row named after the pet that did it: its only source
 * is a pet of the same name. WCL names a player's own pet's row after
 * the pet's personal name, with the summon spell id as guid: a Felguard
 * "Neelkrill" (30146), a Beast Mastery pet "Nimb" (883, Call Pet 1), an
 * Unholy ghoul "지하돌격자" (52150). Those never line up across parses.
 * Temporary pets are mostly named after their spell ("Summon Demonic
 * Tyrant", source "Demonic Tyrant"); the few with this shape carry a
 * creature name every parse shares ("Lesser Ghoul", "Wild Imp (Hand of
 * Gul'dan)"), which `alignPetNames` tells apart. (In WCL's pet actors,
 * personal pets have per-pet gameIDs in the tens of millions, creature
 * pets real NPC ids; that needs an extra request per report, the row
 * shape doesn't.)
 */
export function isPetNamedRow(entry: TableAbilityEntry): boolean {
  const sources = entry.sources ?? [];
  return (
    sources.length === 1 &&
    sources[0]!.type === 'Pet' &&
    sources[0]!.name === entry.name
  );
}

/**
 * Baseline warlock demons: summoned by class spells, not talents, so the
 * talent index can't name them and their rows would read "Permanent pet
 * (spell 688)". Imp 688 and Felhunter 691 were seen as pet-named rows on
 * Heroic Nek'zali Demonology tops (nHVBPyG4f1Q8Tk36#19, TDgdYAbH9R6nKk2t#5);
 * Sayaad 366222 appears there too, though WCL already names that row
 * after the summon. Voidwalker 697 is the long-standing Summon Voidwalker
 * id, not seen in these logs.
 */
export const BASELINE_SUMMON_NAMES: ReadonlyMap<number, string> = new Map([
  [688, 'Summon Imp'],
  [691, 'Summon Felhunter'],
  [697, 'Summon Voidwalker'],
  [366_222, 'Summon Sayaad'],
]);

/** Summon spell id → name: baseline demons, then talents (Summon Felguard) from the index. */
function summonNames(index: TalentIndex | undefined): Map<number, string> {
  const out = new Map(BASELINE_SUMMON_NAMES);
  for (const e of Object.values(index?.file.by_id ?? {})) {
    if (e.spell_id !== undefined) out.set(e.spell_id, e.name);
  }
  return out;
}

/**
 * Merge the Casts and DamageDone/Healing tables by ability *name*: the
 * same spell often has different ids in the two tables (cast id vs
 * damage-effect id), so joining on id would split one ability in two.
 * A pet-named row (see `isPetNamedRow`) takes the summon's name when the
 * talent index knows its guid; otherwise it is marked `petNamed` for
 * `alignPetNames`.
 */
function buildAbilities(
  raw: RawParseData,
  castEvents: CastEvent[],
  fightStartMs: number,
  minutes: number,
  talentIndex: TalentIndex | undefined,
): ProfileAbility[] {
  interface Acc {
    id: number;
    name: string;
    casts: number;
    amount: number;
    castIds: Set<number>;
    icon?: string;
    petNamed?: boolean;
    overheal: number;
    damage: number;
  }
  const byName = new Map<string, Acc>();
  const get = (name: string, id: number, icon?: string): Acc => {
    let acc = byName.get(name);
    if (!acc) {
      acc = {
        id,
        name,
        casts: 0,
        amount: 0,
        castIds: new Set(),
        overheal: 0,
        damage: 0,
      };
      byName.set(name, acc);
    }
    if (!acc.icon && icon) acc.icon = icon;
    return acc;
  };
  const summons = raw.amountTable.data.entries.some(isPetNamedRow)
    ? summonNames(talentIndex)
    : new Map<number, string>();

  const casts = castEntries(raw.casts, castEvents);
  for (const e of casts) {
    const acc = get(e.name, e.guid, e.abilityIcon);
    if (acc.castIds.size === 0) acc.id = e.guid;
    acc.castIds.add(e.guid);
    acc.casts += e.total;
  }
  const castNames = new Set(casts.map((e) => e.name));
  for (const e of raw.amountTable.data.entries) {
    let rest = e.total;
    let restOverheal = e.overheal ?? 0;
    for (const sub of splitSubentries(e, castNames)) {
      const subAcc = get(sub.name, sub.guid, sub.abilityIcon);
      subAcc.amount += sub.total;
      subAcc.overheal += sub.overheal ?? 0;
      rest -= sub.total;
      restOverheal -= sub.overheal ?? 0;
    }
    const petNamed = isPetNamedRow(e);
    const summon = petNamed ? summons.get(e.guid) : undefined;
    const acc = get(summon ?? e.name, e.guid, e.abilityIcon);
    acc.amount += rest;
    acc.overheal += Math.max(0, restOverheal);
    if (petNamed && !summon) acc.petNamed = true;
  }
  if (raw.damageTable) {
    for (const e of raw.damageTable.data.entries) {
      const acc = byName.get(e.name);
      if (acc) acc.damage += e.total;
    }
  }

  const castTimesById = new Map<number, number[]>();
  for (const e of castEvents) {
    if (e.type !== 'cast') continue;
    const times = castTimesById.get(e.abilityGameID) ?? [];
    times.push(e.timestamp - fightStartMs);
    castTimesById.set(e.abilityGameID, times);
  }

  const totalAmount = [...byName.values()].reduce((s, a) => s + a.amount, 0);
  return [...byName.values()]
    .map((a) => ({
      id: a.id,
      name: a.name,
      casts: a.casts,
      cpm: a.casts / minutes,
      amount: a.amount,
      sharePct: totalAmount > 0 ? (a.amount / totalAmount) * 100 : 0,
      castTimesMs: [...a.castIds]
        .flatMap((id) => castTimesById.get(id) ?? [])
        .sort((x, y) => x - y),
      ...(a.icon ? { icon: a.icon } : {}),
      ...(a.petNamed && a.casts === 0 ? { petNamed: true as const } : {}),
      ...(raw.metric === 'hps' ? { overheal: a.overheal } : {}),
      ...(a.damage > 0 ? { damage: a.damage } : {}),
    }))
    .sort((a, b) => b.amount - a.amount || b.casts - a.casts);
}

/**
 * Personal pet names → one stable name across the comparison set. A
 * pet-named row whose name appears in no other parse of the set is the
 * player's own pet (random or chosen name), so it is renamed `Permanent
 * pet (spell <summon id>)`; the summon id is the same for everyone who
 * summons that pet the same way (883 = Call Pet 1). Names shared between
 * parses are creature names ("Lesser Ghoul") and stay. Needs at least two
 * parses; a renamed row merges into one of that name already present.
 */
export function alignPetNames(profiles: ParseProfile[]): ParseProfile[] {
  if (profiles.length < 2) return profiles;
  const seenIn = new Map<string, number>();
  for (const p of profiles) {
    for (const name of new Set(
      p.abilities.filter((a) => a.petNamed).map((a) => a.name),
    )) {
      seenIn.set(name, (seenIn.get(name) ?? 0) + 1);
    }
  }
  return profiles.map((p) => {
    if (!p.abilities.some((a) => a.petNamed && seenIn.get(a.name) === 1)) {
      return p;
    }
    const merged = new Map<string, ProfileAbility>();
    for (const a of p.abilities) {
      const personal = a.petNamed && seenIn.get(a.name) === 1;
      const name = personal ? permanentPetName(a.id) : a.name;
      const prev = merged.get(name);
      if (!prev) {
        const renamed: ProfileAbility = { ...a, name };
        if (personal) delete renamed.petNamed;
        merged.set(name, renamed);
        continue;
      }
      const casts = prev.casts + a.casts;
      merged.set(name, {
        ...prev,
        casts,
        cpm: prev.cpm + a.cpm,
        amount: prev.amount + a.amount,
        sharePct: prev.sharePct + a.sharePct,
        castTimesMs: [...prev.castTimesMs, ...a.castTimesMs].sort(
          (x, y) => x - y,
        ),
      });
    }
    return {
      ...p,
      abilities: [...merged.values()].sort(
        (a, b) => b.amount - a.amount || b.casts - a.casts,
      ),
    };
  });
}

export function permanentPetName(summonId: number): string {
  return `Permanent pet (spell ${summonId})`;
}

/**
 * Casts table rows, with spells WCL folds into another spell's row
 * pulled out as their own. A composite Casts row's `total` counts only
 * the row's own spell: Thunder Clap (6343) holds Thunder Blast (435222,
 * the Mountain Thane replacement) as a subentry, "total 1" for 18
 * Thunder Blasts and 1 Thunder Clap; Mind Blast holds Void Blast and
 * Shadow Bolt holds Infernal Bolt the same way. Without this those casts
 * vanished from CPM and per-cast damage.
 *
 * A subentry is its own spell when its name differs from the row's and
 * doesn't extend it (Odyn's Fury lists "Odyn's Fury Off-Hand", two per
 * cast, and same-named hit ids: parts of one button press), and its cast
 * events don't ride on other casts. Fatebound's Hand of Fate row (own
 * total 0) holds "Fatebound Coin (Tails)", a coin flip logged as a cast
 * in the same millisecond as the finisher that flipped it: a proc, not a
 * button. Without `castEvents` that last test is skipped.
 */
export function castEntries(
  table: AbilityTable,
  castEvents?: CastEvent[],
): TableAbilityEntry[] {
  const topIds = new Set(table.data.entries.map((e) => e.guid));
  const out: TableAbilityEntry[] = [];
  for (const e of table.data.entries) {
    out.push(e);
    for (const sub of e.subentries ?? []) {
      if (sub.name === e.name || sub.name.startsWith(`${e.name} `)) continue;
      if (topIds.has(sub.guid)) continue;
      if (castEvents && ridesOnOtherCasts(sub.guid, castEvents)) continue;
      out.push(sub);
    }
  }
  return out;
}

// A proc logged as a cast lands within a few ms of the cast behind it;
// two real button presses are a GCD apart (off-GCD buttons pressed
// together are rare and never a majority of a spell's casts).
const SAME_MOMENT_MS = 20;

/** True when most of `id`'s casts share their moment with another spell's cast. */
function ridesOnOtherCasts(id: number, castEvents: CastEvent[]): boolean {
  const own: number[] = [];
  const other: number[] = [];
  for (const e of castEvents) {
    if (e.type !== 'cast') continue;
    (e.abilityGameID === id ? own : other).push(e.timestamp);
  }
  if (own.length === 0) return false;
  other.sort((a, b) => a - b);
  const riding = own.filter((t) => {
    let lo = 0;
    let hi = other.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (other[mid]! < t - SAME_MOMENT_MS) lo = mid + 1;
      else hi = mid;
    }
    return lo < other.length && other[lo]! <= t + SAME_MOMENT_MS;
  }).length;
  return riding > own.length / 2;
}

/**
 * Subentries of a damage/healing row that are spells of their own.
 * WCL folds related spells into one row: Hand of Gul'dan holds
 * Ruination, which Diabolists cast as its own button, so the Ruination
 * cast would read as non-damaging and Hand of Gul'dan's damage per cast
 * would be inflated. A subentry is split out when the row is a spell
 * family (one subentry carries the row's own name) and the player cast
 * a spell of the subentry's name. Pet rows (a Felguard's Felstorm,
 * Dancing Rune Weapon copying Death Strike) never list their own name,
 * so pet damage stays on the pet. Subentries never cast stay merged.
 * `castNames` must come from `castEntries`, so a spell folded into
 * another's Casts row (Infernal Bolt under Shadow Bolt) counts as cast.
 */
export function splitSubentries(
  entry: TableAbilityEntry,
  castNames: Set<string>,
): TableAbilityEntry[] {
  const subs = entry.subentries ?? [];
  if (!subs.some((s) => s.name === entry.name)) return [];
  return subs.filter((s) => s.name !== entry.name && castNames.has(s.name));
}

/**
 * Share of the fight covered by a GCD after a cast, a cast bar
 * (begincast → cast), or a channel. Everything else is downtime.
 */
export function activeTimePct(
  castEvents: CastEvent[],
  buffs: BuffsTable,
  ref: ParseRef,
): number {
  const intervals: Array<[number, number]> = [];
  const pendingBegin = new Map<number, number>();
  const castTimesById = new Map<number, number[]>();

  for (const e of castEvents) {
    if (e.type === 'begincast') {
      pendingBegin.set(e.abilityGameID, e.timestamp);
      intervals.push([e.timestamp, e.timestamp + GCD_MS]);
    } else if (e.type === 'cast') {
      const begin = pendingBegin.get(e.abilityGameID);
      if (begin !== undefined) {
        intervals.push([begin, e.timestamp]);
        pendingBegin.delete(e.abilityGameID);
      }
      intervals.push([e.timestamp, e.timestamp + GCD_MS]);
      const times = castTimesById.get(e.abilityGameID) ?? [];
      times.push(e.timestamp);
      castTimesById.set(e.abilityGameID, times);
    }
  }

  for (const aura of buffs.data.auras) {
    const casts = castTimesById.get(aura.guid);
    if (!casts) continue;
    for (const band of aura.bands ?? []) {
      const length = band.endTime - band.startTime;
      if (length <= 0 || length > MAX_CHANNEL_MS) continue;
      const fromCast = casts.some(
        (t) => band.startTime >= t && band.startTime - t <= CHANNEL_MATCH_MS,
      );
      if (fromCast) intervals.push([band.startTime, band.endTime]);
    }
  }

  const covered = unionLength(intervals, ref.fightStartMs, ref.fightEndMs);
  return (covered / (ref.fightEndMs - ref.fightStartMs)) * 100;
}

function unionLength(
  intervals: Array<[number, number]>,
  lo: number,
  hi: number,
): number {
  const clipped = intervals
    .map(([s, e]): [number, number] => [Math.max(s, lo), Math.min(e, hi)])
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curStart: number | null = null;
  let curEnd = 0;
  for (const [s, e] of clipped) {
    if (curStart === null || s > curEnd) {
      if (curStart !== null) total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    } else if (e > curEnd) {
      curEnd = e;
    }
  }
  if (curStart !== null) total += curEnd - curStart;
  return total;
}

const SHIRT_SLOT = 3;
const MAIN_HAND_SLOT = 15;
const OFF_HAND_SLOT = 16;
const TABARD_SLOT = 17;
const EQUIPPED_ILVL_SLOTS = 16;

/**
 * Equipped item level the way the game computes it: 16 slots (no
 * shirt/tabard), and a two-hander with an empty off-hand counts twice.
 */
export function averageItemLevel(
  gear: CombatantInfoGearItem[],
): number | undefined {
  let sum = 0;
  let counted = 0;
  gear.forEach((item, slot) => {
    if (slot === SHIRT_SLOT || slot === TABARD_SLOT) return;
    if (!item || item.id <= 0 || !item.itemLevel) return;
    sum += item.itemLevel;
    counted++;
  });
  if (counted === 0) return undefined;
  const mainHand = gear[MAIN_HAND_SLOT];
  const offHand = gear[OFF_HAND_SLOT];
  if (mainHand?.itemLevel && (!offHand || offHand.id <= 0)) {
    sum += mainHand.itemLevel;
  }
  return Math.round((sum / EQUIPPED_ILVL_SLOTS) * 10) / 10;
}

// Share of the casting tops whose shortest gap must clear the threshold.
// Tolerates a rare reset or proc in a big set (2 of 10) but not in a
// small one, where a median of two or three values swings on one parse.
export const COOLDOWN_AGREEMENT = 0.75;

export interface DetectedCooldown {
  id: number;
  name: string;
  /** Set only for a charge cooldown (2 charges); absent means 1. */
  charges?: number;
  /** Recharge time; set only with `charges` (single-charge cooldowns are estimated in compare.ts). */
  cooldownMs?: number;
}

/**
 * Data-driven cooldown list. A cooldown can never be pressed again
 * sooner than its cooldown, so per parse we take the SHORTEST gap
 * between distinct uses (the fight length when used once). An ability
 * is a cooldown when at least 3/4 of the tops that cast it have a
 * shortest gap ≥ 45s.
 *
 * The shortest gap (not the median) is what keeps refreshed DoTs and
 * other maintenance casts out: Vampiric Touch is hard-cast rarely
 * (other spells spread it), so its median spacing can exceed 45s, but
 * a top re-applying it on a new target a few seconds later gives a
 * shortest gap far below any cooldown.
 *
 * Abilities that fail that test get a second look as charge cooldowns
 * (see `chargeCooldown`): Fiery Brand has two charges, so its shortest
 * gap is ~20s even though it recharges in ~48s.
 *
 * Only abilities a majority of the tops cast count, so a minority's
 * utility button (e.g. shields on a few players) doesn't make the list.
 */
export function detectCooldowns(tops: ParseProfile[]): DetectedCooldown[] {
  if (tops.length === 0) return [];
  const byName = new Map<string, { id: number; uses: TopUses[] }>();
  for (const p of tops) {
    for (const a of p.abilities) {
      if (a.castTimesMs.length === 0) continue;
      const entry = byName.get(a.name) ?? { id: a.id, uses: [] };
      entry.uses.push({
        uses: distinctUses(a.castTimesMs),
        durationMs: p.durationMs,
      });
      byName.set(a.name, entry);
    }
  }
  const out: DetectedCooldown[] = [];
  for (const [name, { id, uses }] of byName) {
    if (uses.length <= tops.length / 2) continue;
    const clear = uses.filter(
      (u) =>
        shortestSpacingMs(u.uses, u.durationMs) >= COOLDOWN_MIN_INTERVAL_MS,
    ).length;
    if (clear >= uses.length * COOLDOWN_AGREEMENT) {
      out.push({ id, name });
      continue;
    }
    const charged = chargeCooldown(uses);
    if (charged) out.push({ id, name, ...charged });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

interface TopUses {
  /** Distinct uses, ms from fight start. */
  uses: number[];
  durationMs: number;
}

// Share of the possible uses the median casting top must reach for a
// cooldown model to explain the tops' usage (see chargeCooldown).
export const CHARGE_MODEL_UTILIZATION = 0.8;
export const MAX_CHARGES = 2;

/**
 * Most uses possible in a fight with `charges` charges and a `cooldownMs`
 * recharge: every charge at the pull, then one per recharge. With one
 * charge this is the familiar floor(duration / cooldown) + 1.
 */
export function possibleUses(
  durationMs: number,
  cooldownMs: number,
  charges = 1,
): number {
  return charges + Math.floor(durationMs / cooldownMs);
}

/**
 * Longest recharge a parse's uses allow with `charges` charges. A window
 * holding k uses needs (k − charges) recharges inside it (every charge
 * may be full at its start), so recharge ≤ span / (k − charges) for every
 * window of more than `charges` uses; this is the minimum of that bound.
 * With one charge it is the ordinary shortest gap. Null with too few uses.
 */
export function rechargeBoundMs(
  uses: number[],
  charges: number,
): number | null {
  if (uses.length <= charges) return null;
  let min = Infinity;
  for (let i = 0; i < uses.length; i++) {
    for (let j = i + charges; j < uses.length; j++) {
      const recharges = j - i + 1 - charges;
      min = Math.min(min, (uses[j]! - uses[i]!) / recharges);
    }
  }
  return min;
}

/**
 * A cooldown with charges, from the tops' cast times alone. The
 * Blizzard ability sync has no charge counts (and no cooldown at all for
 * Fiery Brand, Sigil of Spite or Mind Blast), so this is data-driven.
 *
 * Two models are fitted to the casting tops, and the one that explains
 * how often they press the button wins:
 * 1. One charge, cooldown = median of the tops' shortest gaps. If the
 *    median top reaches ≥ 80% of the uses that allows, the button is a
 *    short single-charge cooldown (Fel Devastation, ~41s, 5–7 uses in
 *    3.5–4.5 min) and not a charge cooldown.
 * 2. Two charges, recharge = the lowest `rechargeBoundMs` over the tops
 *    (the longest recharge every top's uses allow). It counts when that
 *    is ≥ 45s, at least 3/4 of the casting tops used it three times, and
 *    the median top reaches ≥ 80% of 2 + floor(duration / recharge) uses. Real Fiery Brand set: shortest gaps 18–36s, which
 *    under one charge leaves every top at 60–75% of its uses; with two
 *    charges and a 48s recharge (Down in Flames: 60s − 12s, +1 charge)
 *    8 of 10 tops are at 100%.
 *
 * Capped at two charges: a frequently pressed self-buff (Vengeance
 * Metamorphosis, 9–12 casts per kill) eventually fits a three-charge
 * model with a long recharge, which would be wrong.
 */
export function chargeCooldown(
  tops: TopUses[],
): { charges: number; cooldownMs: number } | null {
  const utilization = (charges: number, cooldownMs: number) =>
    median(
      tops.map((t) =>
        Math.min(
          1,
          t.uses.length / possibleUses(t.durationMs, cooldownMs, charges),
        ),
      ),
    );
  const gaps1 = tops
    .map((t) => rechargeBoundMs(t.uses, 1))
    .filter((v): v is number => v !== null);
  if (gaps1.length === 0) return null;
  const single = median(gaps1);
  if (single <= 0 || utilization(1, single) >= CHARGE_MODEL_UTILIZATION) {
    return null;
  }
  for (let charges = 2; charges <= MAX_CHARGES; charges++) {
    const bounds = tops
      .map((t) => rechargeBoundMs(t.uses, charges))
      .filter((v): v is number => v !== null);
    if (bounds.length < tops.length * COOLDOWN_AGREEMENT) return null;
    const cooldownMs = Math.min(...bounds);
    if (cooldownMs < COOLDOWN_MIN_INTERVAL_MS) continue;
    if (utilization(charges, cooldownMs) >= CHARGE_MODEL_UTILIZATION) {
      return { charges, cooldownMs };
    }
  }
  return null;
}

/** Shortest gap between distinct uses, or the fight length for a single use. */
export function shortestSpacingMs(
  sortedTimesMs: number[],
  durationMs: number,
): number {
  const uses = distinctUses(sortedTimesMs);
  return uses.length <= 1 ? durationMs : Math.min(...gaps(uses));
}

/** Matches by name, since `abilities` is merged by name (see buildAbilities). */
export function applyCooldowns(
  profile: ParseProfile,
  cooldowns: DetectedCooldown[],
): ParseProfile {
  return {
    ...profile,
    cooldowns: cooldowns.map((cd) => ({
      ...cd,
      useTimesMs: distinctUses(
        profile.abilities.find((a) => a.name === cd.name)?.castTimesMs ?? [],
      ),
    })),
  };
}

// Casts this close together are one use: Power Infusion is often cast
// on self and an ally back to back, which would otherwise read as a
// 0s spacing and hide the cooldown.
const SAME_USE_MS = 1000;

/** Distinct uses: casts within 1s of the previous kept cast are merged. */
export function distinctUses(sortedTimesMs: number[]): number[] {
  const out: number[] = [];
  for (const t of sortedTimesMs) {
    const last = out[out.length - 1];
    if (last === undefined || t - last > SAME_USE_MS) out.push(t);
  }
  return out;
}

function gaps(sorted: number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    out.push(sorted[i]! - sorted[i - 1]!);
  }
  return out;
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1]! + sorted[mid]!) / 2
    : sorted[mid]!;
}
