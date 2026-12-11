import type { WclRole } from '../sync/wcl/specs.js';
import type { TalentIndex } from '../sync/wcl/talent-index.js';
import type { IgnoredBuffReason } from './buffs.js';
import {
  compareConsumables,
  consumableNames,
  type ConsumableRow,
} from './consumables.js';
import {
  distinctUses,
  median,
  possibleUses,
  type HealerProfile,
  type ParseProfile,
  type ProfileAbility,
  type ProfileTalent,
} from './profile.js';
import type { GameDataSection } from './game-data.js';
import {
  buildItemMatcher,
  effectQuery,
  itemMatchLabel,
  mentions,
  setPieceCounts,
  type ItemCatalog,
  type ItemMatch,
  type ItemMatcher,
} from './items.js';
import {
  classifyBuffs,
  classifyDebuffs,
  itemDamageNames,
  type BuffSource,
  type DebuffSource,
} from './sources.js';

export type SetKind = 'same-tree' | 'mixed';

/** One parse from the overall top N, for the build-choice section. */
export interface BuildChoiceEntry {
  player: string;
  /** WCL ranking amount (dps/hps). */
  amount: number;
  heroTree: string | null;
  /** True when the tree was inferred as the spec's other tree (see classifyRankingTree). */
  heroTreeInferred: boolean;
}

/** How the rankings were walked to find the execution set. */
export interface ScanInfo {
  pagesScanned: number;
  pageCap: number;
  /** Ranking rows looked at (excluding the target's own parse). */
  rowsScanned: number;
  /** Rows on the target's hero tree among those scanned. */
  sameTreeFound: number;
  /** Overall rank (1-based) of each parse in `tops`, same order. */
  keptRanks: number[];
}

export interface CompareInput {
  target: ParseProfile;
  /** The execution comparison set: same hero tree, or mixed (see `setKind`). */
  tops: ParseProfile[];
  setKind: SetKind;
  /** Why the set is mixed, or that a same-tree set is a small sample. */
  setNote?: string;
  scan: ScanInfo;
  /** Overall top N with their hero trees. */
  buildChoice: BuildChoiceEntry[];
  /** Hero-talent name → hero tree, for the target's class. */
  heroAbilityTrees: Record<string, string>;
  /** Buffs others put on the player (see `ignoredBuffs`): listed, not scored. */
  ignoredBuffs?: Record<string, IgnoredBuffReason>;
  /** The spec's role (SPECS); defaults to dps. Tanks score only damaging cooldowns. */
  role?: WclRole;
  /** Every talent name of the target's class (`classTalentNames`): tells talent procs from item procs. */
  classTalents?: string[];
  /** Healers: the same-healer-count rankings filter (see HealerFilterInfo in pipeline.ts). */
  healerFilter?: { filter: string; applied: boolean; found: number };
  /** Blizzard item and set data for the worn gear; without it, item effects are told apart by icon only. */
  items?: ItemCatalog;
}

/** Healer mode: context the healer doesn't control, then their own execution. */
export interface HealerComparison {
  filter: { filter: string; applied: boolean; found: number } | null;
  context: {
    /** Healers in the raid (playerDetails); null without raid context. */
    healers: Spread | null;
    /** Each top's raid healer count, for checking the filter. */
    topHealerCounts: number[];
    /** Raid damage taken per second. */
    damageTakenPerSec: Spread | null;
    /** Raid effective healing per second. */
    raidHealingPerSec: Spread | null;
    /** This healer's share of the raid's effective healing, %. */
    healingSharePct: Spread | null;
    /**
     * Rough: the player's own healing share applied to the median top
     * raid's healing per second. What the same share would be worth in a
     * raid that needed (or allowed) that much healing.
     */
    hpsAtMedianRaidVolume: number | null;
  };
  execution: {
    overhealPct: Spread;
    /** Effective + overheal per second. */
    rawHps: Spread;
    manaEndPct: Spread | null;
    manaMinPct: Spread | null;
    manaSpentPctPerMin: Spread | null;
    /** Tops with mana data. */
    manaTops: number;
    damagePerSec: Spread;
    /** Biggest damage rows: you vs median, per second. */
    damageAbilities: Array<{
      name: string;
      targetPerSec: number;
      medianPerSec: number;
      targetCpm: number;
      medianCpm: number;
      usedByTops: number;
    }>;
  };
}

/** A buff that isn't a button: listed with uptimes, never scored (see `BuffSource`). */
export interface ProcBuffRow {
  name: string;
  /** An aura id of it (the target's when the target had it). */
  id?: number;
  source: Exclude<BuffSource, 'maintained'>;
  targetUptimePct: number;
  medianUptimePct: number;
  /** Tops that had it at all. */
  usedByTops: number;
  /** The item or set it comes from, when the item data says (see `buildItemMatcher`). */
  item?: string;
}

/** Damage from an item, embellishment or enchant (see `itemDamageNames`): gear, not execution. */
export interface ItemEffectRow {
  name: string;
  /** Damage/healing per second from it. */
  targetAmount: number;
  medianAmount: number;
  usedByTops: number;
  /** The item or set it comes from, when the item data says. */
  item?: string;
}

/** A gear set (tier or otherwise) the target or most tops wear 2+ pieces of. */
export interface SetRow {
  id: number;
  name: string;
  targetPieces: number;
  /** Pieces per top, same order as `set.players`. */
  topPieces: number[];
  bonuses: Array<{
    pieces: number;
    text: string;
    target: boolean;
    /** Tops with this bonus active. */
    tops: number;
  }>;
  /**
   * True when no bonus text names anything in the logs or talents of the
   * set. Blizzard's item-set endpoint lists one spec's bonuses per class
   * set (Outlaw gets Subtlety's), so the text may not be this spec's.
   */
  textMayBeOtherSpec: boolean;
}

export interface IgnoredBuffRow extends IgnoredBuffReason {
  name: string;
  targetUptimePct: number;
  medianUptimePct: number;
}

export interface Spread {
  target: number;
  median: number;
  min: number;
  max: number;
  delta: number;
  /** Relative to the median; null when the median is 0. */
  deltaPct: number | null;
}

export interface AbilityRow {
  name: string;
  targetCpm: number;
  medianCpm: number;
  targetSharePct: number;
  medianSharePct: number;
  /** Damage/healing per second from this ability. */
  targetAmount: number;
  medianAmount: number;
  /** How many of the tops cast it or got damage from it. */
  usedByTops: number;
  /**
   * Heuristic dps/hps lost from casting it less often; null for uncast
   * procs and for offensive cooldowns, which the cooldown table scores
   * by uses vs possible uses instead.
   */
  estLoss: number | null;
  flag?: 'missed' | 'extra';
  /** An offensive cooldown: scored in `cooldowns.offensive`, not here. */
  cooldown?: boolean;
  /**
   * Set when the ability is a scored DoT (see `applyDotUptime`): its
   * loss comes from uptime, not cast rate.
   */
  dotUptime?: { basis: 'boss' | 'all'; targetPct: number; medianPct: number };
  /** Healing rows: overheal share of raw healing (null when that parse had none of it). */
  targetOverhealPct?: number | null;
  medianOverhealPct?: number | null;
  /** A set bonus the target has active (Divine Arbiter): kept in execution, labelled. */
  setBonus?: string;
}

/** A cast that deals no damage itself: defensives, utility, taunts. Listed, never scored. */
export interface NonDamagingCastRow {
  name: string;
  targetCasts: number;
  medianCasts: number;
  targetPerMin: number;
  medianPerMin: number;
  /** Tops that cast it. */
  usedByTops: number;
  /** Puts a same-named (or same-id) aura on the caster: a defensive or a self-buff. */
  selfBuff: boolean;
  /**
   * Tanks only: a self-buff the tops press at least once a minute
   * (Vengeance Metamorphosis 2.6/min, Demon Spikes 7/min) is kept up for
   * uptime, not saved for a damage spike like a 2–3 min defensive
   * (Vampiric Blood, Anti-Magic Shell at ~0.3/min). A dps spec's
   * frequent self-buff is a defensive (Power Word: Shield on a Shadow
   * Priest, 1.7/min), so it is not marked. See MAINTAINED_PER_MIN.
   */
  maintained: boolean;
  /**
   * Dps/healer only: a burst self-buff whose cooldown the tops shorten
   * (Avatar and Recklessness with Anger Management, Adrenaline Rush with
   * Restless Blades), so it fails the fixed-cooldown test. The median top
   * presses it in the opener and has it up a large share of the fight.
   * Its uptime is scored in the Buffs table. See OFFENSIVE_SELF_BUFF_*.
   */
  offensive: boolean;
  /** Uptime of the aura; null unless `selfBuff`. */
  targetUptimePct: number | null;
  medianUptimePct: number | null;
}

export type CooldownSource = 'damage' | 'buff' | 'none';

