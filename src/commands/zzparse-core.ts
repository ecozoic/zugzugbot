import { AnalysisError, ParseInputError } from '../parse/errors.js';
import type { RateLimit } from '../parse/fetch.js';
import { isRateLimitError, type ParseProgress } from '../parse/pipeline.js';
import { executionSetLabel, type ExecutionSetLabel } from '../parse/prompt.js';
import { difficultyName, treeName } from '../parse/render.js';
import type { ParseRunResult } from '../parse/run.js';
import { parseReportUrl } from '../parse/url.js';

/*
 * The pure parts of /zzparse: option checks, message formatting, error
 * mapping. The discord.js wrapper is in zzparse.ts.
 */

export const DISCORD_MESSAGE_MAX = 2000;
export const TOP_MIN = 5;
export const TOP_MAX = 25;
export const TOP_DEFAULT = 10;
export const PLAYER_MAX_CHARS = 64;
/**
 * Interaction tokens last 15 minutes from the command; give up at 12 so
 * the "took too long" reply still gets through.
 */
export const HARD_TIMEOUT_MS = 12 * 60_000;
/**
 * Cold runs on the test logs cost about 60 to 150 WCL points (plan 2.10,
 * 2.12; more when the same-tree walk goes several rankings pages deep),
 * a warm one about 1. Refuse well before the hourly budget (3,600) runs
 * out, so a run can't hit 429s half-way.
 */
export const MIN_WCL_POINTS = 600;
/** Running plus waiting runs; more are turned away. */
export const MAX_QUEUE = 5;
/** Same-stage progress edits closer together than this are dropped. */
export const PROGRESS_MIN_INTERVAL_MS = 2000;

export interface ZzparseOptions {
  url: string;
  player: string;
  top: number;
  ilvlBracket: boolean;
}

export type Validated =
  | { ok: true; value: ZzparseOptions }
  | { ok: false; message: string };

export function validateOptions(raw: {
  report: string | null;
  player: string | null;
  top: number | null;
  ilvlBracket: boolean | null;
}): Validated {
  const url = (raw.report ?? '').trim();
  const player = (raw.player ?? '').trim();
  if (url === '') return { ok: false, message: BAD_URL_MESSAGE };
  try {
    parseReportUrl(url);
  } catch {
    return { ok: false, message: BAD_URL_MESSAGE };
  }
  if (player === '' || player.length > PLAYER_MAX_CHARS) {
    return {
      ok: false,
      message: `Give the character name as it appears in the log (up to ${PLAYER_MAX_CHARS} characters).`,
    };
  }
  const top = raw.top ?? TOP_DEFAULT;
  if (!Number.isInteger(top) || top < TOP_MIN || top > TOP_MAX) {
    return {
      ok: false,
      message: `\`top\` must be a whole number from ${TOP_MIN} to ${TOP_MAX}.`,
    };
  }
  return {
    ok: true,
    value: { url, player, top, ilvlBracket: raw.ilvlBracket ?? false },
  };
}

const BAD_URL_MESSAGE =
  "That doesn't look like a Warcraft Logs report link. Paste one like `https://www.warcraftlogs.com/reports/<code>?fight=12` (no `fight` means the last kill).";

/**
 * Every /zzparse reply carries user, log and LLM text (player names, the
 * summary), any of which could hold `@everyone` or a role mention: never
 * let a reply ping anyone.
 */
export const NO_MENTIONS = { parse: [] as never[] };

export interface ReplyPayload<F> {
  content: string;
  allowedMentions: typeof NO_MENTIONS;
  files?: F[];
}

export function replyPayload<F = never>(
  content: string,
  files?: F[],
): ReplyPayload<F> {
  return {
    content,
    allowedMentions: NO_MENTIONS,
    ...(files ? { files } : {}),
  };
}

