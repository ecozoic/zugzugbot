import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { wclEnv } from '../src/config/wcl-env.js';
import { blizzardRequestCount } from '../src/apis/blizzard/index.js';
import {
  createBlizzardCache,
  loadItemCatalog,
  loadSpellInfo,
} from '../src/parse/blizzard-data.js';
import { ignoredBuffs } from '../src/parse/buffs.js';
import {
  selectGameData,
  unexplainedAuras,
  type SpellInfo,
} from '../src/parse/game-data.js';
import type { ItemCatalog } from '../src/parse/items.js';
import { loadTooltipIndex } from '../src/parse/tooltips.js';
import { createCache, hoursToMs } from '../src/parse/cache.js';
import { compare, heroAbilityTrees } from '../src/parse/compare.js';
import { loadRateLimit, type RateLimit } from '../src/parse/fetch.js';
import { DEFAULT_PAGE_CAP, loadComparisonSet } from '../src/parse/pipeline.js';
import { postCheck } from '../src/parse/postcheck.js';
import { renderReport } from '../src/parse/render.js';
import { clampTop } from '../src/parse/resolve.js';
import { classTalentNames } from '../src/parse/sources.js';
import { parseReportUrl } from '../src/parse/url.js';
import { loadTalentIndex } from '../src/sync/wcl/talent-index.js';
import {
  ANALYSIS_MAX_TOKENS,
  ANALYSIS_MODEL,
  completeWithUsage,
  type Completion,
} from '../src/llm/anthropic.js';
import {
  buildParseAnalysisPrompt,
  splitAnalysis,
  SUMMARY_DELIMITER,
  SUMMARY_MAX_CHARS,
  SUMMARY_TARGET_CHARS,
} from '../src/parse/prompt.js';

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

function analysisMarkdown(c: Completion, tables: string): string {
  const { summary, breakdown } = splitAnalysis(c.text);
  return [
    `# Parse analysis (${c.model})`,
    '',
    '## Summary',
    '',
    summary,
    '',
    SUMMARY_DELIMITER,
    '',
    breakdown || '_(no full breakdown returned)_',
    '',
    '---',
    '',
    tables,
  ].join('\n');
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

  const blizzCache = createBlizzardCache();
  const profiles = [set.target.profile, ...set.tops.map((t) => t.profile)];
  let items: ItemCatalog | undefined;
  try {
    items = await loadItemCatalog(blizzCache, profiles);
  } catch (err) {
    console.error(
      `WARNING: item data unavailable (${(err as Error).message}); item effects fall back to icons`,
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
    role: set.spec.role,
    ...(set.healerFilter ? { healerFilter: set.healerFilter } : {}),
    classTalents: classTalentNames(talentIndex, set.spec.classSlug),
    ignoredBuffs: ignoredBuffs(
      talentIndex,
      set.spec.classSlug,
      set.target.profile,
    ),
    ...(items ? { items } : {}),
  });
  const tooltips = await loadTooltipIndex();
  let spells = new Map<number, SpellInfo | null>();
  try {
    spells = await loadSpellInfo(
      blizzCache,
      unexplainedAuras(result).flatMap((a) => (a.id !== null ? [a.id] : [])),
    );
  } catch (err) {
    console.error(
      `WARNING: spell tooltips unavailable (${(err as Error).message})`,
    );
  }
  result.gameData = selectGameData({
    result,
    classSlug: set.spec.classSlug,
    target: set.target.profile,
    tops: set.tops.map((t) => t.profile),
    tooltips,
    items: items ?? null,
    spells,
  });

  const renderCtx = {
    className: set.spec.className,
    specName: set.spec.specName,
    bossName: set.fight.name,
    difficulty: set.fight.difficulty ?? 0,
    kill: set.fight.kill === true,
    metric: set.spec.metric,
  };
  const tables = renderReport(result, renderCtx);

  let markdown = tables;
  if (args.noLlm) {
    console.log(tables);
  } else {
    const prompt = buildParseAnalysisPrompt(result, {
      ...renderCtx,
      requestedTop: args.top,
    });
    const model = args.model ?? ANALYSIS_MODEL;
    console.error(`Running analysis with ${model}...`);
    const completion = await completeWithUsage(prompt.system, prompt.user, {
      model,
      maxTokens: ANALYSIS_MAX_TOKENS,
    });
    if (completion.stopReason === 'max_tokens') {
      console.error('WARNING: analysis hit max_tokens and is truncated');
    }
    const { summary, breakdown } = splitAnalysis(completion.text);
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
    markdown = analysisMarkdown(completion, tables);
    const checks = postCheck(summary, completion.text, prompt.user);
    for (const w of checks)
      console.error(`POST-CHECK (${w.kind}): ${w.message}`);
    if (checks.length > 0) {
      markdown += [
        '',
        '## Post-check (automated, warnings only)',
        '',
        ...checks.map((w) => `- ${w.kind}: ${w.message}`),
        '',
      ].join('\n');
    }
  }

  await mkdir(REPORT_DIR, { recursive: true });
  const base = reportFileName(
    report.code,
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
  await writeFile(path, markdown);
  console.error(`\nReport written to ${path}`);

  const s = cache.stats();
  console.error(
    `WCL cache: ${s.hits} hit, ${s.misses} miss, ${s.expired} expired, ${s.staleFallbacks} stale-fallback`,
  );
  const b = blizzCache.stats();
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
