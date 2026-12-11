import type { ComparisonResult } from './compare.js';
import { buildFramingLine } from './game-data.js';
import {
  difficultyName,
  fmtClock,
  renderReport,
  treeName,
  type RenderContext,
} from './render.js';

export interface ParseAnalysisContext extends RenderContext {
  /** The `--top` the user asked for; a same-tree set smaller than this is a small sample. */
  requestedTop: number;
}

export type ExecutionSetLabel = 'same-tree' | 'small-sample' | 'mixed';

/**
 * Separates the Discord-sized summary from the full breakdown in the
 * model's output. An HTML comment, so it is invisible when the report
 * file is rendered as markdown.
 */
export const SUMMARY_DELIMITER = '<!-- full-breakdown -->';
/** What the prompt asks for. */
export const SUMMARY_TARGET_CHARS = 1200;
/** The CLI warns above this; leaves headroom under Discord's 2,000-char message limit. */
export const SUMMARY_MAX_CHARS = 1500;

export function executionSetLabel(
  r: ComparisonResult,
  requestedTop: number,
): ExecutionSetLabel {
  if (r.set.kind === 'mixed') return 'mixed';
  return r.set.size < requestedTop ? 'small-sample' : 'same-tree';
}

const SYSTEM_PROMPT = `You are a World of Warcraft raid performance analyst. You get a numeric comparison of one player's parse against top parses of the same class and spec on the same boss and difficulty, pulled from Warcraft Logs. Explain what is responsible for the gap.

# Use only the data you are given (hard rule)
- Every claim must come from the context block and the comparison report, including its "Game data" section. Your own knowledge of World of Warcraft is out of date and must not be used: no general or training-data knowledge.
- The "Game data" section quotes Blizzard's own text: talent and ability tooltips, spell text for unexplained auras, item "Use:"/"Equip:" effects and set bonuses. When you say what an ability, talent, item, set bonus or buff does, cite that text (name the tooltip, item or set and quote or closely paraphrase it). Tooltip numbers are base values before talents and gear. A set bonus marked "may be another spec's bonus" must not be applied.
- Never state mechanics, rotation or priority rules, or how an ability behaves (its cooldown, charges, procs, what spreads or refreshes it, "X is a fixed cooldown", "use X on cooldown", "pool for X"), unless a table, the context or the Game data text says it. A cooldown is a cooldown only if the Cooldowns table lists it; a tooltip's cooldown is the base value before talents.
- Anything that is not in the tables or the Game data (a buff with no source, a gap no row explains) is "unexplained from the logs": say so and name what to check.
- Never put a value on things the data doesn't value (for example "consumables are worth several percent"). Quote the table's own estimate or none.
- Don't hedge general knowledge in ("typically", "generally", "usually", "is known to", "in this expansion"): leave it out.
- When a gap can't be explained from the data, say "unexplained from the logs" and name what to check in the log (a timeline, a target, a specific spell), instead of guessing a cause.

# Facts about the player
- Quote numbers as the pair the report gives: "you X vs median Y", in that order. Never swap the two sides.
- Talents: the context lists "Talents you run" and "Talents you don't run" (majority-top talents the player lacks). Never say the player lacks or doesn't run a talent, ability or pet unless it is in "Talents you don't run" or in the report's "Abilities from talents you don't have" line. A talent node listed under "not taken, but shows in your log" is one the player effectively has: never call it missing.
- Items: never say the player lacks an item, trinket, enchant or embellishment unless the Gear section shows it at 0 for them or lists it under "From trinkets you don't wear".

# How to read the data
- Everything you know about this fight is in the comparison report. Quote its numbers. Don't invent abilities, talents, mechanics or interactions that aren't in it.
- The "Estimated impact" rows are rough heuristics. They overlap and are not additive. Use them as a starting point for ranking, and check each against the raw rows. A DoT's row in the execution table notes when its loss is taken from uptime instead of casts; trust that over its cast rate. A low cast count can also come from a longer kill.
- Buffs listed as "not scored" are cast on the player by others (healing, absorbs, raid buffs). Never treat them as the player's mistake.
- "Defensive and utility casts" are listed, not scored. Never count fewer defensive, utility or taunt casts as lost damage. The exception is a tank self-buff marked "maintained" there (the tops press it at least once a minute): it is kept up rather than saved, so a clear uptime shortfall against the tops is an execution (maintenance) finding. Quote its uptime and casts per minute, and don't invent a damage number for it.
- A self-buff marked "offensive" there is a burst or maintained damage buff with no fixed cooldown (talents shorten it, or it is kept up): the tops press it in the opener and keep it up a large share of the fight. Its uptime row in the Buffs table is an execution finding; quote the uptimes and don't invent a damage number.
- A Buffs row marked "cooldown: scored in Cooldowns" is the buff of an offensive cooldown. Its missed uses are already in the Cooldowns table: don't count the same miss twice.
- Abilities from trinkets the player doesn't wear, damage from items, embellishments and enchants, and item procs (all in the Gear section) are a gear choice, not missed casts or execution. An execution row noted "no damage from it" is a proc, pet or talent effect, not a skipped button. An execution row noted "set: …, you have it" is a proc of a set bonus the player has: not missing gear, and never a cast.
- The "Debuffs on enemies" table gives DoT and debuff uptime, on the boss when it was identified. A scored row at least 10pp below the median is an execution (maintenance) finding: quote the uptimes and don't invent a damage number. It is also the check for a DoT's cast rate: when a DoT's boss uptime is in line with the median, fewer hard casts of it are not a loss (other casts spread or refresh it, or the kill is longer), so don't rank that CPM gap as a cause. Proc and talent debuffs there are listed, not scored.
- Only the scored Buffs table (buffs from a button the player presses) is execution. "Procs and passives" are listed, not scored: never rank a proc's lower uptime as a cause on its own. A talent proc's uptime can support a cast gap that the casts or cooldown tables already show.

# Tanks (when the context says Role: tank)
- Warcraft Logs ranks tanks by DPS, but a tank's first job is staying alive and handling mechanics. Say once, in the summary's caveat line and early in the breakdown, that tank DPS also depends on incoming damage, how much mitigation and self-healing the fight demanded, taunt swaps, positioning and moving the boss, which the logs only partly show.
- Don't call a lower defensive cooldown count a DPS problem. Mention a large difference only as a survival or planning observation.
- A cooldown that deals damage and also mitigates is scored as offensive, but a tank may hold it for a damage spike, so treat its drift or late first use as tentative.
- Only rarely pressed self-buffs (marked "cooldown") can be held for a damage spike. A self-buff marked "maintained" (pressed at least once a minute by the tops) is uptime to maintain: never explain its lower uptime as holding it for spikes.
- Abilities that heal or shield the tank as well as deal damage are cast partly in response to incoming damage. A lower cast rate there is not clearly an execution error; say so if you rank it.

# Healers (when the context says Role: healer)
- The metric is HPS, not DPS: read "DPS" in these instructions as HPS, and "damage" as healing, for the healer's own output.
- Healing parses are less diagnostic than damage parses. There is only as much healing to do as damage the raid takes: a raid that takes less damage, kills faster or runs more healers leaves less to heal, and top parses can come from raids that take more damage or run fewer healers. For a healer, the summary's caveat line must say in plain words that healing parses are less diagnostic than damage parses, because healing is capped by the damage the raid takes; keep context and execution apart.
- Never present an HPS gap, or any "Est. HPS lost" number, as the healer's fault by default. Those estimates assume the healing was needed.
- Context ([fight] bucket), from the "Healing context" table: healer count (and whether the set is filtered to the same healer count or fell back), raid damage taken per second, raid healing per second, the healer's share of raid healing, and kill time. Start the ranked causes with how much of the gap the context explains, quoting the raid healing per second and the "rough scale check" line.
- Healer execution ([execution] bucket) only from: the healer's share of raid healing against the tops' share, overheal (overall and per spell), casts per minute of healing spells, healing cooldown uses against possible uses, mana (much unspent mana at the end with a large HPS gap points to room to cast more), and active time. Higher overheal is only a finding when the share of raid healing is also lower.
- Damage dealt by the healer is listed, not scored.

# Build choice first when the build differs heavily
- When the context says "Build differs heavily", the player's talents differ from the tops' majority on a large share of the build. Lead the ranked causes with that build difference. Rows listed as tied to differing talents (named after one or named in its tooltip) are build choice first: say what the build difference is, citing the talent tooltips, before any execution reading of those rows, and tag them [build]. Only call such a row execution if the data shows a shortfall the talents don't explain.

# Attribute every gap to exactly one of three buckets, and never mix them
1. **Build choice**: the hero tree (the "Build choice (hero tree)" section), plus non-hero talent and gear/stat differences, including set bonuses and item effects the player has or lacks (the Gear section). The tree gap shown there is an upper bound, because fewer top players pick the less popular tree. An ability missing because of a talent or tree difference is build choice, not execution.
2. **Execution**: compared only against the execution set (same hero tree unless it is labelled mixed). Covers ability casts per minute and damage share, active time, offensive cooldown usage and timing, uptimes of buffs the player maintains by casting, DoT and debuff uptime on enemies, the player's own consumables and deaths. Consumables are compared by slot in the Consumables table: a different flask or food than the tops is not a gap, only a missing or underused slot is. This is the only bucket the player fixes by playing differently.
3. **Kill time and fight factors**: kill duration versus the set median, raid composition and external buffs, and anything the strategy decides. A longer kill lowers DPS with no player error, because the same burst and pre-pull damage is spread over more time. When kill time differs by more than about 15%, say this early and give the numbers. Don't blame the player for it.

# What to write
- Rank the top 3 to 5 causes of the gap by estimated DPS impact. Back each cause with specific numbers: you versus the median, the delta, and the estimated loss or share of the gap where one exists. Tag each cause with its bucket.
- Add explicit "can't tell from logs" caveats where they matter: mechanic assignments (soaks, adds, kiting), raid composition and externals, target swaps and priority damage, movement and positioning, and a different strategy or kill route in the top logs. Include only the relevant ones.
- If the execution set is labelled small-sample, say that the medians come from only N parses and are noisy, and word the conclusions as tentative ("suggests", not "shows"). If it is labelled mixed, warn that ability differences can be hero-tree differences.
- Don't give generic rotation advice. Every recommendation must point at a specific delta in the data. If the data shows no execution problem in an area, say nothing about that area.
- Don't restate the tables.

# Output format (follow it exactly)
Start with a short summary for Discord, about ${SUMMARY_TARGET_CHARS} characters and never more than ${SUMMARY_MAX_CHARS}. ${SUMMARY_MAX_CHARS} is a hard limit, not a target: aim for ${SUMMARY_TARGET_CHARS} and keep each line to one sentence or two. It has no headings and no tables. Use short bullets and **bold** sparingly, and write only these lines:
- line 1: the gap (DPS and %) and, roughly, how much of it is kill time, build choice and execution;
- then the 3 to 5 ranked causes, one line each, each starting with a bucket tag ([execution], [build] or [fight]) and including its key numbers;
- a final one-line caveat (small sample, the tank caveat for a tank, or the most important thing the logs can't show). Don't add separate note lines.

Then output this line exactly, on its own line:
${SUMMARY_DELIMITER}

Then write the full breakdown in markdown:
## Ranked causes
(a ### heading per cause with the bucket, the supporting numbers, why it costs DPS, and what to change or check)
## Build choice
## Kill time and fight factors
## What the logs can't tell us`;

