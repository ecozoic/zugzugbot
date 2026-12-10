import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { wclEnv } from '../src/config/wcl-env.js';
import { ignoredBuffs } from '../src/parse/buffs.js';
import { createCache, hoursToMs } from '../src/parse/cache.js';
import { compare, heroAbilityTrees } from '../src/parse/compare.js';
import { loadRateLimit, type RateLimit } from '../src/parse/fetch.js';
import { DEFAULT_PAGE_CAP, loadComparisonSet } from '../src/parse/pipeline.js';
import { renderReport } from '../src/parse/render.js';
import { clampTop } from '../src/parse/resolve.js';
import { parseReportUrl } from '../src/parse/url.js';
import { loadTalentIndex } from '../src/sync/wcl/talent-index.js';

const USAGE =
  'Usage: npm run parse -- <wcl-report-url> <player-name> [--top N] [--page-cap N] [--ilvl-bracket] [--no-llm] [--refresh]';

const REPORT_DIR = 'tmp/parse-reports';

interface Args {
  url: string;
  player: string;
  top: number;
  pageCap: number;
  ilvlBracket: boolean;
  noLlm: boolean;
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
    } else if (a.startsWith('--')) {
      fail(`Unknown flag: ${a}`);
    } else {
      positional.push(a);
    }
  }
  const [url, player] = positional;
  if (!url || !player || positional.length > 2) fail('Expected <url> <player>');
  return { url, player, top, pageCap, ilvlBracket, noLlm, refresh };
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
  const report = parseReportUrl(args.url);
  const cache = createCache({ refresh: args.refresh });
  const ctx = {
    cache,
    parseTtlMs: hoursToMs(wclEnv.WCL_CACHE_TTL_PARSE_HOURS),
    rankingsTtlMs: hoursToMs(wclEnv.WCL_CACHE_TTL_RANKINGS_HOURS),
  };
  const talentIndex = await loadTalentIndex();
  const before = await rateLimitOrNull();

  const set = await loadComparisonSet(ctx, {
    report,
    player: args.player,
    top: args.top,
    pageCap: args.pageCap,
    ilvlBracket: args.ilvlBracket,
    talentIndex,
    log: (m) => console.error(m),
  });
  for (const w of set.warnings) console.error(`WARNING: ${w}`);
  for (const s of set.skipped) {
    console.error(
      `skipped ${s.ranking.name} (${s.ranking.report.code}): ${s.reason}`,
    );
  }

  const result = compare({
    target: set.target.profile,
    tops: set.tops.map((t) => t.profile),
    setKind: set.setKind,
    ...(set.setNote !== undefined ? { setNote: set.setNote } : {}),
    scan: set.scan,
    buildChoice: set.buildChoice,
    heroAbilityTrees: heroAbilityTrees(talentIndex, set.spec.classSlug),
    ignoredBuffs: ignoredBuffs(
      talentIndex,
      set.spec.classSlug,
      set.target.profile,
    ),
  });
  const markdown = renderReport(result, {
    className: set.spec.className,
    specName: set.spec.specName,
    bossName: set.fight.name,
    difficulty: set.fight.difficulty ?? 0,
    kill: set.fight.kill === true,
    metric: set.spec.metric,
  });

  console.log(markdown);
  if (!args.noLlm) {
    console.log(
      '_LLM analysis (5d-3) is not implemented yet; showing the numeric comparison only._',
    );
  }

  await mkdir(REPORT_DIR, { recursive: true });
  const path = join(
    REPORT_DIR,
    reportFileName(report.code, set.fight.id, set.target.profile.player),
  );
  await writeFile(path, markdown);
  console.error(`\nReport written to ${path}`);

  const s = cache.stats();
  console.error(
    `WCL cache: ${s.hits} hit, ${s.misses} miss, ${s.expired} expired, ${s.staleFallbacks} stale-fallback`,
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
