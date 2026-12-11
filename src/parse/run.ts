import { wclEnv } from '../config/wcl-env.js';
import {
  ANALYSIS_MAX_TOKENS,
  ANALYSIS_MODEL,
  completeWithUsage,
  type Completion,
  type CompleteOptions,
} from '../llm/anthropic.js';
import { loadTalentIndex } from '../sync/wcl/talent-index.js';
import {
  createBlizzardCache,
  loadItemCatalog,
  loadSpellInfo,
} from './blizzard-data.js';
import { ignoredBuffs } from './buffs.js';
import { createCache, hoursToMs, type CacheStats } from './cache.js';
import { compare, heroAbilityTrees, type ComparisonResult } from './compare.js';
import { AnalysisError, ParseInputError } from './errors.js';
import {
  selectGameData,
  unexplainedAuras,
  type SpellInfo,
} from './game-data.js';
import type { ItemCatalog } from './items.js';
import {
  DEFAULT_PAGE_CAP,
  loadComparisonSet,
  type ComparisonSet,
  type ParseProgress,
} from './pipeline.js';
import { postCheck, type PostCheckWarning } from './postcheck.js';
import {
  buildParseAnalysisPrompt,
  splitAnalysis,
  SUMMARY_DELIMITER,
} from './prompt.js';
import { renderReport, type RenderContext } from './render.js';
import { classTalentNames } from './sources.js';
import { loadTooltipIndex, type TooltipIndex } from './tooltips.js';
import { parseReportUrl, type ReportUrl } from './url.js';

export type Analyze = (
  system: string,
  user: string,
  options: CompleteOptions,
) => Promise<Completion>;

export interface RunParseOptions {
  url: string;
  player: string;
  /** Already clamped (`clampTop`). */
  top: number;
  pageCap?: number;
  ilvlBracket?: boolean;
  /** Stop after the tables: no Anthropic call. */
  noLlm?: boolean;
  /** Defaults to ANALYSIS_MODEL. */
  model?: string;
  /** Skip WCL cache reads (still writes). */
  refresh?: boolean;
  /** Detail lines and warnings (the CLI prints them to stderr). */
  log?: (message: string) => void;
  onProgress?: (progress: ParseProgress) => void;
  /** Swappable for dry runs; defaults to the Anthropic SDK call. */
  analyze?: Analyze;
}

export interface ParseAnalysis {
  completion: Completion;
  summary: string;
  breakdown: string;
  checks: PostCheckWarning[];
}

export interface ParseRunResult {
  report: ReportUrl;
  set: ComparisonSet;
  result: ComparisonResult;
  renderCtx: RenderContext;
  /** The rendered comparison tables (the whole report with --no-llm). */
  tables: string;
  analysis: ParseAnalysis | null;
  /** The full report file: analysis on top, tables beneath, post-check last. */
  markdown: string;
  wclCache: CacheStats;
  blizzardCache: CacheStats;
}

// 3,180 ability files; read once per process, not once per /zzparse run.
let tooltipIndex: Promise<TooltipIndex> | null = null;
function tooltips(): Promise<TooltipIndex> {
  tooltipIndex ??= loadTooltipIndex().catch((err: unknown) => {
    tooltipIndex = null;
    throw err;
  });
  return tooltipIndex;
}

/**
 * URL + player → comparison tables and (unless `noLlm`) Claude's
 * analysis. The one code path behind `npm run parse` and `/zzparse`;
 * callers own output (stdout/file vs Discord).
 */
export async function runParseAnalysis(
  opts: RunParseOptions,
): Promise<ParseRunResult> {
  const log = opts.log ?? (() => undefined);
  const onProgress = opts.onProgress ?? (() => undefined);
  const report = parseReportUrl(opts.url);
  const cache = createCache({ refresh: opts.refresh ?? false });
  const ctx = {
    cache,
    parseTtlMs: hoursToMs(wclEnv.WCL_CACHE_TTL_PARSE_HOURS),
    rankingsTtlMs: hoursToMs(wclEnv.WCL_CACHE_TTL_RANKINGS_HOURS),
  };
  const talentIndex = await loadTalentIndex();

  const set = await loadComparisonSet(ctx, {
    report,
    player: opts.player,
    top: opts.top,
    pageCap: opts.pageCap ?? DEFAULT_PAGE_CAP,
    ilvlBracket: opts.ilvlBracket ?? false,
    talentIndex,
    log,
    onProgress,
  });
  if (set.tops.length === 0) {
    throw new ParseInputError(
      'no-rankings',
      `No top parses could be loaded for ${set.spec.specName} ${set.spec.className} on ${set.fight.name}`,
    );
  }

  onProgress({ stage: 'game-data' });
  const blizzCache = createBlizzardCache();
  const profiles = [set.target.profile, ...set.tops.map((t) => t.profile)];
  let items: ItemCatalog | undefined;
  try {
    items = await loadItemCatalog(blizzCache, profiles);
  } catch (err) {
    log(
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
  let spells = new Map<number, SpellInfo | null>();
  try {
    spells = await loadSpellInfo(
      blizzCache,
      unexplainedAuras(result).flatMap((a) => (a.id !== null ? [a.id] : [])),
    );
  } catch (err) {
    log(`WARNING: spell tooltips unavailable (${(err as Error).message})`);
  }
  result.gameData = selectGameData({
    result,
    classSlug: set.spec.classSlug,
    target: set.target.profile,
    tops: set.tops.map((t) => t.profile),
    tooltips: await tooltips(),
    items: items ?? null,
    spells,
  });

  const renderCtx: RenderContext = {
    className: set.spec.className,
    specName: set.spec.specName,
    bossName: set.fight.name,
    difficulty: set.fight.difficulty ?? 0,
    kill: set.fight.kill === true,
    metric: set.spec.metric,
  };
  const tables = renderReport(result, renderCtx);

  let analysis: ParseAnalysis | null = null;
  let markdown = tables;
  if (!opts.noLlm) {
    const prompt = buildParseAnalysisPrompt(result, {
      ...renderCtx,
      requestedTop: opts.top,
    });
    const model = opts.model ?? ANALYSIS_MODEL;
    onProgress({ stage: 'analyzing', model });
    const analyze = opts.analyze ?? completeWithUsage;
    let completion: Completion;
    try {
      completion = await analyze(prompt.system, prompt.user, {
        model,
        maxTokens: ANALYSIS_MAX_TOKENS,
      });
    } catch (err) {
      throw new AnalysisError(
        `Analysis with ${model} failed: ${(err as Error).message}`,
        { cause: err },
      );
    }
    const { summary, breakdown } = splitAnalysis(completion.text);
    const checks = postCheck(summary, completion.text, prompt.user);
    analysis = { completion, summary, breakdown, checks };
    markdown = analysisMarkdown(analysis, tables);
  }

  return {
    report,
    set,
    result,
    renderCtx,
    tables,
    analysis,
    markdown,
    wclCache: cache.stats(),
    blizzardCache: blizzCache.stats(),
  };
}

export function analysisMarkdown(a: ParseAnalysis, tables: string): string {
  const parts = [
    `# Parse analysis (${a.completion.model})`,
    '',
    '## Summary',
    '',
    a.summary,
    '',
    SUMMARY_DELIMITER,
    '',
    a.breakdown || '_(no full breakdown returned)_',
    '',
    '---',
    '',
    tables,
  ];
  if (a.checks.length > 0) {
    parts.push(
      '## Post-check (automated, warnings only)',
      '',
      ...a.checks.map((w) => `- ${w.kind}: ${w.message}`),
      '',
    );
  }
  return parts.join('\n');
}
