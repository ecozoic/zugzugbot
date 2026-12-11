import type { ComparisonResult, Spread } from './compare.js';
import type { ConsumableSlot } from './consumables.js';
import { buildFramingLine, renderGameData } from './game-data.js';

export interface RenderContext {
  className: string;
  specName: string;
  bossName: string;
  difficulty: number;
  kill: boolean;
  /** "dps" or "hps", for column labels. */
  metric: string;
}

const DIFFICULTY_NAMES: Record<number, string> = {
  3: 'Normal',
  4: 'Heroic',
  5: 'Mythic',
};

const MAX_ABILITY_ROWS = 20;
const MAX_BUFF_ROWS = 10;
const MAX_PROC_ROWS = 12;
const PROC_MIN_SHORTFALL_PP = 1;
const MAX_IMPACT_ROWS = 8;

export function renderReport(r: ComparisonResult, ctx: RenderContext): string {
  const sections = [
    renderHeader(r, ctx),
    renderSummary(r, ctx),
    ...(r.healer ? [renderHealer(r, ctx)] : []),
    renderBuildChoice(r, ctx),
    renderExecution(r, ctx),
    renderCooldowns(r, ctx),
    renderNonDamagingCasts(r),
    renderConsumables(r),
    renderBuffs(r),
    renderDebuffs(r, ctx),
    renderTalents(r),
    renderGear(r),
    renderDeaths(r),
    ...(r.gameData ? [renderGameData(r.gameData)] : []),
  ];
  return sections.join('\n\n') + '\n';
}

export function difficultyName(difficulty: number): string {
  return DIFFICULTY_NAMES[difficulty] ?? `difficulty ${difficulty}`;
}

function renderHeader(r: ComparisonResult, ctx: RenderContext): string {
  const diff = difficultyName(ctx.difficulty);
  const t = r.target;
  const lines = [
    `# ${t.player}: ${ctx.specName} ${ctx.className}, ${ctx.bossName} (${diff}, ${ctx.kill ? 'kill' : 'wipe'})`,
    '',
    `Report \`${t.reportCode}\` fight ${t.fightId}. Hero tree: **${treeName(t.heroTree)}**.`,
  ];
  const s = r.set;
  const scanned = `${s.rowsScanned} ranked parses on ${s.pagesScanned} rankings page(s) scanned, cap ${s.pageCap}`;
  if (s.kind === 'same-tree') {
    lines.push(
      `Execution set: **${s.size} ${treeName(t.heroTree)} parses**${rankRange(s.players)} (${scanned}).`,
    );
    if (s.note) lines.push('', `> **Note:** ${s.note}`);
  } else {
    lines.push(
      `Execution set: **mixed**, ${s.size} parses${rankRange(s.players)} (${s.sameTreeFound} ${treeName(t.heroTree)} found in ${scanned}).`,
      '',
      `> **Warning:** ${s.note ?? 'mixed comparison set'}`,
    );
  }
  if (r.role === 'tank') {
    lines.push(
      '',
      'Role: **tank**. WCL ranks tanks by DPS, but tank DPS also depends on survival needs, taunt swaps and boss mechanics that the logs only partly show.',
    );
  }
  if (r.role === 'healer') {
    lines.push(
      '',
      'Role: **healer**, ranked by HPS. Healing parses say less than damage parses: there is only as much healing to do as the raid takes damage, a raid that takes less damage needs less, and fewer healers means a bigger share each. See "Healing context" before reading the gap as the healer\'s.',
    );
  }
  return lines.join('\n');
}

