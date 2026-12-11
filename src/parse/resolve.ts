import type {
  CharacterRanking,
  PlayerDetail,
  ReportActor,
  ReportFight,
  ZoneBrackets,
} from '../apis/warcraftlogs/index.js';
import { SPECS, type SpecEntry } from '../sync/wcl/specs.js';
import { ParseInputError } from './errors.js';

export interface SelectedFight {
  fight: ReportFight;
  warnings: string[];
}

/**
 * Pick the fight to analyse. `'last'` means the last boss kill.
 * Trash fights are rejected; wipes are allowed with a warning because
 * duration/phase differences will dominate the comparison.
 */
export function selectFight(
  fights: ReportFight[],
  fightId: number | 'last',
): SelectedFight {
  if (fightId === 'last') {
    const kills = fights.filter((f) => f.encounterID > 0 && f.kill === true);
    const last = kills[kills.length - 1];
    if (!last) {
      throw new ParseInputError(
        'no-kills',
        'Report has no boss kills; pass a ?fight=N URL to pick a specific pull',
      );
    }
    return { fight: last, warnings: [] };
  }
  const fight = fights.find((f) => f.id === fightId);
  if (!fight) {
    throw new ParseInputError(
      'fight-not-found',
      `Fight ${fightId} not in report (fights: ${fights.map((f) => f.id).join(', ')})`,
    );
  }
  if (fight.encounterID === 0) {
    throw new ParseInputError(
      'trash-fight',
      `Fight ${fightId} ("${fight.name}") is a trash fight, not a boss encounter`,
    );
  }
  const warnings =
    fight.kill === true
      ? []
      : [
          `Fight ${fightId} is a wipe; top parses are kills, so duration and phase differences will dominate`,
        ];
  return { fight, warnings };
}

export function flattenPlayerDetails(blob: {
  tanks?: PlayerDetail[];
  healers?: PlayerDetail[];
  dps?: PlayerDetail[];
}): PlayerDetail[] {
  return [...(blob.tanks ?? []), ...(blob.healers ?? []), ...(blob.dps ?? [])];
}

/** Lowercase with accents stripped: "Razukó" → "razuko". */
export function foldName(name: string): string {
  return name.trim().normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/**
 * Case-insensitive match, then accent-insensitive when exactly one
 * player folds to the same name: "Razuko" finds "Razukó", which is hard
 * to type on most keyboards.
 */
export function findPlayer(
  players: PlayerDetail[],
  name: string,
): PlayerDetail {
  const wanted = name.trim().toLowerCase();
  const folded = players.filter((p) => foldName(p.name) === foldName(name));
  const match =
    players.find((p) => p.name.toLowerCase() === wanted) ??
    (folded.length === 1 ? folded[0] : undefined);
  if (!match) {
    const names = players.map((p) => p.name).sort();
    throw new ParseInputError(
      'player-not-found',
      `Player "${name}" not in this fight. Players: ${names.join(', ')}`,
      names,
    );
  }
  return match;
}

/** The player's spec for the fight: the one WCL saw most. */
export function resolveSpec(player: PlayerDetail): SpecEntry {
  const specName = [...player.specs].sort((a, b) => b.count - a.count)[0]?.spec;
  const spec = SPECS.find(
    (s) => s.className === player.type && s.specName === specName,
  );
  if (!spec) {
    throw new ParseInputError(
      'unknown-spec',
      `Unknown class/spec for ${player.name}: ${player.type}/${specName ?? '?'}`,
    );
  }
  return spec;
}

/**
 * WCL's 1-based item-level bracket index for a zone:
 * bracket 1 covers [min, min + bucket), and so on, clamped to the
 * zone's range. Verified: Venomous Abyss (min 272, bucket 3) bracket 3
 * returns parses at ilvl 278–280.
 */
export function itemLevelBracket(
  brackets: ZoneBrackets,
  itemLevel: number,
): number {
  const last = Math.floor((brackets.max - brackets.min) / brackets.bucket) + 1;
  const raw = Math.floor((itemLevel - brackets.min) / brackets.bucket) + 1;
  return Math.min(Math.max(raw, 1), last);
}

function normalizeServer(server: string): string {
  return server.replace(/[\s'’-]/g, '').toLowerCase();
}

/**
 * Find a ranked player's actor in their report. `masterData.actors` is
 * report-wide, so prefer actors that were in the fight, and break name
 * ties by server (actor servers have spaces stripped).
 */
export function findRankedActor(
  actors: ReportActor[],
  fight: ReportFight,
  ranking: Pick<CharacterRanking, 'name' | 'server'>,
): ReportActor | null {
  const inFight = new Set(fight.friendlyPlayers ?? []);
  const named = actors.filter(
    (a) => a.name.toLowerCase() === ranking.name.toLowerCase(),
  );
  const candidates = named.some((a) => inFight.has(a.id))
    ? named.filter((a) => inFight.has(a.id))
    : named;
  if (candidates.length <= 1) return candidates[0] ?? null;
  const server = ranking.server?.name;
  if (!server) return candidates[0] ?? null;
  return (
    candidates.find(
      (a) => a.server && normalizeServer(a.server) === normalizeServer(server),
    ) ??
    candidates[0] ??
    null
  );
}

/**
 * Rankings from anonymized reports come with an `a:` report code and the
 * name "Anonymous"; the report's actors are anonymized too, so the
 * player can never be found. Skipping them up front saves a report
 * request per row.
 */
export function isAnonymizedReport(code: string): boolean {
  return code.startsWith('a:');
}

export function clampTop(n: number): number {
  return Math.min(25, Math.max(5, Math.round(n)));
}
