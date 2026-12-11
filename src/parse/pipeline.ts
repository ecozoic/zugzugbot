import type {
  CharacterRanking,
  ReportFight,
} from '../apis/warcraftlogs/index.js';
import type { SpecEntry } from '../sync/wcl/specs.js';
import type { TalentIndex } from '../sync/wcl/talent-index.js';
import type { BuildChoiceEntry, ScanInfo, SetKind } from './compare.js';
import {
  loadDebuffs,
  loadFightPlayers,
  loadParseData,
  loadRaidContext,
  loadRankings,
  loadReportMeta,
  loadZoneBrackets,
  type LoadRankingsArgs,
  type WclFetchContext,
} from './fetch.js';
import {
  classifyRankingTree,
  heroTreeKey,
  specHeroTrees,
  type RankingTree,
} from './hero-tree.js';
import {
  alignPetNames,
  applyCooldowns,
  buildProfile,
  detectCooldowns,
  type ParseProfile,
  type RaidContext,
  type RawDebuffData,
} from './profile.js';
import {
  findPlayer,
  findRankedActor,
  isAnonymizedReport,
  itemLevelBracket,
  resolveSpec,
  selectFight,
} from './resolve.js';
import type { ReportUrl } from './url.js';

export interface LoadedParse {
  profile: ParseProfile;
  combatantInfoMissing: boolean;
}

export interface LoadedTop extends LoadedParse {
  ranking: CharacterRanking;
  /** Overall rank (1-based) on the rankings. */
  rank: number;
}

export interface SkippedTop {
  ranking: CharacterRanking;
  reason: string;
}

export interface ComparisonSet {
  spec: SpecEntry;
  fight: ReportFight;
  target: LoadedParse;
  /** The execution comparison set (same hero tree unless `setKind` is mixed). */
  tops: LoadedTop[];
  setKind: SetKind;
  /** Why the set is mixed, or that a same-tree set is a small sample. */
  setNote?: string;
  scan: ScanInfo;
  /** Overall top N with hero trees, for the build-choice section. */
  buildChoice: BuildChoiceEntry[];
  skipped: SkippedTop[];
  /** Set when comparing within the target's item-level bracket. */
  bracket?: number;
  /** Healers only: the same-healer-count rankings filter and whether it was used. */
  healerFilter?: HealerFilterInfo;
  warnings: string[];
}

export interface HealerFilterInfo {
  /** e.g. `heal.3`. */
  filter: string;
  /** False when it left fewer than MIN_HEALER_FILTERED_SET parses and the set fell back to all healer counts. */
  applied: boolean;
  /** Same-tree parses loaded with the filter. */
  found: number;
}

/** Fewest same-tree parses with the same healer count before falling back. */
export const MIN_HEALER_FILTERED_SET = 3;

export interface LoadComparisonSetArgs {
  report: ReportUrl;
  player: string;
  top: number;
  ilvlBracket: boolean;
  /** Max rankings pages (100 rows each) walked looking for same-tree parses. */
  pageCap: number;
  talentIndex?: TalentIndex;
  /** Progress lines for the CLI. */
  log?: (message: string) => void;
  /** Coarse stages for `/zzparse`'s progress message. */
  onProgress?: (progress: ParseProgress) => void;
}

/**
 * Run stages, in order. `finding-tops` repeats as parses load
 * (`loaded` of `wanted`); the last two come from `runParseAnalysis`.
 */
export type ParseProgress =
  | { stage: 'fetching-log' }
  | {
      stage: 'finding-tops';
      player: string;
      className: string;
      specName: string;
      heroTree: string | null;
      bossName: string;
      difficulty: number;
      loaded: number;
      wanted: number;
    }
  | { stage: 'game-data' }
  | { stage: 'analyzing'; model: string };

/**
 * Execution is compared like with like: any same-tree parse found
 * within the page cap beats a mixed set (plan 2.5a). Fewer than `top`
 * is flagged as a small sample instead.
 */
export const MIN_SAME_TREE = 1;
export const DEFAULT_PAGE_CAP = 10;
const RANKINGS_PAGE_SIZE = 100;

interface RankedRow {
  ranking: CharacterRanking;
  rank: number;
  tree: RankingTree;
}