function renderHealer(r: ComparisonResult, ctx: RenderContext): string {
  const h = r.healer!;
  const m = ctx.metric.toUpperCase();
  const c = h.context;
  const n = r.set.size;
  const lines = ['## Healing context (raid and fight, not your execution)', ''];
  if (h.filter) {
    lines.push(
      h.filter.applied
        ? `Comparison set filtered to raids with the same healer count (WCL rankings filter \`${h.filter.filter}\`); ranks are within that filter.`
        : `Same-healer-count filter \`${h.filter.filter}\` left only ${h.filter.found} same-tree parse(s), so the set is NOT filtered by healer count (fallback): compare the healer counts below.`,
      '',
    );
  }
  const rows: string[][] = [];
  if (c.healers) rows.push(spreadRow('Healers in raid', c.healers, fmtNum));
  if (c.damageTakenPerSec) {
    rows.push(
      spreadRow('Raid damage taken per second', c.damageTakenPerSec, fmtInt),
    );
  }
  if (c.raidHealingPerSec) {
    rows.push(
      spreadRow('Raid healing per second', c.raidHealingPerSec, fmtInt),
    );
  }
  if (c.healingSharePct) {
    rows.push(
      spreadRow(
        'Your share of raid healing',
        c.healingSharePct,
        (v) => `${fmt1(v)}%`,
      ),
    );
  }
  if (rows.length === 0) {
    lines.push('Raid context unavailable.');
  } else {
    lines.push(table(['', 'You', 'Set median', 'Set range', 'Delta'], rows));
    if (c.topHealerCounts.length > 0) {
      lines.push(
        '',
        `Healer count per top raid: ${[...c.topHealerCounts].sort((a, b) => a - b).join(', ')}.`,
      );
    }
    if (c.hpsAtMedianRaidVolume !== null) {
      lines.push(
        '',
        `Rough scale check: your ${fmt1(c.healingSharePct!.target)}% share of the median top raid's healing would be ${fmtInt(c.hpsAtMedianRaidVolume)} ${m} (you ${fmtInt(r.output.amount.target)}, set median ${fmtInt(r.output.amount.median)}). It assumes the same share would hold in a raid that took that much damage.`,
      );
    }
  }
  lines.push(
    '',
    `Kill time: you ${fmtClock(r.killTime.targetMs)} vs set median ${fmtClock(r.killTime.medianMs)} (${signedPct(r.killTime.deltaPct)}).`,
  );

  const e = h.execution;
  lines.push('', '## Healer execution', '');
  const exec: string[][] = [
    spreadRow(`Effective ${m}`, r.output.amount, fmtInt),
    spreadRow(`Raw ${m} (incl. overheal)`, e.rawHps, fmtInt),
    spreadRow('Overheal', e.overhealPct, (v) => `${fmt1(v)}%`),
  ];
  if (e.manaEndPct) {
    exec.push(
      spreadRow('Mana at last cast', e.manaEndPct, (v) => `${fmt0(v)}%`),
    );
  }
  if (e.manaMinPct) {
    exec.push(spreadRow('Lowest mana', e.manaMinPct, (v) => `${fmt0(v)}%`));
  }
  if (e.manaSpentPctPerMin) {
    exec.push(
      spreadRow(
        'Mana spent per minute (% of max)',
        e.manaSpentPctPerMin,
        (v) => `${fmt1(v)}%`,
      ),
    );
  }
  exec.push(spreadRow('Damage done (DPS)', e.damagePerSec, fmtInt));
  lines.push(table(['', 'You', 'Set median', 'Set range', 'Delta'], exec));
  if (e.manaEndPct === null) {
    lines.push('', 'Mana data unavailable.');
  } else if (e.manaTops < n) {
    lines.push('', `Mana medians over ${e.manaTops}/${n} tops with mana data.`);
  }
  if (e.damageAbilities.length > 0) {
    lines.push(
      '',
      'Damage spells (listed, not scored):',
      '',
      table(
        [
          'Spell',
          'DPS you',
          'DPS median',
          'CPM you',
          'CPM median',
          'Tops using it',
        ],
        e.damageAbilities.map((d) => [
          d.name,
          fmtInt(d.targetPerSec),
          fmtInt(d.medianPerSec),
          fmt1(d.targetCpm),
          fmt1(d.medianCpm),
          `${d.usedByTops}/${n}`,
        ]),
      ),
    );
  }
  lines.push(
    '',
    'Per-spell healing, casts per minute and overheal are in the Execution table; healing cooldowns in Cooldowns (uses vs possible uses). Cooldown timing against raid damage spikes is not checked.',
  );
  return lines.join('\n');
}

function rankRange(players: ComparisonResult['set']['players']): string {
  const ranks = players
    .map((p) => p.rank)
    .filter((n): n is number => n !== null);
  if (ranks.length === 0) return '';
  const lo = Math.min(...ranks);
  const hi = Math.max(...ranks);
  return lo === hi ? `, overall rank ${lo}` : `, overall ranks ${lo} to ${hi}`;
}