export interface OffensiveCooldownRow {
  name: string;
  /** Why it counts as offensive (see `classifyCooldown`). */
  source: Exclude<CooldownSource, 'none'>;
  /** Estimated cooldown (recharge for a charge cooldown), from the tops' cast times. */
  cooldownMs: number;
  /** 1, or 2 for a charge cooldown (see `chargeCooldown`). */
  charges: number;
  targetUses: number;
  possibleUses: number;
  missedUses: number;
  targetUsesPerMin: number;
  medianUsesPerMin: number;
  targetFirstUseMs: number | null;
  medianFirstUseMs: number | null;
  /** Mean delay past the cooldown between consecutive uses. */
  targetDriftMs: number | null;
  medianDriftMs: number | null;
  /** Heuristic dps/hps lost from missed uses; null for buff cooldowns. */
  estLoss: number | null;
}

export interface UtilityCooldownRow {
  name: string;
  targetUses: number;
  medianUses: number;
}

export interface BuffRow {
  name: string;
  targetUptimePct: number;
  medianUptimePct: number;
  delta: number;
  /** Never set for a `cooldown` row. */
  flagged: boolean;
  /** The buff of an offensive cooldown: its uses are scored in the Cooldowns table, so it isn't flagged here too. */
  cooldown?: true;
}

/**
 * A debuff the player keeps on enemies (cast, or a class DoT applied by
 * another button). Scored on the boss uptime when the boss was
 * identified for the target and most tops, else on any-enemy uptime.
 */
export interface DebuffRow {
  name: string;
  source: 'maintained' | 'applied';
  /** Which uptime `targetUptimePct`/`medianUptimePct` are. */
  basis: 'boss' | 'all';
  targetUptimePct: number;
  medianUptimePct: number;
  /** Any-enemy uptime (equals the scored pair when basis is `all`). */
  targetAllPct: number;
  medianAllPct: number;
  delta: number;
  /** ≥ 10pp below the median, never for a cooldown's debuff. */
  flagged: boolean;
  /** An offensive cooldown's debuff (Deathmark, Fiery Brand): scored in Cooldowns. */
  cooldown?: true;
  /** Tops that applied it. */
  usedByTops: number;
}

export interface ProcDebuffRow {
  name: string;
  id?: number;
  source: 'talent' | 'item' | 'other';
  targetAllPct: number;
  medianAllPct: number;
  targetBossPct: number | null;
  medianBossPct: number | null;
  usedByTops: number;
  item?: string;
}

export interface DebuffComparison {
  /** False when the target's debuffs weren't loaded; then nothing below is filled. */
  available: boolean;
  /** Tops with debuff data (the medians are over these). */
  topsWithData: number;
  /** Boss found (an enemy named after the fight) for the target and most tops. */
  bossIdentified: boolean;
  rows: DebuffRow[];
  procs: ProcDebuffRow[];
}

export interface TrinketAbility {
  name: string;
  /** Tops that used it. */
  usedByTops: number;
}

export interface TalentDiff {
  name: string;
  /** Share of tops (with talent data) that took it. */
  topsPct: number;
}

export interface HeroTreeSplit {
  heroTree: string;
  count: number;
  medianAmount: number;
  /** Parses counted here by inference (no hero talent shared with the target). */
  inferred: number;
}

export interface BuildChoiceResult {
  sampleSize: number;
  targetTree: string | null;
  trees: HeroTreeSplit[];
  unknownTree: number;
  overallMedianAmount: number;
  /** Target tree's median vs the best tree's median in the overall top N. */
  targetTreeVsBestPct: number | null;
  /** Median of the same-tree execution set vs the overall top-N median. */
  sameTreeSetVsOverallPct: number | null;
  /** Other-tree abilities seen in the execution set and left out of it. */
  excludedAbilities: Array<{ name: string; heroTree: string }>;
}

export type ImpactCategory = 'ability' | 'active-time' | 'cooldown' | 'death';

export interface Impact {
  category: ImpactCategory;
  label: string;
  /** Heuristic dps/hps lost. */
  estLoss: number;
  /** Share of the gap to the set median; null when there is no gap. */
  pctOfGap: number | null;
  caveat?: string;
}

export interface ComparisonResult {
  role: WclRole;
  target: {
    player: string;
    reportCode: string;
    fightId: number;
    heroTree: string | null;
    amount: number;
    durationMs: number;
  };
  set: {
    kind: SetKind;
    note?: string;
    size: number;
    pagesScanned: number;
    pageCap: number;
    rowsScanned: number;
    sameTreeFound: number;
    players: Array<{
      player: string;
      amount: number;
      heroTree: string | null;
      /** Overall rank on the rankings, when known. */
      rank: number | null;
    }>;
  };
  output: { amount: Spread; activeTimePct: Spread; cpm: Spread };
  /** Kept apart from execution: a longer kill lowers dps without any player error. */
  killTime: {
    targetMs: number;
    medianMs: number;
    deltaMs: number;
    deltaPct: number | null;
  };
  buildChoice: BuildChoiceResult;
  abilities: AbilityRow[];
  cooldowns: {
    offensive: OffensiveCooldownRow[];
    utility: UtilityCooldownRow[];
  };
  nonDamagingCasts: NonDamagingCastRow[];
  /** Buffs the player maintains by casting (scored). */
  buffs: BuffRow[];
  /** Talent, item and other procs and passives: listed, not scored. */
  procBuffs: ProcBuffRow[];
  /** Flask, food, rune, potion: by slot, so any flask covers the flask slot. */
  consumables: ConsumableRow[];
  /** Buffs left out of `buffs` because others cast them on the player. */
  ignoredBuffs: IgnoredBuffRow[];
  /** DoT and debuff uptime on enemies (see `compareDebuffs`). */
  debuffs: DebuffComparison;
  /** Set when the target is an hps (healer) parse. */
  healer?: HealerComparison;
  talents: {
    sampleSize: number;
    /** Majority-top talents the target doesn't run (and whose ability isn't in the target's log). */
    missing: TalentDiff[];
    extra: TalentDiff[];
    /** Every talent name the target runs (hero included); null without CombatantInfo. */
    running: string[] | null;
    /** Majority-top talents the target's tree lacks, though the ability or aura shows up in the target's log anyway. */
    missingButUsed: TalentDiff[];
    /** Abilities most tops used from a talent the target didn't take: build choice, kept out of execution. */
    untalentedAbilities: TrinketAbility[];
    /** Non-hero talent names the target runs; null without CombatantInfo. */
    targetNonHero: number | null;
  };
  gear: {
    itemLevel: Spread | null;
    primary: Spread | null;
    /** Trinket abilities the tops used from a trinket the target doesn't wear. */
    missingTrinketAbilities: TrinketAbility[];
    /** Damage from items, embellishments and enchants, kept out of execution. */
    itemEffects: ItemEffectRow[];
    /** Sets with bonuses (tier); empty without item data. */
    sets: SetRow[];
    /** False when no Blizzard item data was supplied. */
    itemDataAvailable: boolean;
    secondaries: Array<{
      stat: 'crit' | 'haste' | 'mastery' | 'vers';
      target: number;
      median: number;
      targetSharePct: number;
      medianSharePct: number;
    }>;
  };
  deaths: Array<{
    atMs: number;
    killingAbility?: string;
    timeLostMs: number;
  }>;
  impacts: Impact[];
  /** Tooltips, item and set text for the analysis; set by the caller after `compare` (see `selectGameData`). */
  gameData?: GameDataSection;
}

// "≥ half the tops" (plan 2.5.2) for missed/extra abilities and buffs.
const MAJORITY = 0.5;
// Talent differences only count when the tops broadly agree (plan 2.5.5).
const TALENT_AGREEMENT = 0.6;
const BUFF_FLAG_PP = 10;
// A self-buff pressed this often by the median top is maintained, not
// held: no defensive cooldown of a minute or longer can reach it, and
// the real data splits cleanly (Metamorphosis 2.63, Death's Advance
// 1.31, Demon Spikes 6.96 vs Vampiric Blood / Anti-Magic Shell 0.30,
// Desperate Prayer 0.26).
export const MAINTAINED_PER_MIN = 1;
// A dps self-buff the median top first presses within OPENER_WINDOW_MS
// and keeps up at least this share of the fight is a burst cooldown, not
// a defensive (see NonDamagingCastRow.offensive). Real medians on Heroic
// Nek'zali: Avatar 66%, Recklessness 53%, Adrenaline Rush 54%, Roll the
// Bones 99%, all first pressed at 0–5s; defensives and movement stay far
// below or start late (Divine Protection 11% at ~22s, Sprint 10–29% at
// 45–65s, Shadowstep 3%, Spell Reflection 7%).
export const OFFENSIVE_SELF_BUFF_MIN_UPTIME_PCT = 20;
// See classifyCooldown.
const OPENER_WINDOW_MS = 20_000;

/**
 * Hero-talent names for a class, mapped to their tree. Used to keep
 * tree-exclusive abilities (Archon's Halo for a Voidweaver) out of the
 * execution comparison.
 */
export function heroAbilityTrees(
  index: TalentIndex,
  classSlug: string,
): Record<string, string> {
  const wanted = normalizeClass(classSlug);
  const out: Record<string, string> = {};
  for (const entry of Object.values(index.file.by_id)) {
    if (entry.tree !== 'hero_talent' || !entry.hero_tree) continue;
    if (normalizeClass(entry.class) !== wanted) continue;
    out[entry.name] = entry.hero_tree;
  }
  return out;
}

function normalizeClass(name: string): string {
  return name.replace(/[^a-z]/gi, '').toLowerCase();
}