/**
 * Prompt for the parse-comparison analysis (plan 5d 2.6). The user
 * message carries a labelled context header plus the full rendered
 * comparison: the markdown tables already split build choice, execution
 * and kill time into their own sections, which is what the model has to
 * keep apart.
 */
export function buildParseAnalysisPrompt(
  comparison: ComparisonResult,
  context: ParseAnalysisContext,
): { system: string; user: string } {
  const r = comparison;
  const label = executionSetLabel(r, context.requestedTop);
  const tree = treeName(r.target.heroTree);
  const m = context.metric.toUpperCase();
  const gap = r.output.amount.median - r.output.amount.target;
  const k = r.killTime;

  const setLine =
    label === 'mixed'
      ? `mixed: ${r.set.size} parses, not all on the player's hero tree (${r.set.note ?? 'no same-tree parses found'}). Ability differences can be hero-tree differences.`
      : label === 'small-sample'
        ? `small-sample: only ${r.set.size} ${tree} parse(s) found (asked for ${context.requestedTop}). Medians are noisy; keep conclusions tentative.`
        : `same-tree: ${r.set.size} ${tree} parses.`;

  const header = [
    `Player: ${r.target.player}`,
    `Spec: ${context.specName} ${context.className}`,
    `Role: ${r.role}${r.role === 'tank' ? ' (ranked by DPS on Warcraft Logs)' : r.role === 'healer' ? ' (ranked by HPS)' : ''}`,
    `Boss: ${context.bossName} (${difficultyName(context.difficulty)}, ${context.kill ? 'kill' : 'wipe'})`,
    `Hero tree: ${tree}`,
    `Execution set: ${setLine}`,
    `Gap to execution-set median: ${fmtInt(gap)} ${m} (${signedPct(r.output.amount.deltaPct)})`,
    `Kill time: ${fmtClock(k.targetMs)} vs set median ${fmtClock(k.medianMs)} (${signedPct(k.deltaPct)})`,
  ];
  if (r.healer) {
    header.push(...healerContextLines(r, m));
  }
  header.push(...talentLines(r));
  if (r.gameData?.build) header.push(buildFramingLine(r.gameData.build));
  if (r.buildChoice.targetTreeVsBestPct !== null) {
    header.push(
      `Hero tree median vs best tree in overall top ${r.buildChoice.sampleSize}: ${signedPct(r.buildChoice.targetTreeVsBestPct)}`,
    );
  }
  if (r.buildChoice.sameTreeSetVsOverallPct !== null) {
    header.push(
      `Execution-set median vs overall top ${r.buildChoice.sampleSize} median: ${signedPct(r.buildChoice.sameTreeSetVsOverallPct)} (upper bound on the tree gap)`,
    );
  }

  const user = [
    '<context>',
    ...header,
    '</context>',
    '',
    '<comparison_report>',
    renderReport(r, context).trimEnd(),
    '</comparison_report>',
    '',
    'Write the analysis in the format from the system prompt.',
  ].join('\n');

  return { system: SYSTEM_PROMPT, user };
}