function renderSummary(r: ComparisonResult, ctx: RenderContext): string {
  const m = ctx.metric.toUpperCase();
  const o = r.output;
  const k = r.killTime;
  const lines = [
    '## Summary',
    '',
    table(
      ['', 'You', 'Set median', 'Set range', 'Delta'],
      [
        spreadRow(m, o.amount, fmtInt),
        spreadRow('Active time', o.activeTimePct, (n) => `${fmt1(n)}%`),
        spreadRow('CPM', o.cpm, fmt1),
      ],
    ),
    '',
    `**Kill time** (a separate factor, not your execution): you ${fmtClock(k.targetMs)} vs set median ${fmtClock(k.medianMs)} (${signedPct(k.deltaPct)}). ` +
      'Longer kills spread the same cooldowns and burst over more time, so dps drops without any player error.',
  ];
  const gap = o.amount.median - o.amount.target;
  lines.push(
    '',
    `Gap to set median: **${fmtInt(gap)} ${m}** (${signedPct(o.amount.deltaPct)}).`,
  );
  const impacts = r.impacts.slice(0, MAX_IMPACT_ROWS);
  if (impacts.length > 0) {
    lines.push(
      '',
      '### Estimated impact (rough heuristics; they overlap and are not additive)',
      '',
      table(
        ['#', 'Factor', 'Category', `Est. ${m} lost`, '% of gap'],
        impacts.map((i, n) => [
          String(n + 1),
          i.caveat ? `${i.label} (${i.caveat})` : i.label,
          i.category,
          fmtInt(i.estLoss),
          i.pctOfGap === null ? 'n/a' : `${fmt1(i.pctOfGap)}%`,
        ]),
      ),
    );
  }
  return lines.join('\n');
}

function renderBuildChoice(r: ComparisonResult, ctx: RenderContext): string {
  const b = r.buildChoice;
  const m = ctx.metric.toUpperCase();
  const lines = ['## Build choice (hero tree)', ''];
  if (b.sampleSize === 0) {
    lines.push('No ranked parses were loaded.');
    return lines.join('\n');
  }
  const split = b.trees
    .map((t) => `${t.count}/${b.sampleSize} ${treeName(t.heroTree)}`)
    .join(', ');
  lines.push(
    `Overall top ${b.sampleSize}: ${split}${b.unknownTree > 0 ? `, ${b.unknownTree} unknown` : ''}.`,
    '',
    table(
      ['Hero tree', 'Parses', `Median ${m}`],
      b.trees.map((t) => [
        treeName(t.heroTree) + (t.heroTree === b.targetTree ? ' (you)' : ''),
        String(t.count),
        fmtInt(t.medianAmount),
      ]),
    ),
  );
  const notes: string[] = [];
  const inferred = b.trees.reduce((n, t) => n + t.inferred, 0);
  if (inferred > 0) {
    notes.push(
      `Trees are read from each ranking's talents; ${inferred} parse(s) with no hero talent in common with yours are counted as the spec's other tree.`,
    );
  }
  if (b.targetTreeVsBestPct !== null && b.targetTreeVsBestPct < 0) {
    notes.push(
      `${treeName(b.targetTree)} median is ${signedPct(b.targetTreeVsBestPct)} vs the best tree in the overall top ${b.sampleSize}.`,
    );
  } else if (
    b.targetTree !== null &&
    !b.trees.some((t) => t.heroTree === b.targetTree)
  ) {
    notes.push(
      `No ${treeName(b.targetTree)} parses in the overall top ${b.sampleSize}.`,
    );
  }
  if (r.set.sameTreeFound === 0 && b.targetTree !== null) {
    notes.push(
      `No ${treeName(b.targetTree)} parse in the top ${r.set.rowsScanned} ranked parses: at the top of this boss the tree is rarely played, which is itself a build-choice signal.`,
    );
  } else if (r.set.kind === 'mixed') {
    notes.push(
      `Only ${r.set.sameTreeFound} ${treeName(b.targetTree)} parse(s) in the top ${r.set.rowsScanned} ranked parses.`,
    );
  } else if (b.targetTree !== null) {
    const ranks = r.set.players
      .map((p) => p.rank)
      .filter((n): n is number => n !== null);
    if (ranks.length > 0 && Math.min(...ranks) > b.sampleSize) {
      notes.push(
        `The highest-ranked ${treeName(b.targetTree)} parse in the execution set is #${Math.min(...ranks)} overall.`,
      );
    }
  }
  if (b.sameTreeSetVsOverallPct !== null) {
    notes.push(
      `The best ${treeName(b.targetTree)} parses (execution set) have a median ${signedPct(b.sameTreeSetVsOverallPct)} vs the overall top ${b.sampleSize}. ` +
        'Part of that is tree choice, part is that fewer top players pick it; treat it as an upper bound on the tree gap.',
    );
  }
  if (b.excludedAbilities.length > 0) {
    notes.push(
      `Left out of the execution comparison as other-tree abilities: ${b.excludedAbilities
        .map((a) => `${a.name} (${treeName(a.heroTree)})`)
        .join(', ')}.`,
    );
  }
  if (notes.length > 0) lines.push('', ...notes.map((n) => `- ${n}`));
  return lines.join('\n');
}