/** Escapes Discord markdown in user/log-supplied text. */
export function escapeMarkdown(text: string): string {
  return text.replace(/([\\*_~`|>[\]])/g, '\\$1');
}

export interface HeaderInfo {
  player: string;
  className: string;
  specName: string;
  heroTree: string | null;
  bossName: string;
  difficulty: number;
  kill: boolean;
  setLabel: ExecutionSetLabel;
  setSize: number;
}

export function headerInfo(run: ParseRunResult, top: number): HeaderInfo {
  return {
    player: run.result.target.player,
    className: run.renderCtx.className,
    specName: run.renderCtx.specName,
    heroTree: run.result.target.heroTree,
    bossName: run.renderCtx.bossName,
    difficulty: run.renderCtx.difficulty,
    kill: run.renderCtx.kill,
    setLabel: executionSetLabel(run.result, top),
    setSize: run.result.set.size,
  };
}

/** One line: who, what, where, and what they're compared against. */
export function formatHeader(h: HeaderInfo): string {
  const spec = `${h.specName} ${className(h.className)}`;
  const tree = h.heroTree !== null ? ` (${treeName(h.heroTree)})` : '';
  const fight = `${h.bossName}, ${difficultyName(h.difficulty)} ${h.kill ? 'kill' : 'wipe'}`;
  const treeLabel = h.heroTree !== null ? `${treeName(h.heroTree)} ` : '';
  const set =
    h.setLabel === 'same-tree'
      ? `vs top ${h.setSize} ${treeLabel}parses`
      : h.setLabel === 'small-sample'
        ? `vs ${h.setSize} ${treeLabel}parses (small sample)`
        : `vs top ${h.setSize} parses (mixed hero trees)`;
  return `**${escapeMarkdown(h.player)}** · ${escapeMarkdown(spec + tree)} · ${escapeMarkdown(fight)} · ${set}`;
}

/** WCL class names have no spaces ("DeathKnight"). */
function className(name: string): string {
  return name.replace(/([a-z])([A-Z])/g, '$1 $2');
}

export const TRUNCATION_NOTE = '… _(cut to fit; the full text is attached)_';

const BULLET = /^\s*(?:[-*•]|\d+[.)])\s/;

/**
 * Fits `text` in `max` characters, cutting only between bullets or
 * paragraphs. When even the first block doesn't fit, cuts at the last
 * space instead.
 */
export function truncateAtBullet(text: string, max: number): string {
  if (text.length <= max) return text;
  const blocks: string[] = [];
  let prevBlank = true;
  for (const line of text.split('\n')) {
    const blank = line.trim() === '';
    if (blocks.length === 0 || (!blank && (prevBlank || BULLET.test(line)))) {
      blocks.push(line);
    } else {
      blocks[blocks.length - 1] += `\n${line}`;
    }
    prevBlank = blank;
  }
  const budget = max - TRUNCATION_NOTE.length - 1;
  let out = '';
  for (const block of blocks) {
    const next = out === '' ? block : `${out}\n${block}`;
    if (next.trimEnd().length > budget) break;
    out = next;
  }
  out = out.trimEnd();
  if (out === '') {
    const cut = text.slice(0, budget);
    const space = cut.lastIndexOf(' ');
    out = (space > budget / 2 ? cut.slice(0, space) : cut).trimEnd();
  }
  return `${out}\n${TRUNCATION_NOTE}`;
}

export const ATTACHMENT_NOTE =
  '-# Full breakdown and comparison tables in the attached report.';

/** Header, summary and a note about the attachment, always ≤ 2,000 chars. */
export function buildFinalContent(header: string, summary: string): string {
  const fixed = `${header}\n\n\n${ATTACHMENT_NOTE}`;
  const budget = DISCORD_MESSAGE_MAX - fixed.length;
  const body = truncateAtBullet(
    summary.trim() || '_(no summary returned)_',
    budget,
  );
  return `${header}\n\n${body}\n${ATTACHMENT_NOTE}`;
}

/** ASCII-only, so every Discord client shows and saves it the same way. */
export function reportFileName(
  player: string,
  code: string,
  fightId: number,
): string {
  const safe =
    player
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .replace(/[^A-Za-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'player';
  return `zzparse-${safe}-${code}-${fightId}.md`;
}

export function formatProgress(p: ParseProgress): string {
  switch (p.stage) {
    case 'fetching-log':
      return 'Fetching log…';
    case 'finding-tops': {
      const tree = p.heroTree !== null ? `${treeName(p.heroTree)} ` : '';
      const who = `${tree}${p.specName} ${className(p.className)}`;
      const where = `${p.bossName} (${difficultyName(p.difficulty)})`;
      return `Finding top ${escapeMarkdown(who)} parses on ${escapeMarkdown(where)}… ${p.loaded}/${p.wanted} loaded`;
    }
    case 'game-data':
      return 'Comparing against the top parses…';
    case 'analyzing':
      return 'Analyzing… (about a minute)';
  }
}

export function queuedMessage(ahead: number): string {
  return ahead === 1
    ? 'Queued: 1 run ahead of yours. Runs go one at a time to stay under the Warcraft Logs rate limit.'
    : `Queued: ${ahead} runs ahead of yours. Runs go one at a time to stay under the Warcraft Logs rate limit.`;
}

export const QUEUE_FULL_MESSAGE = `${MAX_QUEUE} parse comparisons are already queued. Try again in a few minutes.`;

/**
 * Drops a same-stage progress update that comes too soon after the
 * last edit (each parse loaded is an event; Discord rate-limits edits).
 * A new stage always goes through.
 */
export function createProgressThrottle(
  minIntervalMs: number = PROGRESS_MIN_INTERVAL_MS,
  now: () => number = Date.now,
): (stage: string) => boolean {
  let lastStage: string | null = null;
  let lastAt = -Infinity;
  return (stage) => {
    const t = now();
    if (stage === lastStage && t - lastAt < minIntervalMs) return false;
    lastStage = stage;
    lastAt = t;
    return true;
  };
}

/** Null when there are enough WCL points left for a run. */
export function rateLimitRefusal(
  rl: RateLimit,
  nowMs: number,
  minPoints: number = MIN_WCL_POINTS,
): string | null {
  const left = rl.limitPerHour - rl.pointsSpentThisHour;
  if (left >= minPoints) return null;
  const resetAt = Math.round(nowMs / 1000 + rl.pointsResetIn);
  return `The bot's Warcraft Logs budget is nearly used up (${Math.max(0, Math.floor(left))} of ${rl.limitPerHour} points left this hour). It resets <t:${resetAt}:R>; try again then.`;
}

export class TimeoutError extends Error {
  constructor(message = 'timed out') {
    super(message);
    this.name = 'TimeoutError';
  }
}

const PLAYER_LIST_MAX_CHARS = 900;

function playerList(players: string[]): string {
  const shown: string[] = [];
  let length = 0;
  for (const p of players) {
    const piece = escapeMarkdown(p);
    if (length + piece.length + 2 > PLAYER_LIST_MAX_CHARS) break;
    shown.push(piece);
    length += piece.length + 2;
  }
  const more = players.length - shown.length;
  return shown.join(', ') + (more > 0 ? `, … (+${more} more)` : '');
}

/**
 * What the user sees for a failed run. Never includes raw error text
 * (it can carry API responses); details go to the server log.
 */
export function friendlyError(
  err: unknown,
  ctx: { player: string; timeoutMs?: number },
): string {
  if (err instanceof ParseInputError) {
    switch (err.kind) {
      case 'bad-url':
        return BAD_URL_MESSAGE;
      case 'report-not-found':
        return "I couldn't open that report. It may be private or deleted, or the link is wrong.";
      case 'fight-not-found':
        return "That fight number isn't in the report. Check the `fight=` part of the link.";
      case 'no-kills':
        return 'That report has no boss kills. Add `?fight=N` to the link to pick a specific pull.';
      case 'trash-fight':
        return 'That fight is a trash pull, not a boss. Pick a boss pull with `?fight=N`.';
      case 'player-not-found':
        return err.players.length > 0
          ? `Couldn't find **${escapeMarkdown(ctx.player)}** in that fight. Players: ${playerList(err.players)}`
          : `Couldn't find **${escapeMarkdown(ctx.player)}** in that fight.`;
      case 'unknown-spec':
        return "I couldn't work out that player's class and spec from the log.";
      case 'no-rankings':
        return 'Warcraft Logs has no top parses to compare against for that spec on this boss and difficulty.';
    }
  }
  if (err instanceof TimeoutError) {
    const minutes = Math.round((ctx.timeoutMs ?? HARD_TIMEOUT_MS) / 60_000);
    return `That took longer than ${minutes} minutes, so I gave up. Warcraft Logs or the analysis may be slow right now; try again later.`;
  }
  if (isRateLimitError(err)) {
    return 'Warcraft Logs is rate-limiting the bot right now. Try again in a few minutes.';
  }
  if (err instanceof AnalysisError) {
    return 'The log loaded, but the AI analysis failed. Try again in a minute.';
  }
  const message = err instanceof Error ? err.message : '';
  if (message.startsWith('Warcraft Logs')) {
    return 'Warcraft Logs returned an error. Try again in a few minutes.';
  }
  return 'Something went wrong analyzing that log. Try again in a bit.';
}

/** Rejects with TimeoutError after `ms`; the promise itself keeps running. */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimeoutError()), Math.max(0, ms));
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
