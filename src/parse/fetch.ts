import { graphql } from '../apis/warcraftlogs/index.js';
import type {
  AbilityTable,
  BuffsTable,
  CastEvent,
  CharacterRanking,
  CombatantInfoData,
  DeathsTable,
  EventsPage,
  PlayerDetail,
  PlayerDetailsBlob,
  RaidTable,
  ReportActor,
  ReportFight,
  ZoneBrackets,
} from '../apis/warcraftlogs/index.js';
import { fetchEncounterRankings } from '../sync/wcl/rankings.js';
import type { WclMetric } from '../sync/wcl/specs.js';
import type { WclCache } from './cache.js';
import { ParseInputError } from './errors.js';
import type { RaidContext, RawDebuffData, RawParseData } from './profile.js';
import { flattenPlayerDetails } from './resolve.js';

export interface WclFetchContext {
  cache: WclCache;
  /** Report metadata + per-parse fight data. */
  parseTtlMs: number;
  /** Rankings lists. */
  rankingsTtlMs: number;
}

export interface ReportMeta {
  code: string;
  fights: ReportFight[];
  actors: ReportActor[];
}

const REPORT_META_QUERY = `
  query ReportMeta($code: String!) {
    reportData {
      report(code: $code) {
        fights {
          id encounterID difficulty kill startTime endTime name friendlyPlayers
        }
        masterData {
          actors(type: "Player") { id name server subType }
        }
      }
    }
  }
`;

interface ReportMetaResponse {
  reportData: {
    report: {
      fights: ReportFight[];
      masterData: { actors: ReportActor[] } | null;
    } | null;
  };
}

export async function loadReportMeta(
  ctx: WclFetchContext,
  code: string,
): Promise<ReportMeta> {
  return ctx.cache.cached(`report:${code}`, ctx.parseTtlMs, async () => {
    const res = await graphql<ReportMetaResponse>(REPORT_META_QUERY, { code });
    const report = res.reportData.report;
    if (!report) {
      throw new ParseInputError(
        'report-not-found',
        `Report ${code} not found (private or deleted?)`,
      );
    }
    return {
      code,
      fights: report.fights,
      actors: report.masterData?.actors ?? [],
    };
  });
}

const FIGHT_PLAYERS_QUERY = `
  query FightPlayers($code: String!, $fight: Int!) {
    reportData {
      report(code: $code) {
        playerDetails(fightIDs: [$fight])
      }
    }
  }
`;

interface FightPlayersResponse {
  reportData: { report: { playerDetails: PlayerDetailsBlob | null } | null };
}

/** Players in one fight with their spec(s), from `playerDetails`. */
export async function loadFightPlayers(
  ctx: WclFetchContext,
  code: string,
  fightId: number,
): Promise<PlayerDetail[]> {
  return ctx.cache.cached(
    `players:${code}:${fightId}`,
    ctx.parseTtlMs,
    async () => {
      const res = await graphql<FightPlayersResponse>(FIGHT_PLAYERS_QUERY, {
        code,
        fight: fightId,
      });
      const blob = res.reportData.report?.playerDetails;
      if (!blob) {
        throw new Error(`No playerDetails for ${code} fight ${fightId}`);
      }
      return flattenPlayerDetails(blob.data.playerDetails);
    },
  );
}

// Table/event dataType is an enum; it's inlined rather than passed as a
// variable so the query doesn't depend on WCL's enum type names.
const AMOUNT_DATA_TYPE: Record<WclMetric, string> = {
  dps: 'DamageDone',
  hps: 'Healing',
};

const CAST_EVENTS_PAGE_LIMIT = 10000;

/**
 * Healers (hps) also get their damage table (dps contribution, listed)
 * and cast events with `includeResources` (mana at each cast). Only for
 * hps: every cached dps entry would otherwise need a refetch, and the
 * resource fields make the cast events several times larger.
 */
function castEventArgs(metric: WclMetric): string {
  return metric === 'hps' ? ', includeResources: true' : '';
}