function renderExecution(r: ComparisonResult, ctx: RenderContext): string {
  const m = ctx.metric.toUpperCase();
  const heading =
    r.set.kind === 'same-tree'
      ? `## Execution (vs ${treeName(r.target.heroTree)} parses)`
      : '## Execution (vs mixed set)';
  const damaging = r.abilities.filter(
    (a) => a.targetAmount > 0 || a.medianAmount > 0,
  );
  const rows = [
    ...damaging.filter((a) => !a.flag).slice(0, MAX_ABILITY_ROWS),
    ...damaging.filter((a) => a.flag),
  ];
  const healing = r.role === 'healer';
  const oh = (v: number | null | undefined) =>
    v === null || v === undefined ? '-' : `${fmt0(v)}%`;
  const lines = [
    heading,
    '',
    table(
      [
        'Ability',
        'CPM you',
        'CPM median',
        'Share you',
        'Share median',
        `${m} you`,
        `${m} median`,
        ...(healing ? ['Overheal you', 'Overheal median'] : []),
        `Est. ${m} lost`,
        'Note',
      ],
      rows.map((a) => [
        a.name,
        fmt1(a.targetCpm),
        fmt1(a.medianCpm),
        `${fmt1(a.targetSharePct)}%`,
        `${fmt1(a.medianSharePct)}%`,
        fmtInt(a.targetAmount),
        fmtInt(a.medianAmount),
        ...(healing ? [oh(a.targetOverhealPct), oh(a.medianOverhealPct)] : []),
        a.estLoss === null ? '-' : fmtInt(a.estLoss),
        abilityNote(a, r.set.size),
      ]),
    ),
  ];
  if (healing) {
    lines.push(
      '',
      `Healer note: "Est. ${m} lost" assumes the healing was needed. With less raid damage there is less to heal, so these are upper bounds, not lost value.`,
    );
  }
  return lines.join('\n');
}

function abilityNote(a: ComparisonResult['abilities'][number], n: number) {
  // Procs, pets and talent/item effects are never cast, so "never cast"
  // would misread as a skipped button.
  const castByTops = a.medianCpm > 0;
  const notes: string[] = [];
  if (a.flag === 'missed') {
    notes.push(
      castByTops
        ? `never cast (${a.usedByTops}/${n} tops used it)`
        : `no damage from it (${a.usedByTops}/${n} tops had it: proc, pet, talent or item)`,
    );
  } else if (a.flag === 'extra') {
    notes.push(
      a.usedByTops === 0
        ? `no top used it (0/${n})`
        : `only ${a.usedByTops}/${n} tops used it`,
    );
  }
  if (a.cooldown) notes.push('cooldown: scored in Cooldowns');
  if (a.setBonus) notes.push(a.setBonus);
  if (a.dotUptime) {
    notes.push(
      `debuff: loss from ${a.dotUptime.basis === 'boss' ? 'boss ' : ''}uptime you ${fmt1(a.dotUptime.targetPct)}% vs median ${fmt1(a.dotUptime.medianPct)}%, not casts`,
    );
  }
  return notes.join('; ');
}

function renderNonDamagingCasts(r: ComparisonResult): string {
  const lines = ['## Defensive and utility casts (listed, not scored)', ''];
  if (r.nonDamagingCasts.length === 0) {
    lines.push('None.');
    return lines.join('\n');
  }
  lines.push(
    'Casts that deal no damage themselves: defensives, utility, taunts, movement. How often a player needs them depends on the fight and their assignment, so they are never counted as lost damage.',
    '',
    table(
      [
        'Cast',
        'You',
        'Median',
        'Per min you',
        'Per min median',
        'Tops using it',
        'Self-buff',
        'Uptime you',
        'Uptime median',
      ],
      r.nonDamagingCasts.map((c) => [
        c.name,
        String(c.targetCasts),
        fmtNum(c.medianCasts),
        fmt2(c.targetPerMin),
        fmt2(c.medianPerMin),
        `${c.usedByTops}/${r.set.size}`,
        c.maintained
          ? 'maintained'
          : c.offensive
            ? 'offensive'
            : c.selfBuff
              ? 'cooldown'
              : '',
        c.targetUptimePct === null ? '' : `${fmt1(c.targetUptimePct)}%`,
        c.medianUptimePct === null ? '' : `${fmt1(c.medianUptimePct)}%`,
      ]),
    ),
  );
  const maintained = r.nonDamagingCasts.filter((c) => c.maintained);
  if (maintained.length > 0) {
    lines.push(
      '',
      `Maintained tank self-buffs (the tops press them at least once a minute): ${maintained
        .map((c) => c.name)
        .join(', ')}. ` +
        'These are kept up, not saved for a damage spike, so compare uptime and casts per minute with the tops. Self-buffs marked "cooldown" are pressed rarely and can be held for a spike.',
    );
  }
  const offensive = r.nonDamagingCasts.filter((c) => c.offensive);
  if (offensive.length > 0) {
    lines.push(
      '',
      `Offensive self-buffs (the tops press them in the opener and keep them up a large share of the fight): ${offensive
        .map((c) => c.name)
        .join(', ')}. ` +
        "They have no fixed cooldown in the tops' cast times (talents shorten it, or they are maintained), so uses are not scored against one; their uptime is scored in the Buffs table.",
    );
  }
  return lines.join('\n');
}

