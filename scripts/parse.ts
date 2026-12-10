import { wclEnv } from '../src/config/wcl-env.js';
import { createCache, hoursToMs } from '../src/parse/cache.js';
import {
  loadComparisonSet,
  type ComparisonSet,
} from '../src/parse/pipeline.js';
import type { ParseProfile } from '../src/parse/profile.js';
import { clampTop } from '../src/parse/resolve.js';
import { parseReportUrl } from '../src/parse/url.js';
import { loadTalentIndex } from '../src/sync/wcl/talent-index.js';

const USAGE =
  'Usage: npm run parse -- <wcl-report-url> <player-name> [--top N] [--ilvl-bracket] [--no-llm] [--refresh]';

interface Args {
  url: string;
  player: string;
  top: number;
  ilvlBracket: boolean;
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
  let ilvlBracket = false;
  let refresh = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--top') {
      const next = Number(argv[++i]);
      if (!Number.isFinite(next)) fail('--top requires a number');
      top = clampTop(next);
    } else if (a === '--ilvl-bracket') {
      ilvlBracket = true;
    } else if (a === '--refresh') {
      refresh = true;
    } else if (a === '--no-llm') {
      // Accepted for forward-compat: 5d-1 never calls the LLM.
    } else if (a.startsWith('--')) {
      fail(`Unknown flag: ${a}`);
    } else {
      positional.push(a);
    }
  }
  const [url, player] = positional;
  if (!url || !player || positional.length > 2) fail('Expected <url> <player>');
  return { url, player, top, ilvlBracket, refresh };
}

const fmtInt = (n: number): string => Math.round(n).toLocaleString('en-US');
const fmt1 = (n: number): string => n.toFixed(1);

function fmtTime(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function pad(s: string, width: number): string {
  return s.length >= width ? s : s + ' '.repeat(width - s.length);
}

function printTarget(set: ComparisonSet): void {
  const p = set.target.profile;
  const f = set.fight;
  console.log('');
  console.log(
    `=== Target: ${p.player} — ${set.spec.specName} ${set.spec.className} — ${f.name} (${f.kill ? 'kill' : 'wipe'}, difficulty ${f.difficulty}) ===`,
  );
  console.log(
    `Duration ${fmtTime(p.durationMs)} | ${set.spec.metric.toUpperCase()} ${fmtInt(p.amount)} | Active ${fmt1(p.activeTimePct)}% | CPM ${fmt1(p.cpm)}`,
  );
  if (set.target.combatantInfoMissing) {
    console.log('CombatantInfo: unavailable (no ilvl/stats/talents)');
  } else {
    const s = p.stats;
    console.log(
      `ilvl ${p.itemLevel ?? '?'}` +
        (s
          ? ` | primary ${fmtInt(s.primary)} crit ${fmtInt(s.crit)} haste ${fmtInt(s.haste)} mastery ${fmtInt(s.mastery)} vers ${fmtInt(s.vers)}`
          : ''),
    );
    const talents = p.talents ?? [];
    const named = talents.filter((t) => t.name).length;
    console.log(`Talents: ${named}/${talents.length} resolved to names`);
  }

  console.log('\nTop abilities (by amount):');
  console.log(
    `  ${pad('ability', 28)} ${pad('casts', 6)} ${pad('cpm', 6)} share`,
  );
  for (const a of p.abilities.slice(0, 12)) {
    console.log(
      `  ${pad(a.name, 28)} ${pad(String(a.casts), 6)} ${pad(fmt1(a.cpm), 6)} ${fmt1(a.sharePct)}%`,
    );
  }

  console.log('\nCooldowns (detected from top set, median spacing >= 45s):');
  if (p.cooldowns.length === 0) console.log('  (none)');
  for (const c of p.cooldowns) {
    const uses = c.useTimesMs.map(fmtTime).join(' ');
    console.log(`  ${pad(c.name, 28)} ${c.useTimesMs.length}x  ${uses}`);
  }

  console.log('\nBuff uptimes (top 12):');
  for (const b of p.buffUptimes.slice(0, 12)) {
    console.log(`  ${pad(b.name, 28)} ${fmt1(b.uptimePct)}%`);
  }

  console.log(`\nDeaths: ${p.deaths.length === 0 ? 'none' : ''}`);
  for (const d of p.deaths) {
    console.log(`  ${fmtTime(d.atMs)} ${d.killingAbility ?? '(unknown)'}`);
  }
}

function summarize(p: ParseProfile, missing: boolean): string {
  const cds = p.cooldowns
    .map((c) => `${c.name.split(' ')[0]}:${c.useTimesMs.length}`)
    .join(' ');
  return [
    pad(p.player, 16),
    pad(fmtInt(p.amount), 9),
    pad(fmtTime(p.durationMs), 6),
    pad(`${fmt1(p.activeTimePct)}%`, 7),
    pad(fmt1(p.cpm), 6),
    pad(missing ? 'n/a' : String(p.itemLevel ?? '?'), 6),
    pad(missing ? 'n/a' : String(p.talents?.length ?? 0), 4),
    pad(String(p.deaths.length), 3),
    cds,
  ].join(' ');
}

function printTops(set: ComparisonSet): void {
  console.log(
    `\n=== Top ${set.tops.length} parses${set.bracket !== undefined ? ` (ilvl bracket ${set.bracket})` : ''} ===`,
  );
  console.log(
    `  ${['player', 'amount', 'dur', 'active', 'cpm', 'ilvl', 'tal', 'dth', 'cooldown uses'].map((h, i) => pad(h, [16, 9, 6, 7, 6, 6, 4, 3, 0][i]!)).join(' ')}`,
  );
  console.log(
    `  ${summarize(set.target.profile, set.target.combatantInfoMissing)}  <- target`,
  );
  for (const t of set.tops) {
    console.log(`  ${summarize(t.profile, t.combatantInfoMissing)}`);
  }
  const missing = set.tops.filter((t) => t.combatantInfoMissing).length;
  console.log(
    `\nLoaded ${set.tops.length} top parses; ${missing} without CombatantInfo; ${set.skipped.length} skipped`,
  );
  for (const s of set.skipped) {
    console.log(
      `  skipped ${s.ranking.name} (${s.ranking.report.code}): ${s.reason}`,
    );
  }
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

  const set = await loadComparisonSet(ctx, {
    report,
    player: args.player,
    top: args.top,
    ilvlBracket: args.ilvlBracket,
    talentIndex,
    log: (m) => console.error(m),
  });

  for (const w of set.warnings) console.log(`WARNING: ${w}`);
  printTarget(set);
  printTops(set);

  const s = cache.stats();
  console.log(
    `\nWCL cache: ${s.hits} hit, ${s.misses} miss, ${s.expired} expired, ${s.staleFallbacks} stale-fallback`,
  );
}

main().catch((err) => {
  console.error('parse failed:', (err as Error).message);
  process.exit(1);
});