function parseQuery(metric: WclMetric): string {
  return `
    query ParseData($code: String!, $fight: Int!, $source: Int!) {
      reportData {
        report(code: $code) {
          amountTable: table(dataType: ${AMOUNT_DATA_TYPE[metric]}, fightIDs: [$fight], sourceID: $source)
          ${metric === 'hps' ? 'damageTable: table(dataType: DamageDone, fightIDs: [$fight], sourceID: $source)' : ''}
          casts: table(dataType: Casts, fightIDs: [$fight], sourceID: $source)
          buffs: table(dataType: Buffs, fightIDs: [$fight], sourceID: $source)
          deaths: table(dataType: Deaths, fightIDs: [$fight], sourceID: $source)
          castEvents: events(dataType: Casts, fightIDs: [$fight], sourceID: $source, limit: ${CAST_EVENTS_PAGE_LIMIT}${castEventArgs(metric)}) {
            data
            nextPageTimestamp
          }
          combatant: events(dataType: CombatantInfo, fightIDs: [$fight], sourceID: $source) {
            data
          }
        }
      }
    }
  `;
}

interface ParseDataResponse {
  reportData: {
    report: {
      amountTable: AbilityTable;
      damageTable?: AbilityTable;
      casts: AbilityTable;
      buffs: BuffsTable;
      deaths: DeathsTable;
      castEvents: EventsPage<CastEvent>;
      combatant: { data: CombatantInfoData[] };
    } | null;
  };
}

function castEventsPageQuery(metric: WclMetric): string {
  return `
  query CastEventsPage($code: String!, $fight: Int!, $source: Int!, $start: Float!, $end: Float!) {
    reportData {
      report(code: $code) {
        events(dataType: Casts, fightIDs: [$fight], sourceID: $source, startTime: $start, endTime: $end, limit: ${CAST_EVENTS_PAGE_LIMIT}${castEventArgs(metric)}) {
          data
          nextPageTimestamp
        }
      }
    }
  }
`;
}

/**
 * Cast events as cached: with `includeResources` WCL adds hit points,
 * position, stats and more to every cast; only the resources are kept.
 */
export function slimCastEvent(e: CastEvent): CastEvent {
  const out: CastEvent = {
    timestamp: e.timestamp,
    type: e.type,
    sourceID: e.sourceID,
    abilityGameID: e.abilityGameID,
  };
  if (e.fight !== undefined) out.fight = e.fight;
  if (e.fake !== undefined) out.fake = e.fake;
  if (e.classResources) out.classResources = e.classResources;
  return out;
}

interface CastEventsPageResponse {
  reportData: { report: { events: EventsPage<CastEvent> } | null };
}

export interface LoadParseDataArgs {
  code: string;
  fight: ReportFight;
  sourceId: number;
  metric: WclMetric;
}

/**
 * Everything one ParseProfile needs, in one batched request (plus
 * extra cast-event pages for very long fights).
 */
export async function loadParseData(
  ctx: WclFetchContext,
  args: LoadParseDataArgs,
): Promise<RawParseData> {
  const { code, fight, sourceId, metric } = args;
  return ctx.cache.cached(
    `parse:${code}:${fight.id}:${sourceId}:${metric}`,
    ctx.parseTtlMs,
    async () => {
      const vars = { code, fight: fight.id, source: sourceId };
      const res = await graphql<ParseDataResponse>(parseQuery(metric), vars);
      const report = res.reportData.report;
      if (!report) {
        throw new Error(`Report ${code} not found (private or deleted?)`);
      }
      const castEvents = [...report.castEvents.data];
      let next = report.castEvents.nextPageTimestamp;
      while (next !== null) {
        const page = await graphql<CastEventsPageResponse>(
          castEventsPageQuery(metric),
          { ...vars, start: next, end: fight.endTime },
        );
        const events = page.reportData.report?.events;
        if (!events) {
          throw new Error(`Cast events page vanished for ${code}#${fight.id}`);
        }
        castEvents.push(...events.data);
        next = events.nextPageTimestamp;
      }
      return {
        metric,
        amountTable: report.amountTable,
        ...(report.damageTable ? { damageTable: report.damageTable } : {}),
        casts: report.casts,
        buffs: report.buffs,
        deaths: report.deaths,
        castEvents:
          metric === 'hps' ? castEvents.map(slimCastEvent) : castEvents,
        combatantInfo: report.combatant.data[0] ?? null,
      };
    },
  );
}