function renderCooldowns(r: ComparisonResult, ctx: RenderContext): string {
  const m = ctx.metric.toUpperCase();
  const { offensive } = r.cooldowns;
  const lines = [
    '## Cooldowns',
    '',
    r.role === 'healer'
      ? 'Scored = heals itself, or is a self-buff the tops press within the first 20s of the pull. Est. HPS lost assumes the healing was needed. Other cooldowns are listed under defensive and utility casts, not scored.'
      : r.role === 'tank'
        ? 'Offensive = deals damage itself. Tank role: a self-buff pressed on pull may be a defensive, so self-buffs are listed under defensive and utility casts, not scored. A damaging tank cooldown can also be a defensive that is held for a damage spike.'
        : 'Offensive = deals damage itself, or is a self-buff the tops press within the first 20s of the pull. Other cooldowns are listed under defensive and utility casts, not scored.',
    '',
  ];
  if (offensive.length === 0) {
    lines.push('No offensive cooldowns detected.');
  } else {
    lines.push(
      table(
        [
          'Cooldown',
          'Type',
          'CD (est.)',
          'Uses / possible',
          'Uses/min you',
          'Uses/min median',
          'First use you',
          'First use median',
          'Drift you',
          'Drift median',
          `Est. ${m} lost`,
        ],
        offensive.map((c) => [
          c.name,
          c.source,
          `${Math.round(c.cooldownMs / 1000)}s` +
            (c.charges > 1 ? ` (${c.charges} charges)` : ''),
          `${c.targetUses} / ${c.possibleUses}`,
          fmt2(c.targetUsesPerMin),
          fmt2(c.medianUsesPerMin),
          c.targetFirstUseMs === null ? 'never' : fmtClock(c.targetFirstUseMs),
          c.medianFirstUseMs === null ? '-' : fmtClock(c.medianFirstUseMs),
          c.targetDriftMs === null ? '-' : `${fmt1(c.targetDriftMs / 1000)}s`,
          c.medianDriftMs === null ? '-' : `${fmt1(c.medianDriftMs / 1000)}s`,
          c.estLoss === null ? '-' : fmtInt(c.estLoss),
        ]),
      ),
    );
  }
  return lines.join('\n');
}

const SLOT_NAMES: Record<ConsumableSlot, string> = {
  flask: 'Flask',
  food: 'Food (Well Fed)',
  'augment-rune': 'Augment rune',
  'vantus-rune': 'Vantus rune',
  potion: 'Combat potion',
};

function renderConsumables(r: ComparisonResult): string {
  const lines = ['## Consumables', ''];
  if (r.consumables.length === 0) {
    lines.push('No flask, food, rune or potion seen on you or the tops.');
    return lines.join('\n');
  }
  const n = r.set.size;
  lines.push(
    'Compared by slot: any flask covers the flask slot, whichever flask it is. Uptime for flask/food/runes, uses for potions.',
    '',
    table(
      ['Slot', 'You', 'You (value)', 'Set median', 'Tops with it', 'Flag'],
      r.consumables.map((c) => {
        const fmt = (v: number) =>
          c.slot === 'potion' ? `${fmtNum(v)} use(s)` : `${fmt0(v)}%`;
        return [
          SLOT_NAMES[c.slot],
          c.targetNames.length > 0 ? c.targetNames.join(', ') : 'none',
          fmt(c.target),
          fmt(c.median),
          `${c.topsWith}/${n}`,
          c.flagged ? (c.target === 0 ? 'missing' : 'below median') : '',
        ];
      }),
    ),
  );
  return lines.join('\n');
}