export function spread(target: number, values: number[]): Spread {
  const med = median(values);
  return {
    target,
    median: med,
    min: values.length > 0 ? Math.min(...values) : 0,
    max: values.length > 0 ? Math.max(...values) : 0,
    delta: target - med,
    deltaPct: med !== 0 ? ((target - med) / med) * 100 : null,
  };
}

/**
 * Offensive vs utility, from what the tops do with the button:
 * - `damage`: the ability deals damage/healing itself.
 * - `buff`: it puts a same-named (or same-id) aura on the caster AND
 *   the tops press it within the first 20s of the pull. We don't pull
 *   a damage timeline (WCL points), so "used in the opener" stands in
 *   for "damage rises during the buff": burst cooldowns are lined up
 *   on pull, defensives and movement buttons aren't.
 * - `none`: utility — listed, never scored.
 */
export function classifyCooldown(
  name: string,
  id: number,
  tops: ParseProfile[],
  role: WclRole = 'dps',
): CooldownSource {
  const users = tops.filter((p) => abilityByName(p, name)?.casts);
  if (users.length === 0) return 'none';
  const amounts = users.map((p) => abilityByName(p, name)?.amount ?? 0);
  if (median(amounts) > 0) return 'damage';
  const withAura = users.filter((p) =>
    p.buffUptimes.some((b) => b.name === name || b.id === id),
  );
  if (withAura.length < users.length * MAJORITY) return 'none';
  // A healer's throughput cooldown (Apotheosis) is pressed for damage
  // the raid takes, not on pull, so the opener test doesn't apply.
  if (role === 'healer') return 'buff';
  const firstUses = users
    .map((p) => abilityByName(p, name)?.castTimesMs[0])
    .filter((t): t is number => t !== undefined);
  return firstUses.length > 0 && median(firstUses) <= OPENER_WINDOW_MS
    ? 'buff'
    : 'none';
}

export function compare(input: CompareInput): ComparisonResult {
  const { target, tops } = input;
  if (tops.length === 0) {
    throw new Error('compare needs at least one top parse');
  }
  const targetTree = target.heroTree;
  const role = input.role ?? 'dps';
  const excluded = excludedNames(input);
  const missingTrinkets = missingTrinketAbilities(target, tops);
  const classTalents = new Set(input.classTalents ?? []);
  // Other-tree hero talents are already in the build-choice section.
  const untalented = untalentedAbilities(target, tops, classTalents).filter(
    (a) => !excluded.names.has(a.name),
  );
  const consumables = consumableNames([target, ...tops]);
  const all = [target, ...tops];
  const matcher = input.items ? buildItemMatcher(all, input.items) : null;
  const itemSources = matchItemDamage(
    all,
    classTalents,
    matcher,
    input.items ?? null,
  );
  const itemDamage = [
    ...itemDamageNames(all, classTalents),
    ...itemSources.gear.keys(),
  ].filter(
    (n, i, list) =>
      list.indexOf(n) === i &&
      !itemSources.setBonus.has(n) &&
      !consumables.has(n) &&
      !excluded.names.has(n) &&
      !missingTrinkets.some((t) => t.name === n),
  );
  // Other-tree hero abilities, abilities of talents the target didn't
  // take, trinkets the target doesn't wear and item/embellishment damage
  // are build choices, and consumables are compared by slot
  // (compareConsumables): all kept out of every execution table.
  const notExecution = new Set([
    ...excluded.names,
    ...untalented.map((a) => a.name),
    ...missingTrinkets.map((t) => t.name),
    ...itemDamage,
    ...consumables,
  ]);

  const output = {
    amount: spread(
      target.amount,
      tops.map((p) => p.amount),
    ),
    activeTimePct: spread(
      target.activeTimePct,
      tops.map((p) => p.activeTimePct),
    ),
    cpm: spread(
      target.cpm,
      tops.map((p) => p.cpm),
    ),
  };
  const medianDurationMs = median(tops.map((p) => p.durationMs));
  const killTime = {
    targetMs: target.durationMs,
    medianMs: medianDurationMs,
    deltaMs: target.durationMs - medianDurationMs,
    deltaPct:
      medianDurationMs > 0
        ? ((target.durationMs - medianDurationMs) / medianDurationMs) * 100
        : null,
  };

  const cooldowns = compareCooldowns(target, tops, notExecution, role);
  const offensiveCds = new Set(cooldowns.offensive.map((c) => c.name));
  const nonDamagingCasts = compareNonDamagingCasts(
    target,
    tops,
    notExecution,
    offensiveCds,
    role,
  );
  const debuffSources = refineItemSources(
    classifyDebuffs(all, classTalents),
    matcher,
    all,
    (p) => p.debuffUptimes ?? [],
  );
  const scoredDebuffs = compareDebuffs(
    target,
    tops,
    notExecution,
    debuffSources.sources,
    offensiveCds,
    new Set(nonDamagingCasts.map((c) => c.name)),
  );
  for (const d of scoredDebuffs.procs) {
    const m = debuffSources.matches.get(d.name);
    if (m) d.item = itemMatchLabel(m);
    const id = firstId(all, d.name, (p) => p.debuffUptimes ?? []);
    if (id !== undefined) d.id = id;
  }
  // A healer's DoTs (Flame Shock on a Restoration Shaman) are damage on
  // the side: shown, never flagged.
  const debuffs =
    role === 'healer'
      ? {
          ...scoredDebuffs,
          rows: scoredDebuffs.rows.map((d) => ({ ...d, flagged: false })),
        }
      : scoredDebuffs;
  const abilities = applyDotUptime(
    compareAbilities(target, tops, notExecution, offensiveCds),
    debuffs,
  ).map((a) => {
    const set = itemSources.setBonus.get(a.name);
    return set ? { ...a, setBonus: set } : a;
  });
  const ignored = input.ignoredBuffs ?? {};
  const buffMatch = refineItemSources(
    classifyBuffs(all, classTalents),
    matcher,
    all,
    (p) => p.buffUptimes,
  );
  const buffSources = buffMatch.sources;
  const defensiveSelfBuffs = new Set(
    nonDamagingCasts
      .filter((c) => c.selfBuff && !c.maintained && !c.offensive)
      .map((c) => c.name),
  );
  const buffs = compareBuffs(
    target,
    tops,
    notExecution,
    ignored,
    buffSources,
    defensiveSelfBuffs,
    offensiveCds,
  );
  const procBuffs = listProcBuffs(
    target,
    tops,
    notExecution,
    ignored,
    buffSources,
  ).map((b) => {
    const m = buffMatch.matches.get(b.name);
    const id = firstId(all, b.name, (p) => p.buffUptimes);
    return {
      ...b,
      ...(id !== undefined ? { id } : {}),
      ...(m ? { item: itemMatchLabel(m) } : {}),
    };
  });
  const ignoredBuffRows = listIgnoredBuffs(target, tops, ignored);
  const talents = {
    ...compareTalents(target, tops),
    untalentedAbilities: untalented,
  };
  const gear = {
    ...compareGear(target, tops),
    missingTrinketAbilities: missingTrinkets,
    itemEffects: listItemEffects(target, tops, itemDamage).map((e) => {
      const m = itemSources.labels.get(e.name);
      return m ? { ...e, item: m } : e;
    }),
    sets: input.items ? compareSets(target, tops, input.items) : [],
    itemDataAvailable: input.items !== undefined,
  };
  const deaths = target.deaths.map((d) => ({
    ...d,
    timeLostMs: Math.max(0, target.durationMs - d.atMs),
  }));

  const gap = output.amount.median - target.amount;
  const impacts: Array<Omit<Impact, 'pctOfGap'>> = [];
  for (const a of abilities) {
    if (a.estLoss !== null && a.estLoss > 0) {
      impacts.push({
        category: 'ability',
        label: a.dotUptime
          ? `${a.name}: ${a.dotUptime.basis === 'boss' ? 'boss ' : ''}uptime you ${fmt1(a.dotUptime.targetPct)}% vs median ${fmt1(a.dotUptime.medianPct)}%`
          : `${a.name}: you ${fmt1(a.targetCpm)} vs median ${fmt1(a.medianCpm)} CPM`,
        estLoss: a.estLoss,
        ...(input.setKind === 'mixed' && a.flag === 'missed'
          ? { caveat: 'mixed set: may be a talent or hero-tree difference' }
          : {}),
      });
    }
  }
  const activeDelta = output.activeTimePct.median - target.activeTimePct;
  if (activeDelta > 0) {
    impacts.push({
      category: 'active-time',
      label: `Active time: you ${fmt1(target.activeTimePct)}% vs median ${fmt1(output.activeTimePct.median)}%`,
      estLoss: (activeDelta / 100) * target.amount,
    });
  }
  for (const c of cooldowns.offensive) {
    if (c.missedUses > 0) {
      impacts.push({
        category: 'cooldown',
        label: `${c.name}: you ${c.targetUses} of ${c.possibleUses} possible uses`,
        estLoss: c.estLoss ?? 0,
      });
    }
  }
  const firstDeath = deaths[0];
  if (firstDeath && firstDeath.timeLostMs > 0) {
    const alive = target.durationMs - firstDeath.timeLostMs;
    impacts.push({
      category: 'death',
      label: `Died at ${fmtClock(firstDeath.atMs)}`,
      estLoss:
        alive > 0
          ? (target.amount * firstDeath.timeLostMs) / alive
          : target.amount,
    });
  }

  return {
    role,
    target: {
      player: target.player,
      reportCode: target.reportCode,
      fightId: target.fightId,
      heroTree: targetTree,
      amount: target.amount,
      durationMs: target.durationMs,
    },
    set: {
      kind: input.setKind,
      ...(input.setNote !== undefined ? { note: input.setNote } : {}),
      size: tops.length,
      pagesScanned: input.scan.pagesScanned,
      pageCap: input.scan.pageCap,
      rowsScanned: input.scan.rowsScanned,
      sameTreeFound: input.scan.sameTreeFound,
      players: tops.map((p, i) => ({
        player: p.player,
        amount: p.amount,
        heroTree: p.heroTree,
        rank: input.scan.keptRanks[i] ?? null,
      })),
    },
    output,
    killTime,
    buildChoice: buildChoiceResult(input, excluded.seen),
    abilities,
    cooldowns,
    nonDamagingCasts,
    buffs,
    procBuffs,
    consumables: compareConsumables(target, tops),
    ignoredBuffs: ignoredBuffRows,
    debuffs,
    ...(target.healer
      ? { healer: compareHealer(target, tops, input.healerFilter ?? null) }
      : {}),
    talents,
    gear,
    deaths,
    impacts: impacts
      .map((i) => ({
        ...i,
        pctOfGap: gap > 0 ? (i.estLoss / gap) * 100 : null,
      }))
      .sort((a, b) => b.estLoss - a.estLoss),
  };
}

