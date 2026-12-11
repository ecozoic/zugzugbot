/**
 * Runs the /zzparse handler against fake interactions: no Discord
 * connection, no command registration. Records every deferReply /
 * editReply and saves the attachment under tmp/zzparse-dry/.
 *
 *   npm run zzparse:dry -- <url> <player>[,<player>...] [--llm <player>] [--top N] [--long-summary]
 *
 * Players run concurrently through the handler's shared queue, so queue
 * positions show up. Only the player named by --llm calls Anthropic; the
 * rest get a stub analysis (--long-summary makes it too long for one
 * Discord message, to exercise truncation).
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AttachmentBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { defaultDeps, execute } from '../src/commands/zzparse.js';
import type { Completion } from '../src/llm/anthropic.js';
import { SUMMARY_DELIMITER } from '../src/parse/prompt.js';
import type { Analyze } from '../src/parse/run.js';

const OUT_DIR = 'tmp/zzparse-dry';

interface Recorded {
  atMs: number;
  call: 'deferReply' | 'editReply';
  content?: string;
  files?: Array<{ name: string; bytes: number; buffer: Buffer }>;
}

function stubAnalyze(long: boolean): Analyze {
  return async (_system, user) => {
    const bullets = [
      '- [execution] Stub cause one: you 1.0 vs median 2.0 CPM on a made-up row.',
      '- [build] Stub cause two: a talent difference, for layout only.',
      '- [kill time] Stub cause three: the kill took longer than the median.',
    ];
    const extra = long
      ? Array.from(
          { length: 25 },
          (_, i) =>
            `- [execution] Padding bullet ${i + 1} to push the summary past the Discord limit; it is only here to test truncation.`,
        )
      : [];
    const text = [
      'Gap: stub analysis (no LLM call). The tables in the attachment are real.',
      ...bullets,
      ...extra,
      "Caveat: logs can't show mechanic assignments.",
      SUMMARY_DELIMITER,
      '## Ranked causes',
      '',
      `(stub; prompt was ${user.length} characters)`,
    ].join('\n');
    const completion: Completion = {
      text,
      model: 'stub',
      stopReason: 'end_turn',
      inputTokens: 0,
      outputTokens: 0,
    };
    return completion;
  };
}

function fakeInteraction(
  options: { report: string; player: string; top: number | null },
  log: Recorded[],
  started: number,
): ChatInputCommandInteraction {
  const fake = {
    id: `dry-${options.player}`,
    createdTimestamp: Date.now(),
    user: { id: 'dry-run' },
    deferred: false,
    replied: false,
    options: {
      getString: (name: string) =>
        name === 'report'
          ? options.report
          : name === 'player'
            ? options.player
            : null,
      getInteger: (name: string) => (name === 'top' ? options.top : null),
      getBoolean: () => null,
    },
    deferReply: async () => {
      log.push({ atMs: Date.now() - started, call: 'deferReply' });
      fake.deferred = true;
    },
    editReply: async (
      arg: string | { content?: string; files?: AttachmentBuilder[] },
    ) => {
      const rec: Recorded = {
        atMs: Date.now() - started,
        call: 'editReply',
      };
      if (typeof arg === 'string') {
        rec.content = arg;
      } else {
        if (arg.content !== undefined) rec.content = arg.content;
        if (arg.files) {
          rec.files = arg.files.map((f) => {
            const buffer = f.attachment as Buffer;
            return { name: f.name ?? '?', bytes: buffer.length, buffer };
          });
        }
      }
      log.push(rec);
    },
  };
  return fake as unknown as ChatInputCommandInteraction;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const positional: string[] = [];
  let llmPlayer: string | null = null;
  let top: number | null = null;
  let long = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--llm') llmPlayer = argv[++i] ?? null;
    else if (a === '--top') top = Number(argv[++i]);
    else if (a === '--long-summary') long = true;
    else positional.push(a);
  }
  const [report, playerList] = positional;
  if (!report || !playerList) {
    console.error(
      'Usage: npm run zzparse:dry -- <url> <player>[,<player>...] [--llm <player>] [--top N] [--long-summary]',
    );
    process.exit(1);
  }
  const players = playerList.split(',').map((p) => p.trim());
  const started = Date.now();
  await mkdir(OUT_DIR, { recursive: true });

  const runs = players.map(async (player) => {
    const log: Recorded[] = [];
    const useLlm = llmPlayer?.toLowerCase() === player.toLowerCase();
    await execute(fakeInteraction({ report, player, top }, log, started), {
      ...defaultDeps,
      ...(useLlm ? {} : { runOverrides: { analyze: stubAnalyze(long) } }),
    });
    return { player, useLlm, log };
  });

  for (const { player, useLlm, log } of await Promise.all(runs)) {
    console.log(
      `\n===== ${player} (${useLlm ? 'real LLM' : 'stub LLM'}) =====`,
    );
    for (const r of log) {
      const t = `${(r.atMs / 1000).toFixed(1)}s`.padStart(7);
      if (r.call === 'deferReply') {
        console.log(`${t} deferReply()`);
        continue;
      }
      const files = r.files?.length
        ? ` + files: ${r.files.map((f) => `${f.name} (${f.bytes} bytes)`).join(', ')}`
        : '';
      const oneLine = (r.content ?? '').split('\n')[0];
      console.log(`${t} editReply: ${oneLine}${files}`);
    }
    const final = log[log.length - 1];
    if (final?.content !== undefined) {
      console.log(
        `\n--- final message content (${final.content.length} chars) ---\n${final.content}\n--- end ---`,
      );
    }
    for (const f of final?.files ?? []) {
      const path = join(OUT_DIR, f.name);
      await writeFile(path, f.buffer);
      console.log(`attachment: ${f.name}, ${f.bytes} bytes -> ${path}`);
    }
  }
}

main().catch((err) => {
  console.error('dry run failed:', err);
  process.exit(1);
});