function renderBuffs(r: ComparisonResult): string {
  const lines = [
    '## Buffs',
    '',
    "Scored: buffs from a button the player presses (a cast of the same name). Procs and passives are listed after, not scored. Defensive and movement self-buffs are in the defensive and utility table instead. An offensive cooldown's own buff is shown but not flagged: its uses are scored in Cooldowns.",
    '',
  ];
  // A buff the target never had usually means a talent pick or a button
  // never pressed, not uptime management, so it's listed apart.
  const absent = r.buffs.filter((b) => b.flagged && b.targetUptimePct === 0);
  const rows = r.buffs
    .filter((b) => b.delta < 0 && b.targetUptimePct > 0)
    .slice(0, MAX_BUFF_ROWS);
  if (absent.length > 0) {
    lines.push(
      `Never active on you (a button you never pressed, or a talent you don't have): ${absent
        .map((b) => `${b.name} (median ${fmt0(b.medianUptimePct)}%)`)
        .join(', ')}.`,
      '',
    );
  }
  if (r.ignoredBuffs.length > 0) {
    lines.push(
      `Not scored, cast on you by others (healing, absorbs, raid buffs): ${r.ignoredBuffs
        .map(
          (b) =>
            `${b.name}${b.className ? ` [${b.className}]` : ''} (you ${fmt0(b.targetUptimePct)}%, median ${fmt0(b.medianUptimePct)}%)`,
        )
        .join(', ')}.`,
      '',
    );
  }
  if (rows.length === 0) {
    lines.push('No other maintained buff uptime below the set median.');
  } else {
    const flagged = rows.filter((b) => b.flagged);
    lines.push(
      flagged.length > 0
        ? `${flagged.length} buff(s) at least 10pp below the median (flagged).`
        : 'No buff at least 10pp below the median.',
      '',
      table(
        ['Buff', 'Uptime you', 'Uptime median', 'Delta', 'Flag'],
        rows.map((b) => [
          b.name,
          `${fmt1(b.targetUptimePct)}%`,
          `${fmt1(b.medianUptimePct)}%`,
          `${fmt1(b.delta)}pp`,
          b.flagged ? 'yes' : b.cooldown ? 'cooldown: scored in Cooldowns' : '',
        ]),
      ),
    );
  }
  // At least 1pp below: a 100% passive reads 99.99% vs 100%.
  const procs = r.procBuffs
    .filter(
      (b) =>
        b.source !== 'item' &&
        b.medianUptimePct - b.targetUptimePct >= PROC_MIN_SHORTFALL_PP,
    )
    .slice(0, MAX_PROC_ROWS);
  if (procs.length > 0) {
    lines.push(
      '',
      '### Procs and passives below the median (listed, not scored)',
      '',
      'No button of their own: uptime follows from other casts, talents, gear and luck. A talent proc can back up a cast gap shown above; on its own it is not an execution finding.',
      '',
      table(
        ['Buff', 'Source', 'Uptime you', 'Uptime median', 'Tops with it'],
        procs.map((b) => [
          b.name,
          b.source === 'talent'
            ? 'talent proc'
            : r.gear.itemDataAvailable
              ? 'other: no item or class talent matches (enchant, racial, zone or class passive)'
              : 'other (enchant, racial, passive)',
          `${fmt1(b.targetUptimePct)}%`,
          `${fmt1(b.medianUptimePct)}%`,
          `${b.usedByTops}/${r.set.size}`,
        ]),
      ),
    );
  }
  return lines.join('\n');
}

const MAX_DEBUFF_PROC_ROWS = 8;