function fmt1(n: number): string {
  return n.toFixed(1);
}

type AuraRow = { id: number; name: string; icon?: string };

/**
 * Re-labels `other` and icon-based `item` auras with Blizzard item data
 * (plan 2.14): a match makes the source `item` and records the item or
 * set. Maintained, talent and channel sources stay: a class talent of
 * that name is definitive, and a cast is a button.
 */
function refineItemSources<S extends BuffSource | DebuffSource>(
  sources: Map<string, S>,
  matcher: ItemMatcher | null,
  profiles: ParseProfile[],
  rows: (p: ParseProfile) => AuraRow[],
): { sources: Map<string, S>; matches: Map<string, ItemMatch> } {
  const matches = new Map<string, ItemMatch>();
  if (!matcher) return { sources, matches };
  const out = new Map(sources);
  for (const [name, source] of sources) {
    if (source !== 'other' && source !== 'item') continue;
    const m = matcher(effectQuery(name, profiles, rows));
    if (!m) continue;
    matches.set(name, m);
    out.set(name, 'item' as S);
  }
  return { sources: out, matches };
}

function firstId(
  profiles: ParseProfile[],
  name: string,
  rows: (p: ParseProfile) => AuraRow[],
): number | undefined {
  for (const p of profiles) {
    const hit = rows(p).find((r) => r.name === name);
    if (hit) return hit.id;
  }
  return undefined;
}

/**
 * Damage/healing rows no parse casts and no class talent explains,
 * attributed to an item or set by name, spell id or text (the strong
 * matches only; see `buildItemMatcher`). A set bonus the target has
 * active (Divine Arbiter from the Retribution set) stays in execution
 * with a label; any other match is gear. `labels` names the item for
 * every attributed row, icon-based ones included.
 */
function matchItemDamage(
  profiles: ParseProfile[],
  classTalents: ReadonlySet<string>,
  matcher: ItemMatcher | null,
  catalog: ItemCatalog | null,
): {
  gear: Map<string, string>;
  setBonus: Map<string, string>;
  labels: Map<string, string>;
} {
  const gear = new Map<string, string>();
  const setBonus = new Map<string, string>();
  const labels = new Map<string, string>();
  if (!matcher || !catalog) return { gear, setBonus, labels };
  const cast = new Set<string>();
  const damage = new Set<string>();
  for (const p of profiles) {
    for (const a of p.abilities) {
      if (a.casts > 0) cast.add(a.name);
      if (a.amount > 0) damage.add(a.name);
    }
  }
  const rows = (p: ParseProfile) => p.abilities;
  const target = profiles[0]!;
  const targetSets = setPieceCounts(target.gear ?? [], catalog);
  for (const name of damage) {
    if (cast.has(name) || classTalents.has(name)) continue;
    const q = effectQuery(name, profiles, rows);
    const strong = matcher(q, { strongOnly: true });
    if (strong) {
      const label = itemMatchLabel(strong);
      labels.set(name, label);
      if (
        strong.kind === 'set' &&
        (targetSets.get(strong.id) ?? 0) >= (strong.pieces ?? Infinity)
      ) {
        setBonus.set(name, `${label}, you have it`);
      } else {
        gear.set(name, label);
      }
      continue;
    }
    const weak = matcher(q);
    if (weak?.basis === 'icon') labels.set(name, itemMatchLabel(weak));
  }
  return { gear, setBonus, labels };
}

/**
 * Sets with bonuses that the target, or most tops, wear 2+ pieces of
 * (tier, weapon sets): pieces per parse and which bonuses are active.
 */
export function compareSets(
  target: ParseProfile,
  tops: ParseProfile[],
  catalog: ItemCatalog,
): SetRow[] {
  const counts = [target, ...tops].map((p) =>
    setPieceCounts(p.gear ?? [], catalog),
  );
  const [targetCounts, ...topCounts] = counts;
  const ids = new Set<number>();
  for (const [id, n] of targetCounts!) if (n >= 2) ids.add(id);
  const topIds = new Map<number, number>();
  for (const c of topCounts) {
    for (const [id, n] of c) {
      if (n >= 2) topIds.set(id, (topIds.get(id) ?? 0) + 1);
    }
  }
  for (const [id, n] of topIds) if (n >= tops.length * MAJORITY) ids.add(id);
  const names = new Set<string>();
  for (const p of [target, ...tops]) {
    for (const a of p.abilities) names.add(a.name);
    for (const b of p.buffUptimes) names.add(b.name);
    for (const d of p.debuffUptimes ?? []) names.add(d.name);
    for (const t of p.talents ?? []) if (t.name) names.add(t.name);
  }
  const rows: SetRow[] = [];
  for (const id of [...ids].sort((a, b) => a - b)) {
    const set = catalog.sets.get(id);
    if (!set || set.bonuses.length === 0) continue;
    const targetPieces = targetCounts!.get(id) ?? 0;
    const topPieces = topCounts.map((c) => c.get(id) ?? 0);
    rows.push({
      id,
      name: set.name,
      targetPieces,
      topPieces,
      bonuses: set.bonuses.map((b) => ({
        pieces: b.pieces,
        text: b.text,
        target: targetPieces >= b.pieces,
        tops: topPieces.filter((n) => n >= b.pieces).length,
      })),
      textMayBeOtherSpec: !set.bonuses.some((b) =>
        [...names].some((n) => mentions(b.text, n)),
      ),
    });
  }
  return rows;
}

/**
 * Abilities, buffs and cooldowns tied to a hero tree other than the
 * target's. Anything the target itself used stays in: they evidently
 * had access to it, so a name clash isn't a reason to hide it.
 */
function excludedNames(input: CompareInput): {
  names: Set<string>;
  seen: Array<{ name: string; heroTree: string }>;
} {
  const names = new Set<string>();
  const seen: Array<{ name: string; heroTree: string }> = [];
  const targetTree = input.target.heroTree;
  if (targetTree === null) return { names, seen };
  const targetUsed = new Set([
    ...input.target.abilities.map((a) => a.name),
    ...input.target.buffUptimes.map((b) => b.name),
  ]);
  for (const [name, tree] of Object.entries(input.heroAbilityTrees)) {
    if (tree === targetTree || targetUsed.has(name)) continue;
    names.add(name);
    const inSet = input.tops.some(
      (p) =>
        p.abilities.some((a) => a.name === name) ||
        p.buffUptimes.some((b) => b.name === name),
    );
    if (inSet) seen.push({ name, heroTree: tree });
  }
  seen.sort((a, b) => a.name.localeCompare(b.name));
  return { names, seen };
}

function abilityByName(p: ParseProfile, name: string) {
  return p.abilities.find((a) => a.name === name);
}

/**
 * Abilities the tops got from a trinket the target doesn't wear. WCL
 * gives an item's ability the item's own icon, so a top whose equipped
 * trinket has the ability's icon got it from that trinket (Voracious
 * Heart of Ula'tek, Perfected Guillotine). When most tops that used it
 * got it that way and the target wears no trinket with that icon, the
 * difference is gear, not a missed cast. A target that wears the
 * trinket and never uses it stays in execution. Needs CombatantInfo
 * (gear) for the target; without it nothing is moved.
 */