/**
 * URL + player → target profile, an execution set of the best parses on
 * the target's hero tree, and the overall top N's hero-tree split.
 *
 * Rankings pages carry each row's talents inline, so hero trees are read
 * straight off the page (see `classifyRankingTree`); pages are walked
 * until N same-tree parses are loaded or the page cap is hit. Only the
 * kept parses get the full per-parse load. Parses that fail to load
 * (private report, player not found) are reported in `skipped` and the
 * walk moves on to the next one.
 */
export async function loadComparisonSet(
  ctx: WclFetchContext,
  args: LoadComparisonSetArgs,
): Promise<ComparisonSet> {
  const log = args.log ?? (() => undefined);
  const onProgress = args.onProgress ?? (() => undefined);
  const { code } = args.report;
  const { pageCap, talentIndex } = args;

  onProgress({ stage: 'fetching-log' });
  const meta = await loadReportMeta(ctx, code);
  const { fight, warnings } = selectFight(meta.fights, args.report.fightId);
  const players = await loadFightPlayers(ctx, code, fight.id);
  const player = findPlayer(players, args.player);
  const spec = resolveSpec(player);
  if (fight.difficulty === null) {
    throw new Error(`Fight ${fight.id} has no difficulty`);
  }

  const targetRaw = {
    ...(await loadParseData(ctx, {
      code,
      fight,
      sourceId: player.id,
      metric: spec.metric,
    })),
    debuffs: await loadDebuffsOrNull(ctx, code, fight, player.id, warnings),
    ...(spec.metric === 'hps'
      ? { raid: await loadRaidContextOrNull(ctx, code, fight, warnings) }
      : {}),
  };
  const targetProfile = buildProfile(
    {
      player: player.name,
      reportCode: code,
      fightId: fight.id,
      fightStartMs: fight.startTime,
      fightEndMs: fight.endTime,
    },
    targetRaw,
    talentIndex,
  );
  const targetTree = targetProfile.heroTree;
  const treeKey = heroTreeKey(targetRaw.combatantInfo, targetTree, talentIndex);
  const specTrees = talentIndex
    ? specHeroTrees(talentIndex, spec.classSlug, spec.specSlug)
    : [];
  log(
    `Target: ${player.name} (${spec.specName} ${spec.className}, ${targetTree ?? 'unknown hero tree'}) on ${fight.name}, fight ${fight.id}, difficulty ${fight.difficulty}`,
  );
  const difficulty = fight.difficulty;
  const topsProgress = (loaded: number) =>
    onProgress({
      stage: 'finding-tops',
      player: player.name,
      className: spec.className,
      specName: spec.specName,
      heroTree: targetTree,
      bossName: fight.name,
      difficulty,
      loaded,
      wanted: args.top,
    });
  topsProgress(0);

  let bracket: number | undefined;
  if (args.ilvlBracket) {
    const ilvl = targetProfile.itemLevel ?? player.maxItemLevel;
    if (ilvl === undefined) {
      throw new Error(
        `--ilvl-bracket needs the target's item level, but WCL has none for ${player.name}`,
      );
    }
    const brackets = await loadZoneBrackets(ctx, fight.encounterID);
    bracket = itemLevelBracket(brackets, ilvl);
    log(`Item-level bracket ${bracket} (ilvl ${ilvl})`);
  }

  const rankingsArgs: LoadRankingsArgs = {
    encounterId: fight.encounterID,
    difficulty: fight.difficulty,
    className: spec.className,
    specName: spec.specName,
    metric: spec.metric,
    ...(bracket !== undefined ? { bracket } : {}),
  };
  const isTarget = (r: CharacterRanking) =>
    r.report.code === code &&
    r.report.fightID === fight.id &&
    r.name.toLowerCase() === player.name.toLowerCase();

  const walk = async (filter?: string): Promise<RankingsWalk> => {
    const w: RankingsWalk = {
      buildChoice: [],
      sameTree: [],
      skipped: [],
      pagesScanned: 0,
      rowsScanned: 0,
      sameTreeFound: 0,
    };
    const filterArgs = filter !== undefined ? { filter } : {};
    for (let page = 1; page <= pageCap; page++) {
      const rows = await loadRankings(ctx, {
        ...rankingsArgs,
        ...filterArgs,
        page,
      });
      w.pagesScanned++;
      let onPage = 0;
      for (let i = 0; i < rows.length; i++) {
        const ranking = rows[i]!;
        if (!ranking?.report?.code || isTarget(ranking)) continue;
        const rank = (page - 1) * RANKINGS_PAGE_SIZE + i + 1;
        w.rowsScanned++;
        const tree = classifyRankingTree(ranking.talents, treeKey, specTrees);
        if (w.buildChoice.length < args.top) {
          w.buildChoice.push({ ranking, rank, tree });
        }
        if (treeKey === null || tree.heroTree !== targetTree) continue;
        w.sameTreeFound++;
        onPage++;
        if (w.sameTree.length >= args.top) continue;
        try {
          w.sameTree.push(
            await loadTop(ctx, ranking, rank, spec, talentIndex, warnings),
          );
          log(
            `  #${rank} ${ranking.name} ${Math.round(ranking.amount)} -> kept`,
          );
          topsProgress(w.sameTree.length);
        } catch (err) {
          if (isRateLimitError(err)) throw err;
          const reason = (err as Error).message;
          log(`  #${rank} ${ranking.name} skipped: ${reason}`);
          w.skipped.push({ ranking, reason });
        }
      }
      log(
        `Rankings page ${page}/${pageCap}${filter ? ` (${filter})` : ''}: ${rows.length} rows, ${onPage} ${targetTree ?? '?'}`,
      );
      // Without a target tree only page 1 (the build-choice sample) is useful.
      if (treeKey === null || w.sameTree.length >= args.top) break;
      if (rows.length < RANKINGS_PAGE_SIZE) break;
    }
    return w;
  };

  // Healers: compare against raids with the same healer count first
  // (`heal.<n>`), since fewer healers means more healing each. Falls back
  // to the unfiltered rankings when that leaves too few same-tree parses.
  let healerFilter: HealerFilterInfo | undefined;
  let w: RankingsWalk;
  if (spec.role === 'healer' && targetRaw.raid && targetRaw.raid.healers > 0) {
    const filter = `heal.${targetRaw.raid.healers}`;
    const filtered = await walk(filter);
    if (filtered.sameTree.length >= MIN_HEALER_FILTERED_SET) {
      w = filtered;
      healerFilter = { filter, applied: true, found: filtered.sameTree.length };
    } else {
      log(
        `Only ${filtered.sameTree.length} same-tree parse(s) with ${filter}; falling back to all healer counts`,
      );
      w = await walk();
      w.skipped.unshift(...filtered.skipped);
      healerFilter = {
        filter,
        applied: false,
        found: filtered.sameTree.length,
      };
    }
  } else {
    w = await walk();
  }
  const { buildChoice, sameTree, skipped } = w;
  const { pagesScanned, rowsScanned, sameTreeFound } = w;

  let tops: LoadedTop[];
  let setKind: SetKind;
  let setNote: string | undefined;
  const scanned = `the top ${rowsScanned} ranked parses (${pagesScanned} page(s), cap ${pageCap})`;
  if (treeKey !== null && sameTree.length >= MIN_SAME_TREE) {
    tops = sameTree;
    setKind = 'same-tree';
    if (sameTree.length < args.top) {
      setNote = `Small sample (${sameTree.length} parse(s)): only ${sameTree.length} ${targetTree} parse(s) loaded from ${scanned}. Medians over so few parses are noisy; raise --page-cap to look further down the rankings.`;
      warnings.push(setNote);
    }
  } else {
    setKind = 'mixed';
    setNote =
      treeKey === null
        ? 'Target hero tree unknown (no CombatantInfo); comparing against the overall top parses.'
        : `No ${targetTree} parse could be loaded from ${scanned}; comparing against the overall top parses (mixed). Tree-exclusive abilities are left out, but rotation differences between trees remain.`;
    warnings.push(setNote);
    tops = [...sameTree];
    const have = new Set(tops.map((t) => rankingKey(t.ranking)));
    for (const row of buildChoice) {
      if (tops.length >= args.top) break;
      if (have.has(rankingKey(row.ranking))) continue;
      try {
        tops.push(
          await loadTop(
            ctx,
            row.ranking,
            row.rank,
            spec,
            talentIndex,
            warnings,
          ),
        );
        topsProgress(tops.length);
      } catch (err) {
        if (isRateLimitError(err)) throw err;
        skipped.push({ ranking: row.ranking, reason: (err as Error).message });
      }
    }
  }

  // One name for each player's own pet across the set (see alignPetNames).
  const [alignedTarget, ...alignedTops] = alignPetNames([
    targetProfile,
    ...tops.map((t) => t.profile),
  ]);
  tops = tops.map((t, i) => ({ ...t, profile: alignedTops[i]! }));
  const cooldowns = detectCooldowns(
    tops.length > 0 ? tops.map((t) => t.profile) : [alignedTarget!],
  );
  return {
    spec,
    fight,
    target: {
      profile: applyCooldowns(alignedTarget!, cooldowns),
      combatantInfoMissing: targetRaw.combatantInfo === null,
    },
    tops: tops.map((t) => ({
      ...t,
      profile: applyCooldowns(t.profile, cooldowns),
    })),
    setKind,
    ...(setNote !== undefined ? { setNote } : {}),
    scan: {
      pagesScanned,
      pageCap,
      rowsScanned,
      sameTreeFound,
      keptRanks: tops.map((t) => t.rank),
    },
    buildChoice: buildChoice.map((row) => ({
      player: row.ranking.name,
      amount: row.ranking.amount,
      heroTree: row.tree.heroTree,
      heroTreeInferred: row.tree.inferred,
    })),
    skipped,
    ...(bracket !== undefined ? { bracket } : {}),
    ...(healerFilter !== undefined ? { healerFilter } : {}),
    warnings,
  };
}

