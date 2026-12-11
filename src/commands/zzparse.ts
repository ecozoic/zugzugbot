import {
  AttachmentBuilder,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { ParseInputError } from '../parse/errors.js';
import { loadRateLimit, type RateLimit } from '../parse/fetch.js';
import { runParseAnalysis, type RunParseOptions } from '../parse/run.js';
import type { ParseRunResult } from '../parse/run.js';
import { SerialQueue } from './serial-queue.js';
import {
  buildFinalContent,
  createProgressThrottle,
  formatHeader,
  formatProgress,
  friendlyError,
  headerInfo,
  HARD_TIMEOUT_MS,
  MAX_QUEUE,
  PLAYER_MAX_CHARS,
  QUEUE_FULL_MESSAGE,
  queuedMessage,
  rateLimitRefusal,
  replyPayload,
  reportFileName,
  TimeoutError,
  TOP_MAX,
  TOP_MIN,
  validateOptions,
  withTimeout,
  type ReplyPayload,
  type ZzparseOptions,
} from './zzparse-core.js';

export const data = new SlashCommandBuilder()
  .setName('zzparse')
  .setDescription(
    'Compare a WoW parse against the top parses on the same boss (Warcraft Logs)',
  )
  .addStringOption((opt) =>
    opt
      .setName('report')
      .setDescription(
        'Warcraft Logs report link, e.g. https://www.warcraftlogs.com/reports/AbC123?fight=12',
      )
      .setRequired(true)
      .setMaxLength(300),
  )
  .addStringOption((opt) =>
    opt
      .setName('player')
      .setDescription('Character name as it appears in the log')
      .setRequired(true)
      .setMaxLength(PLAYER_MAX_CHARS),
  )
  .addIntegerOption((opt) =>
    opt
      .setName('top')
      .setDescription(`How many top parses to compare against (default 10)`)
      .setRequired(false)
      .setMinValue(TOP_MIN)
      .setMaxValue(TOP_MAX),
  )
  .addBooleanOption((opt) =>
    opt
      .setName('ilvl_bracket')
      .setDescription(
        "Compare within the player's item-level bracket instead of overall",
      )
      .setRequired(false),
  );

export interface ZzparseDeps {
  run: (opts: RunParseOptions) => Promise<ParseRunResult>;
  rateLimit: () => Promise<RateLimit>;
  /** Passed through to the run; the dry-run script stubs the LLM here. */
  runOverrides?: Partial<RunParseOptions>;
  queue: SerialQueue;
  now: () => number;
  timeoutMs: number;
}

export const defaultDeps: ZzparseDeps = {
  run: runParseAnalysis,
  rateLimit: loadRateLimit,
  queue: new SerialQueue(),
  now: Date.now,
  timeoutMs: HARD_TIMEOUT_MS,
};

type Outcome =
  | { kind: 'done'; run: ParseRunResult }
  | { kind: 'refused'; message: string };

export async function execute(
  interaction: ChatInputCommandInteraction,
  deps: ZzparseDeps = defaultDeps,
): Promise<void> {
  await interaction.deferReply();

  const checked = validateOptions({
    report: interaction.options.getString('report'),
    player: interaction.options.getString('player'),
    top: interaction.options.getInteger('top'),
    ilvlBracket: interaction.options.getBoolean('ilvl_bracket'),
  });
  if (!checked.ok) {
    await interaction.editReply(replyPayload(checked.message));
    return;
  }
  const opts = checked.value;
  const tag = `[/zzparse ${interaction.id}]`;
  console.log(
    `${tag} user ${interaction.user.id}: ${opts.url} ${opts.player} top=${opts.top} ilvl_bracket=${opts.ilvlBracket}`,
  );

  if (deps.queue.size >= MAX_QUEUE) {
    await interaction.editReply(replyPayload(QUEUE_FULL_MESSAGE));
    return;
  }

  // Edits go out one at a time, in order. Once the final reply is sent
  // (`closed`), late progress from a timed-out run is dropped.
  let closed = false;
  let edits: Promise<unknown> = Promise.resolve();
  const edit = (content: string) => {
    if (closed) return;
    edits = edits
      .then(() =>
        closed ? undefined : interaction.editReply(replyPayload(content)),
      )
      .catch((err: unknown) => console.error(`${tag} progress edit:`, err));
  };
  const allow = createProgressThrottle(undefined, deps.now);

  const deadline = interaction.createdTimestamp + deps.timeoutMs;
  const job = async (): Promise<Outcome> => {
    if (deps.now() >= deadline) throw new TimeoutError('expired in queue');
    try {
      const refusal = rateLimitRefusal(await deps.rateLimit(), deps.now());
      if (refusal) return { kind: 'refused', message: refusal };
    } catch (err) {
      // The run itself will surface a WCL outage; don't block on this read.
      console.error(`${tag} rate-limit check failed:`, err);
    }
    const run = await deps.run({
      ...runOptions(opts),
      log: (m) => console.log(`${tag} ${m}`),
      onProgress: (p) => {
        if (allow(p.stage)) edit(formatProgress(p));
      },
      ...deps.runOverrides,
    });
    return { kind: 'done', run };
  };

  const { ahead, result } = deps.queue.enqueue(job, (n) => {
    if (n > 0) edit(queuedMessage(n));
  });
  // A run that outlives the timeout still settles later; nothing awaits it then.
  result.catch(() => undefined);
  if (ahead > 0) edit(queuedMessage(ahead));

  let reply: ReplyPayload<AttachmentBuilder>;
  try {
    const outcome = await withTimeout(result, deadline - deps.now());
    if (outcome.kind === 'refused') {
      console.log(`${tag} refused: ${outcome.message}`);
      reply = replyPayload(outcome.message);
    } else {
      reply = finalReply(outcome.run, opts);
      logRun(tag, outcome.run);
    }
  } catch (err) {
    if (err instanceof ParseInputError) {
      console.log(`${tag} input error (${err.kind}): ${err.message}`);
    } else {
      console.error(`${tag} failed:`, err);
    }
    reply = replyPayload(
      friendlyError(err, { player: opts.player, timeoutMs: deps.timeoutMs }),
    );
  }

  closed = true;
  await edits;
  try {
    await interaction.editReply(reply);
  } catch (err) {
    console.error(`${tag} final reply failed:`, err);
  }
}

function runOptions(opts: ZzparseOptions): RunParseOptions {
  return {
    url: opts.url,
    player: opts.player,
    top: opts.top,
    ilvlBracket: opts.ilvlBracket,
  };
}

function finalReply(
  run: ParseRunResult,
  opts: ZzparseOptions,
): ReplyPayload<AttachmentBuilder> {
  const header = formatHeader(headerInfo(run, opts.top));
  const summary = run.analysis?.summary ?? '';
  const name = reportFileName(
    run.result.target.player,
    run.report.code,
    run.result.target.fightId,
  );
  const file = new AttachmentBuilder(Buffer.from(run.markdown, 'utf-8'), {
    name,
    description: 'Full parse analysis and comparison tables',
  });
  return replyPayload(buildFinalContent(header, summary), [file]);
}

function logRun(tag: string, run: ParseRunResult): void {
  const c = run.wclCache;
  const parts = [
    `done: ${run.result.target.player}, ${run.result.set.size} parses`,
    `WCL cache ${c.hits} hit / ${c.misses} miss / ${c.expired} expired / ${c.staleFallbacks} stale`,
  ];
  const a = run.analysis;
  if (a) {
    parts.push(
      `${a.completion.model} ${a.completion.inputTokens} in / ${a.completion.outputTokens} out, stop ${a.completion.stopReason ?? 'null'}`,
      `summary ${a.summary.length} chars`,
    );
    for (const w of a.checks) {
      console.log(`${tag} post-check (${w.kind}): ${w.message}`);
    }
  }
  for (const w of run.set.warnings) console.log(`${tag} warning: ${w}`);
  console.log(`${tag} ${parts.join('; ')}`);
}