export function missingTrinketAbilities(
  target: ParseProfile,
  tops: ParseProfile[],
): TrinketAbility[] {
  const targetTrinkets = target.trinketIcons;
  if (!targetTrinkets) return [];
  const used = (a: ProfileAbility) => a.casts > 0 || a.amount > 0;
  const targetUsed = new Set(target.abilities.filter(used).map((a) => a.name));
  const stats = new Map<
    string,
    { users: number; fromTrinket: number; icons: Set<string> }
  >();
  for (const p of tops) {
    for (const a of p.abilities) {
      if (!used(a)) continue;
      const s = stats.get(a.name) ?? {
        users: 0,
        fromTrinket: 0,
        icons: new Set<string>(),
      };
      s.users++;
      if (a.icon && p.trinketIcons?.includes(a.icon)) {
        s.fromTrinket++;
        s.icons.add(a.icon);
      }
      stats.set(a.name, s);
    }
  }
  const out: TrinketAbility[] = [];
  for (const [name, s] of stats) {
    // Same bar as a "missed" ability: most of the tops used it.
    if (targetUsed.has(name) || s.users < tops.length * MAJORITY) continue;
    if (s.fromTrinket === 0 || s.fromTrinket < s.users * MAJORITY) continue;
    if ([...s.icons].some((icon) => targetTrinkets.includes(icon))) continue;
    out.push({ name, usedByTops: s.users });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function compareAbilities(
  target: ParseProfile,
  tops: ParseProfile[],
  excluded: Set<string>,
  offensiveCds: Set<string>,
): AbilityRow[] {
  const names = new Set<string>();
  for (const a of target.abilities) names.add(a.name);
  const counts = new Map<string, number>();
  for (const p of tops) {
    for (const a of p.abilities) {
      if (a.casts > 0 || a.amount > 0) {
        counts.set(a.name, (counts.get(a.name) ?? 0) + 1);
      }
    }
  }
  for (const [name, n] of counts) {
    if (n >= tops.length * MAJORITY) names.add(name);
  }

  const rows: AbilityRow[] = [];
  for (const name of names) {
    if (excluded.has(name)) continue;
    const t = abilityByName(target, name);
    const perTop = tops.map((p) => abilityByName(p, name));
    const cpms = perTop.map((a) => a?.cpm ?? 0);
    const shares = perTop.map((a) => a?.sharePct ?? 0);
    const amounts = tops.map(
      (p, i) => (perTop[i]?.amount ?? 0) / (p.durationMs / 1000),
    );
    const usedByTops = counts.get(name) ?? 0;
    const targetCpm = t?.cpm ?? 0;
    const medianCpm = median(cpms);
    const castByTops = perTop.filter((a) => a && a.casts > 0);

    const targetAmount = (t?.amount ?? 0) / (target.durationMs / 1000);
    const medianAmount = median(amounts);
    let estLoss: number | null = null;
    // A cooldown's CPM drops in a long kill even at full uses (4/4 in
    // 5:30 is 0.7/min, 4/4 in 3:30 is 1.1/min), so its loss comes from
    // the cooldown table's missed uses instead.
    const isCooldown = offensiveCds.has(name);
    if (!isCooldown && ((t?.casts ?? 0) > 0 || castByTops.length > 0)) {
      const perCast =
        t && t.casts > 0
          ? t.amount / t.casts
          : median(castByTops.map((a) => a!.amount / a!.casts));
      // Capped at the ability's own dps gap: DoTs that are refreshed by
      // other spells (few hard casts, huge damage per cast) would
      // otherwise dwarf everything else.
      estLoss = Math.min(
        (Math.max(0, medianCpm - targetCpm) * perCast) / 60,
        Math.max(0, medianAmount - targetAmount),
      );
    }

    const targetUsed = (t?.casts ?? 0) > 0 || (t?.amount ?? 0) > 0;
    const ohPct = (a: ProfileAbility | undefined) =>
      a?.overheal !== undefined && a.amount + a.overheal > 0
        ? (a.overheal / (a.amount + a.overheal)) * 100
        : null;
    const topOh = perTop.map(ohPct).filter((v): v is number => v !== null);
    const overheal =
      t?.overheal !== undefined || topOh.length > 0
        ? {
            targetOverhealPct: ohPct(t),
            medianOverhealPct: topOh.length > 0 ? median(topOh) : null,
          }
        : {};
    const row: AbilityRow = {
      ...overheal,
      name,
      targetCpm,
      medianCpm,
      targetSharePct: t?.sharePct ?? 0,
      medianSharePct: median(shares),
      targetAmount,
      medianAmount,
      usedByTops,
      estLoss,
      ...(isCooldown ? { cooldown: true } : {}),
    };
    if (!targetUsed && usedByTops >= tops.length * MAJORITY) {
      row.flag = 'missed';
    } else if (targetUsed && usedByTops < tops.length * MAJORITY) {
      row.flag = 'extra';
    }
    rows.push(row);
  }
  return rows.sort(
    (a, b) =>
      (b.estLoss ?? 0) - (a.estLoss ?? 0) ||
      b.medianSharePct - a.medianSharePct,
  );
}

// A scored debuff row needs this much any-enemy uptime on the target or
// the median top.
export const MIN_DEBUFF_UPTIME_PCT = 5;

// Below this median uptime a debuff is a short effect of a cast (Heart
// Strike's, 0% on the boss), not a DoT kept up, and its casts still
// drive its damage. Real DoT medians on Heroic Nek'zali: 66–81% boss uptime.
export const DOT_MIN_MEDIAN_UPTIME_PCT = 30;

/**
 * A DoT's damage follows its uptime, not its hard casts: Shadow Word:
 * Pain is spread by Vampiric Touch (Celna 0.4 vs 1.3 CPM read as ~12.4k
 * lost, with boss uptime 79.1% vs 76.7%), and a long kill lowers the
 * per-minute rate of opener and re-application casts (Garrote). For an
 * ability that is also a scored debuff (not a cooldown's), the CPM-based
 * loss is replaced by the uptime shortfall's share of the median DoT
 * damage, capped at the ability's own dps gap.
 */
export function applyDotUptime(
  rows: AbilityRow[],
  debuffs: DebuffComparison,
): AbilityRow[] {
  if (!debuffs.available) return rows;
  const dots = new Map(
    debuffs.rows
      .filter(
        (d) =>
          !d.cooldown &&
          d.usedByTops >= debuffs.topsWithData * MAJORITY &&
          d.medianUptimePct >= DOT_MIN_MEDIAN_UPTIME_PCT,
      )
      .map((d) => [d.name, d]),
  );
  return rows
    .map((a) => {
      const d = dots.get(a.name);
      if (!d || a.cooldown) return a;
      const short = Math.max(0, d.medianUptimePct - d.targetUptimePct);
      const estLoss =
        d.medianUptimePct > 0
          ? Math.min(
              (short / d.medianUptimePct) * a.medianAmount,
              Math.max(0, a.medianAmount - a.targetAmount),
            )
          : 0;
      return {
        ...a,
        estLoss,
        dotUptime: {
          basis: d.basis,
          targetPct: d.targetUptimePct,
          medianPct: d.medianUptimePct,
        },
      };
    })
    .sort(
      (a, b) =>
        (b.estLoss ?? 0) - (a.estLoss ?? 0) ||
        b.medianSharePct - a.medianSharePct,
    );
}

/**
 * Casts that deal no damage themselves (same test as the execution
 * table's "damaging" rows): defensives, utility, taunts, movement.
 * Listed with you-vs-median counts and never scored, because how often
 * a player needs them depends on the fight and their assignment.
 */
function compareNonDamagingCasts(
  target: ParseProfile,
  tops: ParseProfile[],
  excluded: Set<string>,
  offensiveCds: Set<string>,
  role: WclRole,
): NonDamagingCastRow[] {
  const casters = new Map<string, number>();
  for (const p of tops) {
    for (const a of p.abilities) {
      if (a.casts > 0) casters.set(a.name, (casters.get(a.name) ?? 0) + 1);
    }
  }
  const names = new Set(
    target.abilities.filter((a) => a.casts > 0).map((a) => a.name),
  );
  for (const [name, n] of casters) {
    if (n >= tops.length * MAJORITY) names.add(name);
  }
  const perMin = (p: ParseProfile, a: ProfileAbility | undefined) =>
    (a?.casts ?? 0) / (p.durationMs / 60_000);
  const rows: NonDamagingCastRow[] = [];
  for (const name of names) {
    if (excluded.has(name) || offensiveCds.has(name)) continue;
    const t = abilityByName(target, name);
    const perTop = tops.map((p) => abilityByName(p, name));
    // Healers: a damage spell (healing amount 0) is listed with the
    // healer's damage, not as a utility cast.
    const damaging =
      (t?.amount ?? 0) > 0 ||
      median(perTop.map((a) => a?.amount ?? 0)) > 0 ||
      (t?.damage ?? 0) > 0 ||
      median(perTop.map((a) => a?.damage ?? 0)) > 0;
    if (damaging) continue;
    const castBy = [
      ...(t && t.casts > 0 ? [{ p: target, a: t }] : []),
      ...tops.flatMap((p, i) => {
        const a = perTop[i];
        return a && a.casts > 0 ? [{ p, a }] : [];
      }),
    ];
    const withAura = castBy.filter(({ p, a }) =>
      p.buffUptimes.some((b) => b.name === name || b.id === a.id),
    ).length;
    const selfBuff = castBy.length > 0 && withAura >= castBy.length * MAJORITY;
    const medianPerMin = median(tops.map((p, i) => perMin(p, perTop[i])));
    // The aura by name first (Fiery Brand's buff id differs from its
    // cast id), else by the cast id; 0 when the parse never had it.
    const uptime = (p: ParseProfile, a: ProfileAbility | undefined) =>
      (
        p.buffUptimes.find((b) => b.name === name) ??
        (a ? p.buffUptimes.find((b) => b.id === a.id) : undefined)
      )?.uptimePct ?? 0;
    const medianUptimePct = selfBuff
      ? median(tops.map((p, i) => uptime(p, perTop[i])))
      : null;
    const maintained =
      role === 'tank' && selfBuff && medianPerMin >= MAINTAINED_PER_MIN;
    const firstUses = perTop
      .map((a) => (a && a.casts > 0 ? a.castTimesMs[0] : undefined))
      .filter((v): v is number => v !== undefined);
    const offensive =
      role !== 'tank' &&
      medianUptimePct !== null &&
      medianUptimePct >= OFFENSIVE_SELF_BUFF_MIN_UPTIME_PCT &&
      firstUses.length > 0 &&
      median(firstUses) <= OPENER_WINDOW_MS;
    rows.push({
      name,
      targetCasts: t?.casts ?? 0,
      medianCasts: median(perTop.map((a) => a?.casts ?? 0)),
      targetPerMin: perMin(target, t),
      medianPerMin,
      usedByTops: casters.get(name) ?? 0,
      selfBuff,
      maintained,
      offensive,
      targetUptimePct: selfBuff ? uptime(target, t) : null,
      medianUptimePct,
    });
  }
  return rows.sort(
    (a, b) => b.usedByTops - a.usedByTops || a.name.localeCompare(b.name),
  );
}

function compareCooldowns(
  target: ParseProfile,
  tops: ParseProfile[],
  excluded: Set<string>,
  role: WclRole,
): ComparisonResult['cooldowns'] {
  const offensive: OffensiveCooldownRow[] = [];
  const utility: UtilityCooldownRow[] = [];
  const minutes = target.durationMs / 60_000;

  for (const cd of target.cooldowns) {
    if (excluded.has(cd.name)) continue;
    const targetUses = cd.useTimesMs;
    const topUses = tops.map((p) =>
      distinctUses(abilityByName(p, cd.name)?.castTimesMs ?? []),
    );
    let source = classifyCooldown(cd.name, cd.id, tops, role);
    // A tank's no-damage self-buff pressed on pull is as likely a
    // defensive as a burst cooldown, so tanks only score cooldowns that
    // deal damage (Dancing Rune Weapon); the rest are listed.
    if (role === 'tank' && source === 'buff') source = 'none';
    if (source === 'none') {
      utility.push({
        name: cd.name,
        targetUses: targetUses.length,
        medianUses: median(topUses.map((u) => u.length)),
      });
      continue;
    }

    const charges = cd.charges ?? 1;
    const estimated = cd.cooldownMs ?? estimateCooldownMs(topUses);
    const cooldownMs = estimated ?? median(tops.map((p) => p.durationMs));
    // No top used it twice: treat it as once per fight (potions).
    const possible =
      estimated === null
        ? Math.max(...topUses.map((u) => u.length))
        : possibleUses(target.durationMs, cooldownMs, charges);
    const missedUses = Math.max(0, possible - targetUses.length);
    const perUse = median(
      tops
        .map((p, i) => {
          const a = abilityByName(p, cd.name);
          const uses = topUses[i]!.length;
          return a && uses > 0 ? a.amount / uses : null;
        })
        .filter((v): v is number => v !== null),
    );
    const usedTops = topUses.filter((u) => u.length > 0);
    const topDrifts = usedTops
      .map((u) => driftMs(u, cooldownMs, charges))
      .filter((d): d is number => d !== null);

    offensive.push({
      name: cd.name,
      source,
      cooldownMs,
      charges,
      targetUses: targetUses.length,
      possibleUses: possible,
      missedUses,
      targetUsesPerMin: targetUses.length / minutes,
      medianUsesPerMin: median(
        topUses.map((u, i) => u.length / (tops[i]!.durationMs / 60_000)),
      ),
      targetFirstUseMs: targetUses[0] ?? null,
      medianFirstUseMs:
        usedTops.length > 0 ? median(usedTops.map((u) => u[0]!)) : null,
      targetDriftMs: driftMs(targetUses, cooldownMs, charges),
      medianDriftMs: topDrifts.length > 0 ? median(topDrifts) : null,
      estLoss:
        source === 'damage'
          ? (missedUses * perUse) / (target.durationMs / 1000)
          : null,
    });
  }
  return { offensive, utility };
}

/**
 * The cooldown's length: median over tops of each top's shortest gap
 * between uses. Tops rarely sit on a cooldown, so their shortest gap
 * is close to the real cooldown; the median shrugs off a rare reset.
 * Null when no top used it twice.
 */
function estimateCooldownMs(topUses: number[][]): number | null {
  const shortest = topUses
    .map((u) => {
      if (u.length < 2) return null;
      let min = Infinity;
      for (let i = 1; i < u.length; i++) min = Math.min(min, u[i]! - u[i - 1]!);
      return min;
    })
    .filter((v): v is number => v !== null);
  return shortest.length > 0 ? median(shortest) : null;
}

/**
 * Mean delay past the cooldown between consecutive uses. Null for a
 * charge cooldown: whether a gap is a delay depends on how many charges
 * were banked, which the cast times alone don't show (uses vs possible
 * uses still scores it).
 */
function driftMs(
  uses: number[],
  cooldownMs: number,
  charges = 1,
): number | null {
  if (charges > 1 || uses.length < 2) return null;
  let total = 0;
  for (let i = 1; i < uses.length; i++) {
    total += Math.max(0, uses[i]! - uses[i - 1]! - cooldownMs);
  }
  return total / (uses.length - 1);
}

/** Tops that had each buff name (a name with several aura ids counts once per top). */
function buffCounts(tops: ParseProfile[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const p of tops) {
    for (const name of new Set(p.buffUptimes.map((b) => b.name))) {
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  return counts;
}

function medianUptime(tops: ParseProfile[], name: string): number {
  return median(
    tops.map((p) => p.buffUptimes.find((b) => b.name === name)?.uptimePct ?? 0),
  );
}

/**
 * Uptimes of maintained buffs (see `BuffSource`). Two kinds of self-buff
 * are left to other tables:
 * - `notScored`: defensive and movement self-buffs (Sprint, Cloak of
 *   Shadows, Divine Protection, Unending Resolve), which the "Defensive
 *   and utility casts" table already lists with uptime, never scored.
 * - `cooldowns`: an offensive cooldown's own buff (Avenging Wrath,
 *   Kingsbane, Trueshot) stays as a row, but isn't flagged: its missed
 *   uses are scored in the Cooldowns table, and flagging the uptime too
 *   counted the same miss twice.
 */
function compareBuffs(
  target: ParseProfile,
  tops: ParseProfile[],
  excluded: Set<string>,
  ignored: Record<string, IgnoredBuffReason>,
  sources: Map<string, BuffSource>,
  notScored: Set<string>,
  cooldowns: Set<string>,
): BuffRow[] {
  const counts = buffCounts(tops);
  const rows: BuffRow[] = [];
  for (const [name, n] of counts) {
    if (n < tops.length * MAJORITY || excluded.has(name)) continue;
    if (Object.hasOwn(ignored, name) || notScored.has(name)) continue;
    if (sources.get(name) !== 'maintained') continue;
    const med = medianUptime(tops, name);
    const t = target.buffUptimes.find((b) => b.name === name)?.uptimePct ?? 0;
    const cooldown = cooldowns.has(name);
    rows.push({
      name,
      targetUptimePct: t,
      medianUptimePct: med,
      delta: t - med,
      flagged: !cooldown && med - t >= BUFF_FLAG_PP,
      ...(cooldown ? { cooldown: true as const } : {}),
    });
  }
  return rows.sort((a, b) => a.delta - b.delta);
}

/**
 * Buffs that aren't a button (talent, item and other procs and
 * passives) that most tops had, or that the target had and at least one
 * top had too (a proc only the target had says nothing about the gap).
 * Sorted by uptime vs the median, biggest shortfall first.
 */
function listProcBuffs(
  target: ParseProfile,
  tops: ParseProfile[],
  excluded: Set<string>,
  ignored: Record<string, IgnoredBuffReason>,
  sources: Map<string, BuffSource>,
): ProcBuffRow[] {
  const counts = buffCounts(tops);
  const names = new Set<string>();
  for (const b of target.buffUptimes) {
    if ((counts.get(b.name) ?? 0) > 0) names.add(b.name);
  }
  for (const [name, n] of counts) {
    if (n >= tops.length * MAJORITY) names.add(name);
  }
  const rows: ProcBuffRow[] = [];
  for (const name of names) {
    const source = sources.get(name);
    if (!source || source === 'maintained') continue;
    if (excluded.has(name) || Object.hasOwn(ignored, name)) continue;
    rows.push({
      name,
      source,
      targetUptimePct:
        target.buffUptimes.find((b) => b.name === name)?.uptimePct ?? 0,
      medianUptimePct: medianUptime(tops, name),
      usedByTops: counts.get(name) ?? 0,
    });
  }
  return rows.sort(
    (a, b) =>
      a.targetUptimePct -
        a.medianUptimePct -
        (b.targetUptimePct - b.medianUptimePct) || a.name.localeCompare(b.name),
  );
}

/**
 * DoT and debuff uptime on enemies against the same set. Medians are
 * over the tops whose debuffs loaded. Rows: debuffs most of those tops
 * applied, plus any the target applied that at least one top did too.
 * Scored (`maintained`/`applied`, see `classifyDebuffs`) rows use the
 * boss uptime when the boss was identified for the target and most tops:
 * a DoT on adds says nothing about keeping it on the boss. Channels are
 * left out; procs are listed.
 */
export function compareDebuffs(
  target: ParseProfile,
  tops: ParseProfile[],
  excluded: Set<string>,
  sources: Map<string, DebuffSource>,
  cooldowns: Set<string>,
  /** Non-damaging casts (taunts, grips, CC): their debuffs aren't scored. */
  notScored: Set<string> = new Set(),
): DebuffComparison {
  const withData = tops.filter((p) => p.debuffUptimes !== undefined);
  if (!target.debuffUptimes || withData.length === 0) {
    return {
      available: false,
      topsWithData: withData.length,
      bossIdentified: false,
      rows: [],
      procs: [],
    };
  }
  const bossKnown = (p: ParseProfile) =>
    (p.debuffUptimes ?? []).some((d) => d.bossUptimePct !== null);
  const bossIdentified =
    bossKnown(target) &&
    withData.filter(bossKnown).length >= withData.length * MAJORITY;
  const find = (p: ParseProfile, name: string) =>
    p.debuffUptimes?.find((d) => d.name === name);
  const allPct = (p: ParseProfile, name: string) =>
    find(p, name)?.uptimePct ?? 0;
  const bossPct = (p: ParseProfile, name: string) =>
    bossKnown(p) ? (find(p, name)?.bossUptimePct ?? 0) : null;

  const counts = new Map<string, number>();
  for (const p of withData) {
    for (const d of p.debuffUptimes ?? []) {
      counts.set(d.name, (counts.get(d.name) ?? 0) + 1);
    }
  }
  const names = new Set<string>();
  for (const [name, n] of counts) {
    if (n >= withData.length * MAJORITY) names.add(name);
  }
  for (const d of target.debuffUptimes) {
    if ((counts.get(d.name) ?? 0) > 0) names.add(d.name);
  }

  const rows: DebuffRow[] = [];
  const procs: ProcDebuffRow[] = [];
  for (const name of names) {
    if (excluded.has(name)) continue;
    const source = sources.get(name);
    if (!source || source === 'channel') continue;
    const usedByTops = counts.get(name) ?? 0;
    const targetAllPct = allPct(target, name);
    const medianAllPct = median(withData.map((p) => allPct(p, name)));
    if (source === 'maintained' || source === 'applied') {
      // Taunts, grips and roots, and short slows riding on a damaging
      // cast (Heart Strike, Charge, Thunder Clap at 0–3%), aren't
      // anything kept up.
      if (notScored.has(name)) continue;
      // Same bar as a scored buff: most tops have it.
      if (usedByTops < withData.length * MAJORITY) continue;
      if (
        targetAllPct < MIN_DEBUFF_UPTIME_PCT &&
        medianAllPct < MIN_DEBUFF_UPTIME_PCT
      ) {
        continue;
      }
      const topBoss = withData
        .map((p) => bossPct(p, name))
        .filter((v): v is number => v !== null);
      const t = bossIdentified ? (bossPct(target, name) ?? 0) : targetAllPct;
      const med = bossIdentified ? median(topBoss) : medianAllPct;
      const cooldown = cooldowns.has(name);
      rows.push({
        name,
        source,
        basis: bossIdentified ? 'boss' : 'all',
        targetUptimePct: t,
        medianUptimePct: med,
        targetAllPct,
        medianAllPct,
        delta: t - med,
        flagged: !cooldown && med - t >= BUFF_FLAG_PP,
        ...(cooldown ? { cooldown: true as const } : {}),
        usedByTops,
      });
      continue;
    }
    const topBoss = withData
      .map((p) => bossPct(p, name))
      .filter((v): v is number => v !== null);
    procs.push({
      name,
      source,
      targetAllPct,
      medianAllPct,
      targetBossPct: bossPct(target, name),
      medianBossPct: topBoss.length > 0 ? median(topBoss) : null,
      usedByTops,
    });
  }
  rows.sort((a, b) => a.delta - b.delta || a.name.localeCompare(b.name));
  procs.sort(
    (a, b) =>
      a.targetAllPct - a.medianAllPct - (b.targetAllPct - b.medianAllPct) ||
      a.name.localeCompare(b.name),
  );
  return {
    available: true,
    topsWithData: withData.length,
    bossIdentified,
    rows,
    procs,
  };
}

const MAX_HEALER_DAMAGE_ROWS = 6;

/**
 * Healer context and execution (plan 2.11). Context is what the raid
 * decides: healer count, damage taken, total healing. A raid that takes
 * less damage or runs more healers leaves less healing to do, so the HPS
 * gap is not the healer's by default. Execution is what the healer
 * decides: overheal, mana use, damage dealt (cast rates and cooldowns
 * are in the shared tables).
 */
export function compareHealer(
  target: ParseProfile,
  tops: ParseProfile[],
  filter: HealerComparison['filter'],
): HealerComparison {
  const secs = (p: ParseProfile) => p.durationMs / 1000;
  const raidOf = (p: ParseProfile) => p.healer?.raid ?? null;
  const withRaid = tops.filter((p) => raidOf(p) !== null);
  const tRaid = raidOf(target);
  const raidSpread = (f: (p: ParseProfile) => number): Spread | null =>
    tRaid && withRaid.length > 0 ? spread(f(target), withRaid.map(f)) : null;
  const share = (p: ParseProfile) => {
    const r = raidOf(p);
    return r && r.healing > 0 ? (p.healer!.effective / r.healing) * 100 : 0;
  };
  const medianRaidHps = median(
    withRaid.map((p) => raidOf(p)!.healing / secs(p)),
  );
  const healingSharePct = raidSpread(share);

  const overhealPct = (p: ParseProfile) => {
    const h = p.healer;
    return h && h.effective + h.overheal > 0
      ? (h.overheal / (h.effective + h.overheal)) * 100
      : 0;
  };
  const rawHps = (p: ParseProfile) =>
    p.healer ? (p.healer.effective + p.healer.overheal) / secs(p) : 0;
  const manaTops = tops.filter((p) => p.healer?.mana);
  const tMana = target.healer?.mana ?? null;
  const manaSpread = (
    f: (m: NonNullable<HealerProfile['mana']>) => number,
  ): Spread | null =>
    tMana && manaTops.length > 0
      ? spread(
          f(tMana),
          manaTops.map((p) => f(p.healer!.mana!)),
        )
      : null;

  const dmgPerSec = (p: ParseProfile, name: string) =>
    (p.healer?.damageAbilities.find((d) => d.name === name)?.amount ?? 0) /
    secs(p);
  const dmgUsers = new Map<string, number>();
  for (const p of tops) {
    for (const d of p.healer?.damageAbilities ?? []) {
      dmgUsers.set(d.name, (dmgUsers.get(d.name) ?? 0) + 1);
    }
  }
  const dmgNames = new Set([
    ...(target.healer?.damageAbilities ?? []).map((d) => d.name),
    ...[...dmgUsers]
      .filter(([, n]) => n >= tops.length * MAJORITY)
      .map(([k]) => k),
  ]);
  const cpm = (p: ParseProfile, name: string) =>
    abilityByName(p, name)?.cpm ?? 0;
  const damageAbilities = [...dmgNames]
    .map((name) => ({
      name,
      targetPerSec: dmgPerSec(target, name),
      medianPerSec: median(tops.map((p) => dmgPerSec(p, name))),
      targetCpm: cpm(target, name),
      medianCpm: median(tops.map((p) => cpm(p, name))),
      usedByTops: dmgUsers.get(name) ?? 0,
    }))
    .sort(
      (a, b) =>
        Math.max(b.targetPerSec, b.medianPerSec) -
        Math.max(a.targetPerSec, a.medianPerSec),
    )
    .slice(0, MAX_HEALER_DAMAGE_ROWS);

  return {
    filter,
    context: {
      healers: raidSpread((p) => raidOf(p)!.healers),
      topHealerCounts: withRaid.map((p) => raidOf(p)!.healers),
      damageTakenPerSec: raidSpread((p) => raidOf(p)!.damageTaken / secs(p)),
      raidHealingPerSec: raidSpread((p) => raidOf(p)!.healing / secs(p)),
      healingSharePct,
      hpsAtMedianRaidVolume:
        healingSharePct && withRaid.length > 0
          ? (healingSharePct.target / 100) * medianRaidHps
          : null,
    },
    execution: {
      overhealPct: spread(overhealPct(target), tops.map(overhealPct)),
      rawHps: spread(rawHps(target), tops.map(rawHps)),
      manaEndPct: manaSpread((m) => m.endPct),
      manaMinPct: manaSpread((m) => m.minPct),
      manaSpentPctPerMin: manaSpread((m) => m.spentPctPerMin),
      manaTops: manaTops.length,
      damagePerSec: spread(
        target.healer?.damagePerSec ?? 0,
        tops.map((p) => p.healer?.damagePerSec ?? 0),
      ),
      damageAbilities,
    },
  };
}

function listItemEffects(
  target: ParseProfile,
  tops: ParseProfile[],
  names: string[],
): ItemEffectRow[] {
  const perSecond = (p: ParseProfile, name: string) =>
    (abilityByName(p, name)?.amount ?? 0) / (p.durationMs / 1000);
  return names
    .map((name) => ({
      name,
      targetAmount: perSecond(target, name),
      medianAmount: median(tops.map((p) => perSecond(p, name))),
      usedByTops: tops.filter((p) => (abilityByName(p, name)?.amount ?? 0) > 0)
        .length,
    }))
    .filter((r) => r.targetAmount > 0 || r.usedByTops > 0)
    .sort((a, b) => b.medianAmount - a.medianAmount);
}

/** Ignored buffs the target had or most tops had, for the "not scored" list. */
function listIgnoredBuffs(
  target: ParseProfile,
  tops: ParseProfile[],
  ignored: Record<string, IgnoredBuffReason>,
): IgnoredBuffRow[] {
  const counts = buffCounts(tops);
  const names = new Set<string>();
  for (const b of target.buffUptimes) names.add(b.name);
  for (const [name, n] of counts) {
    if (n >= tops.length * MAJORITY) names.add(name);
  }
  const rows: IgnoredBuffRow[] = [];
  for (const name of names) {
    if (!Object.hasOwn(ignored, name)) continue;
    rows.push({
      name,
      ...ignored[name]!,
      targetUptimePct:
        target.buffUptimes.find((b) => b.name === name)?.uptimePct ?? 0,
      medianUptimePct: medianUptime(tops, name),
    });
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

function nonHeroTalents(p: ParseProfile): ProfileTalent[] | null {
  return p.talents ? p.talents.filter((t) => !t.heroTree) : null;
}

// By name: the same talent can carry different entry ids across
// builds (e.g. a node shared between specs), which would list it as
// both missing and extra.
function talentKey(t: ProfileTalent): string {
  return t.name ?? `talent ${t.id}`;
}

/**
 * Abilities most tops used (cast or got damage from) that are named after
 * a class talent the target didn't take, and the target never used:
 * Vaihalla's Odyn's Fury (6/10 Mountain Thane tops, a talent 60% of them
 * took) read "never cast" with ~6.4k "lost". It's a talent pick, so it
 * moves to the Talents section. Needs the target's talents
 * (CombatantInfo); without them nothing moves.
 */
export function untalentedAbilities(
  target: ParseProfile,
  tops: ParseProfile[],
  classTalents: ReadonlySet<string>,
): TrinketAbility[] {
  if (!target.talents) return [];
  const has = new Set(target.talents.map((t) => t.name).filter(Boolean));
  const used = (a: ProfileAbility) => a.casts > 0 || a.amount > 0;
  const targetUsed = new Set(target.abilities.filter(used).map((a) => a.name));
  const users = new Map<string, number>();
  for (const p of tops) {
    for (const a of p.abilities) {
      if (used(a)) users.set(a.name, (users.get(a.name) ?? 0) + 1);
    }
  }
  const out: TrinketAbility[] = [];
  for (const [name, n] of users) {
    if (n < tops.length * MAJORITY || targetUsed.has(name)) continue;
    if (!classTalents.has(name) || has.has(name)) continue;
    out.push({ name, usedByTops: n });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function compareTalents(
  target: ParseProfile,
  tops: ParseProfile[],
): Omit<ComparisonResult['talents'], 'untalentedAbilities'> {
  const targetTalents = nonHeroTalents(target);
  const topTalents = tops
    .map(nonHeroTalents)
    .filter((t): t is ProfileTalent[] => t !== null);
  const running = target.talents
    ? [...new Set(target.talents.map(talentKey))].sort()
    : null;
  const targetNonHero = targetTalents
    ? new Set(targetTalents.map(talentKey)).size
    : null;
  if (!targetTalents || topTalents.length === 0) {
    return {
      sampleSize: topTalents.length,
      missing: [],
      extra: [],
      running,
      missingButUsed: [],
      targetNonHero,
    };
  }
  const counts = new Map<string, number>();
  for (const talents of topTalents) {
    for (const name of new Set(talents.map(talentKey))) {
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  const pct = (name: string) =>
    ((counts.get(name) ?? 0) / topTalents.length) * 100;
  const has = new Set(targetTalents.map(talentKey));
  const missing: TalentDiff[] = [];
  for (const [name] of counts) {
    if (!has.has(name) && pct(name) >= TALENT_AGREEMENT * 100) {
      missing.push({ name, topsPct: pct(name) });
    }
  }
  const extra: TalentDiff[] = [...has]
    .filter((name) => pct(name) <= (1 - TALENT_AGREEMENT) * 100)
    .map((name) => ({ name, topsPct: pct(name) }));
  const byPct = (a: TalentDiff, b: TalentDiff) =>
    b.topsPct - a.topsPct || a.name.localeCompare(b.name);
  // A talent node the target didn't take, but whose ability or aura is in
  // the target's own log: Celna has no "Shadowfiend" node, yet her log has
  // Shadowfiend damage and a Shadowfiend buff. Saying she lacks it is
  // wrong, so it is kept out of `missing`.
  const used = new Set([
    ...target.abilities
      .filter((a) => a.casts > 0 || a.amount > 0)
      .map((a) => a.name),
    ...target.buffUptimes.filter((b) => b.uptimePct > 0).map((b) => b.name),
  ]);
  return {
    sampleSize: topTalents.length,
    missing: missing.filter((d) => !used.has(d.name)).sort(byPct),
    extra: extra.sort((a, b) => a.topsPct - b.topsPct),
    running,
    missingButUsed: missing.filter((d) => used.has(d.name)).sort(byPct),
    targetNonHero,
  };
}

const SECONDARIES = ['crit', 'haste', 'mastery', 'vers'] as const;

function compareGear(
  target: ParseProfile,
  tops: ParseProfile[],
): Omit<
  ComparisonResult['gear'],
  'missingTrinketAbilities' | 'itemEffects' | 'sets' | 'itemDataAvailable'
> {
  const ilvls = tops
    .map((p) => p.itemLevel)
    .filter((v): v is number => v !== undefined);
  const withStats = tops.filter((p) => p.stats);
  const ts = target.stats;
  const share = (s: NonNullable<ParseProfile['stats']>, k: string) => {
    const total = s.crit + s.haste + s.mastery + s.vers;
    return total > 0 ? (s[k as (typeof SECONDARIES)[number]] / total) * 100 : 0;
  };
  return {
    itemLevel:
      target.itemLevel !== undefined && ilvls.length > 0
        ? spread(target.itemLevel, ilvls)
        : null,
    primary:
      ts && withStats.length > 0
        ? spread(
            ts.primary,
            withStats.map((p) => p.stats!.primary),
          )
        : null,
    secondaries:
      ts && withStats.length > 0
        ? SECONDARIES.map((stat) => ({
            stat,
            target: ts[stat],
            median: median(withStats.map((p) => p.stats![stat])),
            targetSharePct: share(ts, stat),
            medianSharePct: median(withStats.map((p) => share(p.stats!, stat))),
          }))
        : [],
  };
}

function buildChoiceResult(
  input: CompareInput,
  excludedSeen: Array<{ name: string; heroTree: string }>,
): BuildChoiceResult {
  const entries = input.buildChoice;
  const byTree = new Map<string, BuildChoiceEntry[]>();
  let unknownTree = 0;
  for (const e of entries) {
    if (e.heroTree === null) {
      unknownTree++;
      continue;
    }
    byTree.set(e.heroTree, [...(byTree.get(e.heroTree) ?? []), e]);
  }
  const trees: HeroTreeSplit[] = [...byTree.entries()]
    .map(([heroTree, list]) => ({
      heroTree,
      count: list.length,
      medianAmount: median(list.map((e) => e.amount)),
      inferred: list.filter((e) => e.heroTreeInferred).length,
    }))
    .sort((a, b) => b.count - a.count || b.medianAmount - a.medianAmount);

  const overallMedianAmount = median(entries.map((e) => e.amount));
  const targetTree = input.target.heroTree;
  const own = trees.find((t) => t.heroTree === targetTree);
  const best = trees.reduce<HeroTreeSplit | null>(
    (acc, t) => (acc === null || t.medianAmount > acc.medianAmount ? t : acc),
    null,
  );
  const setMedian = median(input.tops.map((p) => p.amount));
  return {
    sampleSize: entries.length,
    targetTree,
    trees,
    unknownTree,
    overallMedianAmount,
    targetTreeVsBestPct:
      own && best && best.medianAmount > 0
        ? ((own.medianAmount - best.medianAmount) / best.medianAmount) * 100
        : null,
    sameTreeSetVsOverallPct:
      input.setKind === 'same-tree' && overallMedianAmount > 0
        ? ((setMedian - overallMedianAmount) / overallMedianAmount) * 100
        : null,
    excludedAbilities: excludedSeen,
  };
}

function fmtClock(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}
