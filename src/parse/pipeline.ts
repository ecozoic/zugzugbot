import type {
  CharacterRanking,
  ReportFight,
} from '../apis/warcraftlogs/index.js';
import type { SpecEntry } from '../sync/wcl/specs.js';
import type { TalentIndex } from '../sync/wcl/talent-index.js';
import {
  loadFightPlayers,
  loadParseData,
  loadRankings,
  loadReportMeta,
  loadZoneBrackets,
  type WclFetchContext,
} from './fetch.js';
import {
  applyCooldowns,
  buildProfile,
  detectCooldowns,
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
  tops: LoadedTop[];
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
  talentIndex?: TalentIndex;
  /** Progress lines for the CLI. */
  log?: (message: string) => void;
}

/**
 * URL + player → target profile + top-N profiles on the same boss,
 * difficulty and spec, with the top-set cooldown list applied to all.
 * Top parses that fail to load (private report, player not found)
 * are reported in `skipped` rather than failing the run.
 */
export async function loadComparisonSet(
  ctx: WclFetchContext,
  args: LoadComparisonSetArgs,
): Promise<ComparisonSet> {
  const log = args.log ?? (() => undefined);
  const { code } = args.report;

  const meta = await loadReportMeta(ctx, code);
  const { fight, warnings } = selectFight(meta.fights, args.report.fightId);
  const players = await loadFightPlayers(ctx, code, fight.id);
  const player = findPlayer(players, args.player);
  const spec = resolveSpec(player);
  if (fight.difficulty === null) {
    throw new Error(`Fight ${fight.id} has no difficulty`);
  }
  log(
    `Target: ${player.name} (${spec.specName} ${spec.className}) on ${fight.name}, fight ${fight.id}, difficulty ${fight.difficulty}`,
  );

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

  const rankings = await loadRankings(ctx, {
    encounterId: fight.encounterID,
    difficulty: fight.difficulty,
    className: spec.className,
    specName: spec.specName,
    metric: spec.metric,
    ...(bracket !== undefined ? { bracket } : {}),
  });
  const candidates = rankings
    .filter((r) => r?.report?.code)
    .filter(
      (r) =>
        !(
          r.report.code === code &&
          r.report.fightID === fight.id &&
          r.name.toLowerCase() === player.name.toLowerCase()
        ),
    )
    .slice(0, args.top);

  const tops: LoadedTop[] = [];
  const skipped: SkippedTop[] = [];
  for (const [i, ranking] of candidates.entries()) {
    log(
      `[${i + 1}/${candidates.length}] ${ranking.name} ${Math.round(ranking.amount)} (${ranking.report.code}#${ranking.report.fightID})`,
    );
    try {
      tops.push(await loadTop(ctx, ranking, spec, args.talentIndex));
    } catch (err) {
      const reason = (err as Error).message;
      log(`  skipped: ${reason}`);
      skipped.push({ ranking, reason });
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
    skipped,
    ...(bracket !== undefined ? { bracket } : {}),
    warnings,
  };
}

async function loadTop(
  ctx: WclFetchContext,
  ranking: CharacterRanking,
  spec: SpecEntry,
  talentIndex: TalentIndex | undefined,
): Promise<LoadedTop> {
  const { code, fightID } = ranking.report;
  const meta = await loadReportMeta(ctx, code);
  const fight = meta.fights.find((f) => f.id === fightID);
  if (!fight) throw new Error(`fight ${fightID} not in report ${code}`);
  const actor = findRankedActor(meta.actors, fight, ranking);
  if (!actor) throw new Error(`${ranking.name} not in report ${code} actors`);
  const raw = await loadParseData(ctx, {
    code,
    fight,
    sourceId: actor.id,
    metric: spec.metric,
  });
  const profile = buildProfile(
    {
      player: ranking.name,
      reportCode: code,
      fightId: fightID,
      fightStartMs: fight.startTime,
      fightEndMs: fight.endTime,
    },
    raw,
    talentIndex,
  );
  return { ranking, profile, combatantInfoMissing: raw.combatantInfo === null };
}