interface RankingsWalk {
  buildChoice: RankedRow[];
  sameTree: LoadedTop[];
  skipped: SkippedTop[];
  pagesScanned: number;
  rowsScanned: number;
  sameTreeFound: number;
}

function rankingKey(r: CharacterRanking): string {
  return `${r.report.code}#${r.report.fightID}:${r.name}`;
}

/**
 * A 429 (after the client's one retry) ends the run: skipping the parse
 * and walking on would only fire more rate-limited requests.
 */
export function isRateLimitError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /\b429\b|rate-limited/i.test(message);
}

/**
 * Debuff tables are an extra, optional view: a failed load leaves the
 * profile without debuffs (and a warning) rather than dropping the
 * parse. Rate limits still stop the run.
 */
async function loadDebuffsOrNull(
  ctx: WclFetchContext,
  code: string,
  fight: ReportFight,
  sourceId: number,
  warnings: string[],
): Promise<RawDebuffData | null> {
  try {
    return await loadDebuffs(ctx, { code, fight, sourceId });
  } catch (err) {
    if (isRateLimitError(err)) throw err;
    warnings.push(
      `Debuffs for ${code}#${fight.id} (actor ${sourceId}) unavailable: ${(err as Error).message}`,
    );
    return null;
  }
}

/** Healer context, optional like debuffs: a failed load leaves it null. */
async function loadRaidContextOrNull(
  ctx: WclFetchContext,
  code: string,
  fight: ReportFight,
  warnings: string[],
): Promise<RaidContext | null> {
  try {
    return await loadRaidContext(ctx, code, fight);
  } catch (err) {
    if (isRateLimitError(err)) throw err;
    warnings.push(
      `Raid context for ${code}#${fight.id} unavailable: ${(err as Error).message}`,
    );
    return null;
  }
}