function renderDebuffs(r: ComparisonResult, ctx: RenderContext): string {
  const d = r.debuffs;
  const lines = ['## Debuffs on enemies (DoT uptime)', ''];
  if (!d.available) {
    lines.push('Debuff data unavailable.');
    return lines.join('\n');
  }
  const n = r.set.size;
  const basis = d.bossIdentified
    ? `Scored on uptime on the boss (${ctx.bossName}), the main target; "any enemy" counts the debuff on at least one enemy, adds included.`
    : `The boss (an enemy named ${ctx.bossName}) wasn't found for you and most tops, so uptime is on any enemy, adds included.`;
  lines.push(
    r.role === 'healer'
      ? `Healer: your DoTs and debuffs are damage on the side, listed, never flagged. ${basis}`
      : `Scored: debuffs you apply by casting them, or class DoTs another button applies (no cast of their own, but your own damage row). ${basis} Channel debuffs (cast time) are left out. A row marked "cooldown" is an offensive cooldown's debuff: its uses are scored in Cooldowns.`,
    '',
  );
  if (d.topsWithData < n) {
    lines.push(
      `Medians over the ${d.topsWithData}/${n} tops with debuff data.`,
      '',
    );
  }
  if (d.rows.length === 0) {
    lines.push('No maintained debuffs in common with the tops.');
  } else {
    const flagged = d.rows.filter((x) => x.flagged).length;
    lines.push(
      flagged > 0
        ? `${flagged} debuff(s) at least 10pp below the median (flagged).`
        : 'No debuff at least 10pp below the median.',
      '',
      table(
        [
          'Debuff',
          d.bossIdentified ? 'Boss uptime you' : 'Uptime you',
          d.bossIdentified ? 'Boss uptime median' : 'Uptime median',
          'Delta',
          'Any enemy you',
          'Any enemy median',
          'Tops with it',
          'Flag',
        ],
        d.rows.map((x) => [
          x.name +
            (x.source === 'applied' ? ' (applied by another spell)' : ''),
          `${fmt1(x.targetUptimePct)}%`,
          `${fmt1(x.medianUptimePct)}%`,
          `${fmt1(x.delta)}pp`,
          `${fmt1(x.targetAllPct)}%`,
          `${fmt1(x.medianAllPct)}%`,
          `${x.usedByTops}/${d.topsWithData}`,
          x.flagged
            ? x.targetAllPct === 0
              ? 'yes (never applied)'
              : 'yes'
            : x.cooldown
              ? 'cooldown: scored in Cooldowns'
              : '',
        ]),
      ),
    );
  }
  const procs = d.procs
    .filter((x) => x.medianAllPct - x.targetAllPct >= PROC_MIN_SHORTFALL_PP)
    .slice(0, MAX_DEBUFF_PROC_ROWS);
  if (procs.length > 0) {
    lines.push(
      '',
      'Proc, talent and item debuffs below the median (listed, not scored): ' +
        procs
          .map(
            (x) =>
              `${x.name} [${x.source === 'talent' ? 'talent proc' : (x.item ?? x.source)}] (you ${fmt0(x.targetAllPct)}% vs median ${fmt0(x.medianAllPct)}% any enemy, ${x.usedByTops}/${d.topsWithData} tops)`,
          )
          .join(', ') +
        '.',
    );
  }
  return lines.join('\n');
}

function renderTalents(r: ComparisonResult): string {
  const t = r.talents;
  const lines = ['## Talents (non-hero differences)', ''];
  const build = r.gameData?.build;
  if (build) lines.push(buildFramingLine(build), '');
  if (t.untalentedAbilities.length > 0) {
    lines.push(
      `Abilities from talents you don't have (build choice, not missed casts): ${t.untalentedAbilities
        .map((a) => `${a.name} (${a.usedByTops}/${r.set.size} tops used it)`)
        .join(', ')}.`,
      '',
    );
  }
  if (t.missingButUsed.length > 0) {
    lines.push(
      `Talent nodes you didn't take, but your log shows the ability or its buff anyway (so you do have it, from another node or baseline): ${t.missingButUsed
        .map((d) => `${d.name} (${fmt0(d.topsPct)}% of tops took the node)`)
        .join(', ')}.`,
      '',
    );
  }
  if (t.sampleSize === 0) {
    lines.push('Talent data unavailable.');
    return lines.join('\n');
  }
  if (t.missing.length === 0 && t.extra.length === 0) {
    lines.push(`Matches the majority build of ${t.sampleSize} tops.`);
    return lines.join('\n');
  }
  lines.push(
    `Differences from talents at least 60% of the ${t.sampleSize} tops agree on. Listed, not judged.`,
    '',
    table(
      ['Talent', 'You', 'Tops with it'],
      [
        ...t.missing.map((d) => [d.name, 'no', `${fmt0(d.topsPct)}%`]),
        ...t.extra.map((d) => [d.name, 'yes', `${fmt0(d.topsPct)}%`]),
      ],
    ),
  );
  return lines.join('\n');
}

