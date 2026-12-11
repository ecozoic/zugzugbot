import type {
  AbilityTable,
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
  cooldowns: Array<{ id: number; name: string; useTimesMs: number[] }>;
  buffUptimes: ProfileBuff[];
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
  /** Hero talent tree slug (e.g. `voidweaver`); null without CombatantInfo or a talent index. */
  heroTree: string | null;
}

export interface ProfileBuff {
  id: number;
  name: string;
  uptimePct: number;
  /** WCL aura icon; a potion's buff carries the potion's item icon. */
  icon?: string;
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
  const abilities = buildAbilities(raw, castEvents, ref.fightStartMs, minutes);
  const totalCasts = raw.casts.data.entries.reduce((s, e) => s + e.total, 0);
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
    activeTimePct: activeTimePct(castEvents, raw.buffs, ref),
    cpm: totalCasts / minutes,
    abilities,
    cooldowns: [],
    buffUptimes: raw.buffs.data.auras
      .map((a) => ({
        id: a.guid,
        name: a.name,
        uptimePct: Math.min(100, (a.totalUptime / durationMs) * 100),
        ...(a.abilityIcon ? { icon: a.abilityIcon } : {}),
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
 * Summon spell id → row name, for permanent pets. WCL names a permanent
 * pet's damage row after the pet's own random name (a Felguard called
 * Neelkrill, a Felhunter called Luuphom) with the summon spell id as
 * the row's guid, so the same demon never lined up across parses: the
 * target's "Neelkrill" read as an ability no top used. Keyed by the
 * guid, so the row is named after the summon. Sayaad rows already come
 * named "Summon Sayaad"; listed so all warlock demons read alike.
 *
 * Warlock demons only, seen in Midnight logs (2026-12). Temporary pets
 * (Wild Imps, Dreadstalkers, Raise Dead's ghoul) are already named
 * after their spell. Hunter pets and the Unholy ghoul probably have the
 * same problem but no log has shown their guids yet.
 */
export const PERMANENT_PET_SUMMONS: Readonly<Record<number, string>> = {
  688: 'Summon Imp',
  691: 'Summon Felhunter',
  697: 'Summon Voidwalker',
  30146: 'Summon Felguard',
  366222: 'Summon Sayaad',
};

/**
 * Merge the Casts and DamageDone/Healing tables by ability *name*: the
 * same spell often has different ids in the two tables (cast id vs
 * damage-effect id), so joining on id would split one ability in two.
 */
function buildAbilities(
  raw: RawParseData,
  castEvents: CastEvent[],
  fightStartMs: number,
  minutes: number,
): ProfileAbility[] {
  interface Acc {
    id: number;
    name: string;
    casts: number;
    amount: number;
    castIds: Set<number>;
    icon?: string;
  }
  const byName = new Map<string, Acc>();
  const get = (name: string, id: number, icon?: string): Acc => {
    let acc = byName.get(name);
    if (!acc) {
      acc = { id, name, casts: 0, amount: 0, castIds: new Set() };
      byName.set(name, acc);
    }
    if (!acc.icon && icon) acc.icon = icon;
    return acc;
  };

  for (const e of raw.casts.data.entries) {
    const acc = get(e.name, e.guid, e.abilityIcon);
    if (acc.castIds.size === 0) acc.id = e.guid;
    acc.castIds.add(e.guid);
    acc.casts += e.total;
  }
  const castNames = new Set(raw.casts.data.entries.map((e) => e.name));
  for (const e of raw.amountTable.data.entries) {
    let rest = e.total;
    for (const sub of splitSubentries(e, castNames)) {
      get(sub.name, sub.guid, sub.abilityIcon).amount += sub.total;
      rest -= sub.total;
    }
    const name = PERMANENT_PET_SUMMONS[e.guid] ?? e.name;
    get(name, e.guid, e.abilityIcon).amount += rest;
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
    }))
    .sort((a, b) => b.amount - a.amount || b.casts - a.casts);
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
 * so pet damage stays on the pet. Subentries never cast (Infernal Bolt
 * is logged as a Shadow Bolt cast) stay merged.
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
 * shortest gap far below any cooldown. Known miss: a long cooldown
 * with charges, spent back to back, reads as a short gap.
 *
 * Only abilities a majority of the tops cast count, so a minority's
 * utility button (e.g. shields on a few players) doesn't make the list.
 */
export function detectCooldowns(
  tops: ParseProfile[],
): Array<{ id: number; name: string }> {
  if (tops.length === 0) return [];
  const spacings = new Map<string, { id: number; values: number[] }>();
  for (const p of tops) {
    for (const a of p.abilities) {
      if (a.castTimesMs.length === 0) continue;
      const spacing = shortestSpacingMs(a.castTimesMs, p.durationMs);
      const entry = spacings.get(a.name) ?? { id: a.id, values: [] };
      entry.values.push(spacing);
      spacings.set(a.name, entry);
    }
  }
  const out: Array<{ id: number; name: string }> = [];
  for (const [name, { id, values }] of spacings) {
    if (values.length <= tops.length / 2) continue;
    const clear = values.filter((v) => v >= COOLDOWN_MIN_INTERVAL_MS).length;
    if (clear >= values.length * COOLDOWN_AGREEMENT) out.push({ id, name });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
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
  cooldowns: Array<{ id: number; name: string }>,
): ParseProfile {
  return {
    ...profile,
    cooldowns: cooldowns.map(({ id, name }) => ({
      id,
      name,
      useTimesMs: distinctUses(
        profile.abilities.find((a) => a.name === name)?.castTimesMs ?? [],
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
