import type {
  CharacterRanking,
  ReportActor,
  ReportFight,
} from '../apis/warcraftlogs/index.js';
import { extractLoadout } from '../sync/wcl/loadouts.js';
import type { SpecEntry } from '../sync/wcl/specs.js';
import {
  lookupTalentByNode,
  type TalentIndex,
} from '../sync/wcl/talent-index.js';
import type { BuildChoiceEntry, SetKind } from './compare.js';
import {
  loadCombatantInfo,
  loadFightPlayers,
  loadParseData,
  loadRankings,
  loadReportMeta,
  loadZoneBrackets,
  type LoadRankingsArgs,
  type WclFetchContext,
} from './fetch.js';
import {
  applyCooldowns,
  buildProfile,
  detectCooldowns,
  detectHeroTree,
  type ParseProfile,
} from './profile.js';
import {
  findPlayer,
  findRankedActor,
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
  scan: { scanned: number; sameTreeFound: number; scanCap: number };
  /** Overall top N with hero trees, for the build-choice section. */
  buildChoice: BuildChoiceEntry[];
  skipped: SkippedTop[];
  /** Set when comparing within the target's item-level bracket. */
  bracket?: number;
  warnings: string[];
}

export interface LoadComparisonSetArgs {
  report: ReportUrl;
  player: string;
  top: number;
  ilvlBracket: boolean;
  /** Max ranked parses whose hero tree is checked while looking for same-tree parses. */
  scanCap: number;
  talentIndex?: TalentIndex;
  /** Progress lines for the CLI. */
  log?: (message: string) => void;
}

/** Below this many same-tree parses, execution falls back to a mixed set (plan 2.5a). */
export const MIN_SAME_TREE = 5;
const RANKINGS_PAGE_SIZE = 100;

interface Candidate {
  ranking: CharacterRanking;
  fight: ReportFight;
  actor: ReportActor;
  heroTree: string | null;
  heroTalents: string[];
}

/**
 * URL + player → target profile, an execution set of top parses on the
 * target's hero tree, and the overall top N's hero-tree split.
 *
 * Ranked parses are walked best-first. Each one's hero tree is read
 * from CombatantInfo alone (cheap, cached); only parses that end up in
 * the execution set get the full per-parse load. Parses that fail to
 * load (private report, player not found) are reported in `skipped`.
 */
export async function loadComparisonSet(
  ctx: WclFetchContext,
  args: LoadComparisonSetArgs,
): Promise<ComparisonSet> {
  const log = args.log ?? (() => undefined);
  const { code } = args.report;
  const scanCap = args.scanCap;

  const meta = await loadReportMeta(ctx, code);
  const { fight, warnings } = selectFight(meta.fights, args.report.fightId);
  const players = await loadFightPlayers(ctx, code, fight.id);
  const player = findPlayer(players, args.player);
  const spec = resolveSpec(player);
  if (fight.difficulty === null) {
    throw new Error(`Fight ${fight.id} has no difficulty`);
  }

  const targetRaw = await loadParseData(ctx, {
    code,
    fight,
    sourceId: player.id,
    metric: spec.metric,
  });
  const targetProfile = buildProfile(
    {
      player: player.name,
      reportCode: code,
      fightId: fight.id,
      fightStartMs: fight.startTime,
      fightEndMs: fight.endTime,
    },
    targetRaw,
    args.talentIndex,
  );
  const targetTree = targetProfile.heroTree;
  log(
    `Target: ${player.name} (${spec.specName} ${spec.className}, ${targetTree ?? 'unknown hero tree'}) on ${fight.name}, fight ${fight.id}, difficulty ${fight.difficulty}`,
  );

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

  const rankingAt = rankingWalker(
    ctx,
    {
      encounterId: fight.encounterID,
      difficulty: fight.difficulty,
      className: spec.className,
      specName: spec.specName,
      metric: spec.metric,
      ...(bracket !== undefined ? { bracket } : {}),
    },
    (r) =>
      !(
        r.report.code === code &&
        r.report.fightID === fight.id &&
        r.name.toLowerCase() === player.name.toLowerCase()
      ),
  );

  const buildChoice: Candidate[] = [];
  const sameTree: LoadedTop[] = [];
  const skipped: SkippedTop[] = [];
  let scanned = 0;
  const done = () =>
    buildChoice.length >= args.top &&
    (targetTree === null || sameTree.length >= args.top);

  while (!done() && scanned < scanCap) {
    const ranking = await rankingAt(scanned);
    if (!ranking) break;
    scanned++;
    const label = `[${scanned}/${scanCap}] ${ranking.name} ${Math.round(ranking.amount)} (${ranking.report.code}#${ranking.report.fightID})`;
    let candidate: Candidate;
    try {
      candidate = await loadCandidate(ctx, ranking, args.talentIndex);
    } catch (err) {
      const reason = (err as Error).message;
      log(`${label} skipped: ${reason}`);
      skipped.push({ ranking, reason });
      continue;
    }
    if (buildChoice.length < args.top) buildChoice.push(candidate);
    const keep =
      targetTree !== null &&
      candidate.heroTree === targetTree &&
      sameTree.length < args.top;
    log(`${label} ${candidate.heroTree ?? '?'}${keep ? ' -> kept' : ''}`);
    if (keep) {
      try {
        sameTree.push(await loadTop(ctx, candidate, spec, args.talentIndex));
      } catch (err) {
        skipped.push({ ranking, reason: (err as Error).message });
      }
    }
  }

  let tops: LoadedTop[];
  let setKind: SetKind;
  let setNote: string | undefined;
  if (targetTree !== null && sameTree.length >= MIN_SAME_TREE) {
    tops = sameTree;
    setKind = 'same-tree';
    if (sameTree.length < args.top) {
      setNote = `Small sample (${sameTree.length} parses): only ${sameTree.length} ${targetTree} parses in the top ${scanned} scanned (scan cap ${scanCap}).`;
      warnings.push(setNote);
    }
  } else {
    setKind = 'mixed';
    setNote =
      targetTree === null
        ? 'Target hero tree unknown (no CombatantInfo); comparing against the overall top parses.'
        : `Only ${sameTree.length} ${targetTree} parse(s) in the top ${scanned} scanned (need ${MIN_SAME_TREE}); comparing against a mixed set. Tree-exclusive abilities are left out, but rotation differences between trees remain.`;
    warnings.push(setNote);
    tops = [...sameTree];
    const have = new Set(tops.map((t) => rankingKey(t.ranking)));
    for (const c of buildChoice) {
      if (tops.length >= args.top) break;
      if (have.has(rankingKey(c.ranking))) continue;
      try {
        tops.push(await loadTop(ctx, c, spec, args.talentIndex));
      } catch (err) {
        skipped.push({ ranking: c.ranking, reason: (err as Error).message });
      }
    }
  }

  const cooldowns = detectCooldowns(
    tops.length > 0 ? tops.map((t) => t.profile) : [targetProfile],
  );
  return {
    spec,
    fight,
    target: {
      profile: applyCooldowns(targetProfile, cooldowns),
      combatantInfoMissing: targetRaw.combatantInfo === null,
    },
    tops: tops.map((t) => ({
      ...t,
      profile: applyCooldowns(t.profile, cooldowns),
    })),
    setKind,
    ...(setNote !== undefined ? { setNote } : {}),
    scan: { scanned, sameTreeFound: sameTree.length, scanCap },
    buildChoice: buildChoice.map((c) => ({
      player: c.ranking.name,
      amount: c.ranking.amount,
      heroTree: c.heroTree,
      heroTalents: c.heroTalents,
    })),
    skipped,
    ...(bracket !== undefined ? { bracket } : {}),
    warnings,
  };
}