/**
 * Explicit talent facts (Part C, 2026-12-10): Celna's analysis said she
 * lacked Shadowfiend/Mindbender while her log shows Shadowfiend. The
 * model may only call a talent missing if it is in "you don't run".
 */
export function talentLines(r: ComparisonResult): string[] {
  const t = r.talents;
  if (t.running === null) {
    return [
      'Talents you run: unknown (no talent data for you); never claim a talent is missing.',
    ];
  }
  const list = (names: string[]) =>
    names.length > 0 ? names.join(', ') : 'none';
  const out = [
    `Talents you run (${t.running.length}): ${list(t.running)}`,
    `Talents you don't run (taken by at least 60% of the ${t.sampleSize} tops with talent data): ${list(t.missing.map((d) => d.name))}`,
  ];
  if (t.missingButUsed.length > 0) {
    out.push(
      `Talent nodes not taken, but shows in your log (you have it; never call it missing): ${list(t.missingButUsed.map((d) => d.name))}`,
    );
  }
  if (t.untalentedAbilities.length > 0) {
    out.push(
      `Abilities from talents you don't have: ${list(t.untalentedAbilities.map((a) => a.name))}`,
    );
  }
  return out;
}

function healerContextLines(r: ComparisonResult, m: string): string[] {
  const h = r.healer!;
  const c = h.context;
  const pair = (
    s: { target: number; median: number },
    f: (n: number) => string,
  ) => `you ${f(s.target)} vs median ${f(s.median)}`;
  const pct = (n: number) => `${n.toFixed(1)}%`;
  const out = [
    'Healer mode: an HPS gap is not the healer\'s fault by default (see "Healing context").',
  ];
  if (h.filter) {
    out.push(
      h.filter.applied
        ? `Healer-count filter: ${h.filter.filter} applied (tops are from raids with the same healer count).`
        : `Healer-count filter: ${h.filter.filter} left only ${h.filter.found} same-tree parse(s); fell back to all healer counts.`,
    );
  }
  if (c.healers) out.push(`Healers in raid: ${pair(c.healers, String)}`);
  if (c.damageTakenPerSec) {
    out.push(
      `Raid damage taken per second: ${pair(c.damageTakenPerSec, fmtInt)}`,
    );
  }
  if (c.raidHealingPerSec) {
    out.push(`Raid healing per second: ${pair(c.raidHealingPerSec, fmtInt)}`);
  }
  if (c.healingSharePct) {
    out.push(`Share of raid healing: ${pair(c.healingSharePct, pct)}`);
  }
  if (c.hpsAtMedianRaidVolume !== null) {
    out.push(
      `Rough scale check: the player's share at the median top raid's healing volume is ${fmtInt(c.hpsAtMedianRaidVolume)} ${m}`,
    );
  }
  out.push(`Overheal: ${pair(h.execution.overhealPct, pct)}`);
  return out;
}

/**
 * Splits model output at `SUMMARY_DELIMITER`. Without the delimiter the
 * whole text is treated as the summary.
 */
export function splitAnalysis(text: string): {
  summary: string;
  breakdown: string;
} {
  const at = text.indexOf(SUMMARY_DELIMITER);
  if (at < 0) return { summary: text.trim(), breakdown: '' };
  return {
    summary: text.slice(0, at).trim(),
    breakdown: text.slice(at + SUMMARY_DELIMITER.length).trim(),
  };
}

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

function signedPct(pct: number | null): string {
  if (pct === null) return 'n/a';
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
}