async function loadTop(
  ctx: WclFetchContext,
  ranking: CharacterRanking,
  rank: number,
  spec: SpecEntry,
  talentIndex: TalentIndex | undefined,
  warnings: string[],
): Promise<LoadedTop> {
  const { code, fightID } = ranking.report;
  if (isAnonymizedReport(code)) {
    throw new Error('anonymized report, player names hidden');
  }
  const meta = await loadReportMeta(ctx, code);
  const fight = meta.fights.find((f) => f.id === fightID);
  if (!fight) throw new Error(`fight ${fightID} not in report ${code}`);
  const actor = findRankedActor(meta.actors, fight, ranking);
  if (!actor) throw new Error(`${ranking.name} not in report ${code} actors`);
  const raw = {
    ...(await loadParseData(ctx, {
      code,
      fight,
      sourceId: actor.id,
      metric: spec.metric,
    })),
    debuffs: await loadDebuffsOrNull(ctx, code, fight, actor.id, warnings),
    ...(spec.metric === 'hps'
      ? { raid: await loadRaidContextOrNull(ctx, code, fight, warnings) }
      : {}),
  };
  const profile = buildProfile(
    {
      player: ranking.name,
      reportCode: code,
      fightId: fight.id,
      fightStartMs: fight.startTime,
      fightEndMs: fight.endTime,
    },
    raw,
    talentIndex,
  );
  return {
    ranking,
    rank,
    profile,
    combatantInfoMissing: raw.combatantInfo === null,
  };
}