function rankingKey(r: CharacterRanking): string {
  return `${r.report.code}#${r.report.fightID}:${r.name}`;
}

/** Index → ranking (best first), fetching further pages only when needed. */
function rankingWalker(
  ctx: WclFetchContext,
  args: LoadRankingsArgs,
  include: (r: CharacterRanking) => boolean,
): (i: number) => Promise<CharacterRanking | undefined> {
  const seen: CharacterRanking[] = [];
  let page = 0;
  let exhausted = false;
  return async (i) => {
    while (seen.length <= i && !exhausted) {
      page++;
      const rows = await loadRankings(ctx, { ...args, page });
      seen.push(...rows.filter((r) => r?.report?.code).filter(include));
      if (rows.length < RANKINGS_PAGE_SIZE) exhausted = true;
    }
    return seen[i];
  };
}

async function loadCandidate(
  ctx: WclFetchContext,
  ranking: CharacterRanking,
  talentIndex: TalentIndex | undefined,
): Promise<Candidate> {
  const { code, fightID } = ranking.report;
  const meta = await loadReportMeta(ctx, code);
  const fight = meta.fights.find((f) => f.id === fightID);
  if (!fight) throw new Error(`fight ${fightID} not in report ${code}`);
  const actor = findRankedActor(meta.actors, fight, ranking);
  if (!actor) throw new Error(`${ranking.name} not in report ${code} actors`);
  const info = await loadCombatantInfo(ctx, {
    code,
    fightId: fightID,
    sourceId: actor.id,
  });
  const heroTalents =
    info && talentIndex
      ? extractLoadout(info)
          .talents.map((t) =>
            t.nodeID !== undefined
              ? lookupTalentByNode(talentIndex, t.nodeID)
              : undefined,
          )
          .filter((m) => m?.tree === 'hero_talent')
          .map((m) => m!.name)
      : [];
  return {
    ranking,
    fight,
    actor,
    heroTree: detectHeroTree(info, talentIndex),
    heroTalents,
  };
}

async function loadTop(
  ctx: WclFetchContext,
  candidate: Candidate,
  spec: SpecEntry,
  talentIndex: TalentIndex | undefined,
): Promise<LoadedTop> {
  const { ranking, fight, actor } = candidate;
  const raw = await loadParseData(ctx, {
    code: ranking.report.code,
    fight,
    sourceId: actor.id,
    metric: spec.metric,
  });
  const profile = buildProfile(
    {
      player: ranking.name,
      reportCode: ranking.report.code,
      fightId: fight.id,
      fightStartMs: fight.startTime,
      fightEndMs: fight.endTime,
    },
    raw,
    talentIndex,
  );
  return { ranking, profile, combatantInfoMissing: raw.combatantInfo === null };
}