function renderGear(r: ComparisonResult): string {
  const g = r.gear;
  const lines = ['## Gear / stats', ''];
  if (g.missingTrinketAbilities.length > 0) {
    lines.push(
      `From trinkets you don't wear (gear choice, not execution): ${g.missingTrinketAbilities
        .map((t) => `${t.name} (${t.usedByTops}/${r.set.size} tops)`)
        .join(', ')}.`,
      '',
    );
  }
  const n = r.set.size;
  if (g.itemEffects.length > 0) {
    lines.push(
      `Damage from items, embellishments and enchants (gear choice, not execution): ${g.itemEffects
        .map(
          (e) =>
            `${e.name}${e.item ? ` [${e.item}]` : ''} (you ${fmtInt(e.targetAmount)}, median ${fmtInt(e.medianAmount)}, ${e.usedByTops}/${n} tops)`,
        )
        .join(', ')}.`,
      '',
    );
  }
  const itemProcs = r.procBuffs.filter((b) => b.source === 'item');
  if (itemProcs.length > 0) {
    lines.push(
      `Item and embellishment procs (listed, not scored): ${itemProcs
        .map(
          (b) =>
            `${b.name}${b.item ? ` [${b.item}]` : ''} (you ${fmt0(b.targetUptimePct)}%, median ${fmt0(b.medianUptimePct)}%, ${b.usedByTops}/${n} tops)`,
        )
        .join(', ')}.`,
      '',
    );
  }
  if (g.sets.length > 0) {
    lines.push(
      'Set bonuses (Blizzard item-set data; pieces counted from the gear each parse wears):',
      '',
      table(
        ['Set', 'Pieces you', 'Pieces median', 'Bonus', 'You', 'Tops with it'],
        g.sets.flatMap((s) =>
          s.bonuses.map((b) => [
            s.name,
            String(s.targetPieces),
            String(median0(s.topPieces)),
            `${b.pieces}pc`,
            b.target ? 'yes' : 'no',
            `${b.tops}/${s.topPieces.length}`,
          ]),
        ),
      ),
      '',
    );
    const other = g.sets.filter((s) => s.textMayBeOtherSpec);
    if (other.length > 0) {
      lines.push(
        `Bonus text not checkable for this spec: ${other.map((s) => s.name).join(', ')}. Its text names nothing in these logs or talents; Blizzard lists one spec's bonuses per class set, so it may be another spec's.`,
        '',
      );
    }
  } else if (!g.itemDataAvailable) {
    lines.push('Item data (sets, item effects) unavailable for this run.', '');
  }
  if (!g.itemLevel && !g.primary) {
    lines.push('Gear data unavailable.');
    return lines.join('\n');
  }
  const rows: string[][] = [];
  if (g.itemLevel) rows.push(spreadRow('Item level', g.itemLevel, fmt1));
  if (g.primary) rows.push(spreadRow('Primary stat', g.primary, fmtInt));
  lines.push(table(['', 'You', 'Set median', 'Set range', 'Delta'], rows));
  if (g.secondaries.length > 0) {
    lines.push(
      '',
      table(
        ['Secondary', 'You', 'Median', 'Share you', 'Share median'],
        g.secondaries.map((s) => [
          s.stat,
          fmtInt(s.target),
          fmtInt(s.median),
          `${fmt1(s.targetSharePct)}%`,
          `${fmt1(s.medianSharePct)}%`,
        ]),
      ),
    );
  }
  return lines.join('\n');
}

function renderDeaths(r: ComparisonResult): string {
  const lines = ['## Deaths', ''];
  if (r.deaths.length === 0) {
    lines.push('None.');
    return lines.join('\n');
  }
  lines.push(
    table(
      ['Time', 'Killing ability', 'Time dead'],
      r.deaths.map((d) => [
        fmtClock(d.atMs),
        d.killingAbility ?? '(unknown)',
        fmtClock(d.timeLostMs),
      ]),
    ),
  );
  return lines.join('\n');
}

function spreadRow(
  label: string,
  s: Spread,
  f: (n: number) => string,
): string[] {
  return [
    label,
    f(s.target),
    f(s.median),
    `${f(s.min)} to ${f(s.max)}`,
    `${s.delta >= 0 ? '+' : ''}${f(s.delta)} (${signedPct(s.deltaPct)})`,
  ];
}

export function table(headers: string[], rows: string[][]): string {
  const esc = (c: string) => c.replace(/\|/g, '\\|');
  return [
    `| ${headers.map(esc).join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((r) => `| ${r.map(esc).join(' | ')} |`),
  ].join('\n');
}

export function treeName(slug: string | null): string {
  if (slug === null) return 'unknown';
  return slug
    .split('-')
    .map((w) =>
      ['of', 'the'].includes(w) ? w : w.charAt(0).toUpperCase() + w.slice(1),
    )
    .join(' ');
}

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

function fmt0(n: number): string {
  return n.toFixed(0);
}

function fmt1(n: number): string {
  return n.toFixed(1);
}

function fmt2(n: number): string {
  return n.toFixed(2);
}

function fmtNum(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function median0(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function signedPct(pct: number | null): string {
  if (pct === null) return 'n/a';
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
}

export function fmtClock(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}
