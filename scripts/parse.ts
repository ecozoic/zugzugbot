import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { blizzardRequestCount } from '../src/apis/blizzard/index.js';
import type { Completion } from '../src/llm/anthropic.js';
import { loadRateLimit, type RateLimit } from '../src/parse/fetch.js';
import { DEFAULT_PAGE_CAP } from '../src/parse/pipeline.js';
import {
  SUMMARY_MAX_CHARS,
  SUMMARY_TARGET_CHARS,
} from '../src/parse/prompt.js';
import { clampTop } from '../src/parse/resolve.js';
import { runParseAnalysis } from '../src/parse/run.js';

const USAGE =
  'Usage: npm run parse -- <wcl-report-url> <player-name> [--top N] [--page-cap N] [--ilvl-bracket] [--no-llm] [--model <id>] [--refresh]';

const REPORT_DIR = 'tmp/parse-reports';

// USD per million tokens (input, output), for the cost line only.
const PRICES: Record<string, [number, number]> = {
  'claude-opus-5-5': [4, 20],
  'claude-sonnet-5-5': [2, 10],
};

interface Args {
  url: string;
  player: string;
  top: number;
  pageCap: number;
  ilvlBracket: boolean;
  noLlm: boolean;
  /** Set only by --model; otherwise ANALYSIS_MODEL. */
  model: string | null;
  refresh: boolean;
}

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(1);
}

function parseArgs(): Args {
  const argv = process.argv.slice(2);
  const positional: string[] = [];
  let top = 10;
  let pageCap = DEFAULT_PAGE_CAP;
  let ilvlBracket = false;
  let noLlm = false;
  let model: string | null = null;
  let refresh = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--top') {
      const next = Number(argv[++i]);
      if (!Number.isFinite(next)) fail('--top requires a number');
      top = clampTop(next);
    } else if (a === '--page-cap') {
      const next = Number(argv[++i]);
      if (!Number.isInteger(next) || next < 1) {
        fail('--page-cap requires a positive integer');
      }
      pageCap = next;
    } else if (a === '--ilvl-bracket') {
      ilvlBracket = true;
    } else if (a === '--refresh') {
      refresh = true;
    } else if (a === '--no-llm') {
      noLlm = true;
    } else if (a === '--model') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) fail('--model requires a model id');
      model = next;
    } else if (a.startsWith('--')) {
      fail(`Unknown flag: ${a}`);
    } else {
      positional.push(a);
    }
  }
  const [url, player] = positional;
  if (!url || !player || positional.length > 2) fail('Expected <url> <player>');
  return { url, player, top, pageCap, ilvlBracket, noLlm, model, refresh };
}

function costLine(c: Completion): string {
  const tokens = `${c.inputTokens} in / ${c.outputTokens} out tokens`;
  const price = PRICES[c.model];
  if (!price) return `Anthropic: ${c.model}, ${tokens}`;
  const usd = (c.inputTokens * price[0] + c.outputTokens * price[1]) / 1e6;
  return `Anthropic: ${c.model}, ${tokens}, ~$${usd.toFixed(3)}`;
}

async function rateLimitOrNull(): Promise<RateLimit | null> {
  try {
    return await loadRateLimit();
  } catch (err) {
    console.error(`(could not read WCL rate limit: ${(err as Error).message})`);
    return null;
  }
}

function reportFileName(code: string, fightId: number, player: string): string {
  const safePlayer = player.replace(/[^\p{L}\p{N}_-]+/gu, '_');
  return `${code}-${fightId}-${safePlayer}.md`;
}

async function main(): Promise<void> {
  const args = parseArgs();
  const before = await rateLimitOrNull();

  const run = await runParseAnalysis({
    url: args.url,
    player: args.player,
    top: args.top,
    pageCap: args.pageCap,
    ilvlBracket: args.ilvlBracket,
    noLlm: args.noLlm,
    refresh: args.refresh,
    ...(args.model !== null ? { model: args.model } : {}),
    log: (m) => console.error(m),
    onProgress: (p) => {
      if (p.stage === 'analyzing') {
        console.error(`Running analysis with ${p.model}...`);
      }
    },
  });
  const { set } = run;
  for (const w of set.warnings) console.error(`WARNING: ${w}`);
  for (const s of set.skipped) {
    console.error(
      `skipped ${s.ranking.name} (${s.ranking.report.code}): ${s.reason}`,
    );
  }

  if (!run.analysis) {
    console.log(run.tables);
  } else {
    const { completion, summary, breakdown, checks } = run.analysis;
    if (completion.stopReason === 'max_tokens') {
      console.error('WARNING: analysis hit max_tokens and is truncated');
    }
    if (breakdown === '') {
      console.error('WARNING: no summary delimiter in the analysis output');
    }
    if (summary.length > SUMMARY_MAX_CHARS) {
      console.error(
        `WARNING: summary is ${summary.length} chars (limit ${SUMMARY_MAX_CHARS}, target ~${SUMMARY_TARGET_CHARS})`,
      );
    }
    console.log(summary);
    console.error(costLine(completion));
    for (const w of checks) {
      console.error(`POST-CHECK (${w.kind}): ${w.message}`);
    }
  }

  await mkdir(REPORT_DIR, { recursive: true });
  const base = reportFileName(
    run.report.code,
    set.fight.id,
    set.target.profile.player,
  );
  // --model runs get their own file so model outputs can be compared side by side.
  const path = join(
    REPORT_DIR,
    args.model && !args.noLlm
      ? base.replace(/\.md$/, `-${args.model}.md`)
      : base,
  );
  await writeFile(path, run.markdown);
  console.error(`\nReport written to ${path}`);

  const s = run.wclCache;
  console.error(
    `WCL cache: ${s.hits} hit, ${s.misses} miss, ${s.expired} expired, ${s.staleFallbacks} stale-fallback`,
  );
  const b = run.blizzardCache;
  console.error(
    `Blizzard data: ${b.hits} cached, ${b.misses + b.expired} loaded, ${blizzardRequestCount()} API requests`,
  );
  const after = await rateLimitOrNull();
  if (before && after) {
    // The window can reset mid-run, which makes the difference meaningless.
    const spent = after.pointsSpentThisHour - before.pointsSpentThisHour;
    console.error(
      spent >= 0
        ? `WCL points: ~${spent.toFixed(1)} this run (${after.pointsSpentThisHour.toFixed(1)}/${after.limitPerHour} this hour)`
        : `WCL points: window reset during the run (${after.pointsSpentThisHour.toFixed(1)}/${after.limitPerHour} this hour)`,
    );
  }
}

main().catch((err) => {
  console.error('parse failed:', (err as Error).message);
  process.exit(1);
});