/**
 * Debuffs the player put on enemies. On WCL's aura tables the player
 * filter is `targetID`, not `sourceID` (sourceID picks the aura's
 * bearer: the enemy), so `targetID: player` is "applied by the player",
 * merged over every enemy. `boss` narrows it to the enemy named after the
 * fight (`target.name` in the filter expression is the bearer); empty
 * when no enemy carries the fight's name (some council fights). Checked
 * on Celna, Heroic Nek'zali: Shadow Word: Pain 97.8% on all enemies,
 * 79.1% on Nek'zali, identical to `sourceID: <boss actor>`.
 */
const DEBUFFS_QUERY = `
  query Debuffs($code: String!, $fight: Int!, $source: Int!, $bossFilter: String!) {
    reportData {
      report(code: $code) {
        all: table(dataType: Debuffs, hostilityType: Enemies, fightIDs: [$fight], targetID: $source)
        boss: table(dataType: Debuffs, hostilityType: Enemies, fightIDs: [$fight], targetID: $source, filterExpression: $bossFilter)
      }
    }
  }
`;

interface DebuffsResponse {
  reportData: {
    report: { all: BuffsTable; boss: BuffsTable } | null;
  };
}

/** WCL filter-expression string literal. */
export function bossFilterExpression(bossName: string): string {
  return `target.name = "${bossName.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Its own cached query (`debuffs:<code>:<fight>:<source>`), not part of
 * the batched `parse:` query: adding it there would change every cached
 * parse entry's shape and force a refetch of the much bigger cast-event
 * and table payloads for every parse already on disk. Two small tables
 * cost about a point per parse.
 */
export async function loadDebuffs(
  ctx: WclFetchContext,
  args: { code: string; fight: ReportFight; sourceId: number },
): Promise<RawDebuffData> {
  const { code, fight, sourceId } = args;
  return ctx.cache.cached(
    `debuffs:${code}:${fight.id}:${sourceId}`,
    ctx.parseTtlMs,
    async () => {
      const res = await graphql<DebuffsResponse>(DEBUFFS_QUERY, {
        code,
        fight: fight.id,
        source: sourceId,
        bossFilter: bossFilterExpression(fight.name),
      });
      const report = res.reportData.report;
      if (!report) {
        throw new Error(`Report ${code} not found (private or deleted?)`);
      }
      return {
        bossName: fight.name,
        all: report.all.data.auras,
        boss: report.boss.data.auras,
      };
    },
  );
}

const RAID_CONTEXT_QUERY = `
  query RaidContext($code: String!, $fight: Int!) {
    reportData {
      report(code: $code) {
        healing: table(dataType: Healing, fightIDs: [$fight])
        damageTaken: table(dataType: DamageTaken, fightIDs: [$fight], hostilityType: Friendlies)
        playerDetails(fightIDs: [$fight])
      }
    }
  }
`;

interface RaidContextResponse {
  reportData: {
    report: {
      healing: RaidTable;
      damageTaken: RaidTable;
      playerDetails: PlayerDetailsBlob | null;
    } | null;
  };
}

/**
 * Raid-wide numbers for one fight, for healer context: total effective
 * healing and damage taken (sums of the per-player rows of the
 * source-less Healing and DamageTaken tables; damage taken is `total`,
 * before absorbs reduce it) and the healer/player counts from
 * playerDetails. One request per fight, only the sums are cached
 * (`raid:<code>:<fight>`): the tables themselves run to ~450 KB.
 */
export async function loadRaidContext(
  ctx: WclFetchContext,
  code: string,
  fight: ReportFight,
): Promise<RaidContext> {
  return ctx.cache.cached(
    `raid:${code}:${fight.id}`,
    ctx.parseTtlMs,
    async () => {
      const res = await graphql<RaidContextResponse>(RAID_CONTEXT_QUERY, {
        code,
        fight: fight.id,
      });
      const report = res.reportData.report;
      if (!report) {
        throw new Error(`Report ${code} not found (private or deleted?)`);
      }
      const sum = (t: RaidTable) =>
        t.data.entries.reduce((s, e) => s + e.total, 0);
      const details = report.playerDetails?.data.playerDetails;
      return {
        healing: sum(report.healing),
        damageTaken: sum(report.damageTaken),
        healers: details?.healers?.length ?? 0,
        players: details ? flattenPlayerDetails(details).length : 0,
      };
    },
  );
}

export interface LoadRankingsArgs {
  encounterId: number;
  difficulty: number;
  className: string;
  specName: string;
  metric: WclMetric;
  bracket?: number;
  /** WCL rankings filter (e.g. `heal.3`, see FetchEncounterRankingsArgs). */
  filter?: string;
  /** 1-based; defaults to 1. */
  page?: number;
}

/**
 * One page (100) of rankings, best first, with each row's talents
 * (`includeCombatantInfo`) so hero trees can be read without loading
 * any report. Gear is dropped before caching; nothing reads it.
 */
export async function loadRankings(
  ctx: WclFetchContext,
  args: LoadRankingsArgs,
): Promise<CharacterRanking[]> {
  const page = args.page ?? 1;
  const key = [
    'rankings',
    args.encounterId,
    args.difficulty,
    args.className,
    args.specName,
    args.metric,
    args.bracket ?? 'all',
    // Unfiltered keys keep their old shape so cached pages stay valid.
    ...(args.filter !== undefined ? [`filter=${args.filter}`] : []),
    'talents',
    `p${page}`,
  ].join(':');
  return ctx.cache.cached(key, ctx.rankingsTtlMs, async () => {
    const blob = await fetchEncounterRankings({
      encounterId: args.encounterId,
      className: args.className,
      specName: args.specName,
      difficulty: args.difficulty,
      metric: args.metric,
      page,
      includeCombatantInfo: true,
      ...(args.bracket !== undefined ? { bracket: args.bracket } : {}),
      ...(args.filter !== undefined ? { filter: args.filter } : {}),
    });
    if (!blob) {
      throw new ParseInputError(
        'no-rankings',
        `No rankings for encounter ${args.encounterId} ${args.className}/${args.specName}`,
      );
    }
    return (blob.rankings ?? []).map((row) => {
      const copy: CharacterRanking & { gear?: unknown } = { ...row };
      delete copy.gear;
      return copy;
    });
  });
}

const RATE_LIMIT_QUERY = `
  query RateLimit {
    rateLimitData { limitPerHour pointsSpentThisHour pointsResetIn }
  }
`;

export interface RateLimit {
  limitPerHour: number;
  pointsSpentThisHour: number;
  /** Seconds until the hourly window resets. */
  pointsResetIn: number;
}

/** Live (never cached): the CLI reads it before and after a run to report points spent. */
export async function loadRateLimit(): Promise<RateLimit> {
  const res = await graphql<{ rateLimitData: RateLimit }>(RATE_LIMIT_QUERY);
  return res.rateLimitData;
}

const ZONE_BRACKETS_QUERY = `
  query ZoneBrackets($encounterId: Int!) {
    worldData {
      encounter(id: $encounterId) {
        zone { brackets { min max bucket type } }
      }
    }
  }
`;

interface ZoneBracketsResponse {
  worldData: {
    encounter: { zone: { brackets: ZoneBrackets | null } | null } | null;
  };
}

export async function loadZoneBrackets(
  ctx: WclFetchContext,
  encounterId: number,
): Promise<ZoneBrackets> {
  return ctx.cache.cached(
    `brackets:${encounterId}`,
    ctx.parseTtlMs,
    async () => {
      const res = await graphql<ZoneBracketsResponse>(ZONE_BRACKETS_QUERY, {
        encounterId,
      });
      const brackets = res.worldData.encounter?.zone?.brackets;
      if (!brackets) {
        throw new Error(`No item-level brackets for encounter ${encounterId}`);
      }
      return brackets;
    },
  );
}
