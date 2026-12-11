import { describe, expect, it } from 'vitest';
import {
  compare,
  type CompareInput,
  type ComparisonResult,
} from '../compare.js';
import {
  buildParseAnalysisPrompt,
  executionSetLabel,
  splitAnalysis,
  SUMMARY_DELIMITER,
  SUMMARY_MAX_CHARS,
  SUMMARY_TARGET_CHARS,
  type ParseAnalysisContext,
} from '../prompt.js';
import { fakeProfile } from './helpers.js';

const ctx: ParseAnalysisContext = {
  className: 'Priest',
  specName: 'Shadow',
  bossName: "Nek'zali the Soulcoiler",
  difficulty: 4,
  kill: true,
  metric: 'dps',
  requestedTop: 10,
};

function result(overrides: Partial<CompareInput> = {}, topCount = 3) {
  const target = fakeProfile({
    player: 'Celna',
    heroTree: 'voidweaver',
    durationMs: 330_000,
    abilities: [{ name: 'Mind Blast', castTimesMs: [0, 10_000], amount: 5e7 }],
  });
  const tops = Array.from({ length: topCount }, () =>
    fakeProfile({
      heroTree: 'voidweaver',
      durationMs: 214_000,
      abilities: [
        { name: 'Mind Blast', castTimesMs: [0, 5_000, 9_000], amount: 5e7 },
      ],
    }),
  );
  return compare({
    target,
    tops,
    setKind: 'same-tree',
    scan: {
      pagesScanned: 10,
      pageCap: 10,
      rowsScanned: 1000,
      sameTreeFound: topCount,
      keptRanks: tops.map((_, i) => 492 + i),
    },
    buildChoice: [
      {
        player: 'A',
        amount: 285_000,
        heroTree: 'archon',
        heroTreeInferred: true,
      },
    ],
    heroAbilityTrees: {},
    ...overrides,
  });
}

describe('executionSetLabel', () => {
  it('labels same-tree, small-sample and mixed sets', () => {
    expect(executionSetLabel(result({}, 10), 10)).toBe('same-tree');
    expect(executionSetLabel(result({}, 3), 10)).toBe('small-sample');
    expect(executionSetLabel(result({ setKind: 'mixed' }), 10)).toBe('mixed');
  });
});

describe('buildParseAnalysisPrompt', () => {
  it('asks for ranked, numbers-backed causes in three separate buckets', () => {
    const { system } = buildParseAnalysisPrompt(result(), ctx);
    expect(system).toMatch(/top 3 to 5 causes/i);
    expect(system).toMatch(/specific numbers/);
    expect(system).toContain('**Build choice**');
    expect(system).toContain('**Execution**');
    expect(system).toContain('**Kill time and fight factors**');
    expect(system).toMatch(/never mix them/);
  });

  it("requires can't-tell caveats, small-sample hedging and no generic advice", () => {
    const { system } = buildParseAnalysisPrompt(result(), ctx);
    expect(system).toMatch(/can't tell from logs/);
    expect(system).toMatch(/mechanic assignments/);
    expect(system).toMatch(/raid composition/);
    expect(system).toMatch(/target swaps/);
    expect(system).toMatch(/small-sample/);
    expect(system).toMatch(/Don't give generic rotation advice/);
    expect(system).toMatch(/never rank a proc's lower uptime as a cause/);
    expect(system).toMatch(/damage from items, embellishments and enchants/);
  });

  it('asks for a short summary, then the delimiter, then the breakdown', () => {
    const { system } = buildParseAnalysisPrompt(result(), ctx);
    expect(SUMMARY_TARGET_CHARS).toBe(1200);
    expect(system).toContain(
      `about ${SUMMARY_TARGET_CHARS} characters and never more than ${SUMMARY_MAX_CHARS}`,
    );
    const at = system.indexOf(`\n${SUMMARY_DELIMITER}\n`);
    expect(at).toBeGreaterThan(0);
    expect(system.indexOf('## Ranked causes')).toBeGreaterThan(at);
  });

  it('keeps the system prompt identical across parses', () => {
    const a = buildParseAnalysisPrompt(result(), ctx).system;
    const b = buildParseAnalysisPrompt(result({ setKind: 'mixed' }), {
      ...ctx,
      bossName: 'Other',
    }).system;
    expect(a).toBe(b);
  });

  it('puts the labelled context and the rendered tables in the user message', () => {
    const { user } = buildParseAnalysisPrompt(result(), ctx);
    expect(user).toContain('Player: Celna');
    expect(user).toContain('Spec: Shadow Priest');
    expect(user).toContain("Boss: Nek'zali the Soulcoiler (Heroic, kill)");
    expect(user).toContain('Hero tree: Voidweaver');
    expect(user).toContain(
      'Execution set: small-sample: only 3 Voidweaver parse(s) found (asked for 10).',
    );
    expect(user).toMatch(/Kill time: 5:30 vs set median 3:34 \(\+54\.2%\)/);
    expect(user).toContain('<comparison_report>');
    expect(user).toContain('## Build choice (hero tree)');
    expect(user).toContain('## Execution (vs Voidweaver parses)');
    expect(user).toContain('## Cooldowns');
  });

  it('gives the role in the context and tank guidance in the system prompt', () => {
    expect(buildParseAnalysisPrompt(result(), ctx).user).toContain(
      'Role: dps\n',
    );
    const tank = buildParseAnalysisPrompt(result({ role: 'tank' }), {
      ...ctx,
      className: 'DeathKnight',
      specName: 'Blood',
    });
    expect(tank.user).toContain('Role: tank (ranked by DPS on Warcraft Logs)');
    expect(tank.system).toContain('# Tanks (when the context says Role: tank)');
    expect(tank.system).toMatch(/Don't call a lower defensive cooldown count/);
    expect(tank.system).toMatch(/Never count fewer defensive/);
    expect(tank.system).toMatch(
      /never explain its lower uptime as holding it for spikes/,
    );
  });

  it('labels a full same-tree set and a mixed set', () => {
    expect(buildParseAnalysisPrompt(result({}, 10), ctx).user).toContain(
      'Execution set: same-tree: 10 Voidweaver parses.',
    );
    const mixed = buildParseAnalysisPrompt(
      result({ setKind: 'mixed', setNote: 'No Voidweaver in the top 1000.' }),
      ctx,
    ).user;
    expect(mixed).toContain('Execution set: mixed: 3 parses');
    expect(mixed).toContain('No Voidweaver in the top 1000.');
    expect(mixed).toContain('can be hero-tree differences');
  });
});

describe('prompt fact-check rules', () => {
  it('forbids general game knowledge and unsupported mechanics claims', () => {
    const { system } = buildParseAnalysisPrompt(result(), ctx);
    expect(system).toContain('# Use only the data you are given (hard rule)');
    expect(system).toMatch(/no general or training-data knowledge/);
    expect(system).toMatch(/"X is a fixed cooldown"/);
    expect(system).toMatch(/unexplained from the logs/);
    expect(system).not.toMatch(/general spec knowledge, say so/);
  });

  it('requires "you X vs median Y" pairs and the talent lists', () => {
    const { system } = buildParseAnalysisPrompt(result(), ctx);
    expect(system).toMatch(/"you X vs median Y", in that order/);
    expect(system).toMatch(
      /Never say the player lacks or doesn't run a talent, ability or pet unless it is in "Talents you don't run"/,
    );
  });

  it('lists talents run, not run, and not taken but used', () => {
    // Celna: no Shadowfiend node, but Shadowfiend damage in her log; the
    // tops take Shadowfiend and Angelic Feather.
    const talent = (name: string, id: number) => ({ id, name, rank: 1 });
    const target = fakeProfile({
      player: 'Celna',
      heroTree: 'voidweaver',
      abilities: [
        { name: 'Mind Blast', castTimesMs: [0], amount: 100 },
        { name: 'Shadowfiend', amount: 5 },
      ],
      talents: [talent('Mental Decay', 1), talent("Idol of C'Thun", 2)],
    });
    const tops = [1, 2, 3].map(() =>
      fakeProfile({
        heroTree: 'voidweaver',
        abilities: [{ name: 'Mind Blast', castTimesMs: [0], amount: 100 }],
        talents: [
          talent('Shadowfiend', 3),
          talent('Angelic Feather', 4),
          talent('Mental Decay', 1),
        ],
      }),
    );
    const r = compare({
      target,
      tops,
      setKind: 'same-tree',
      scan: {
        pagesScanned: 1,
        pageCap: 10,
        rowsScanned: 100,
        sameTreeFound: 3,
        keptRanks: [1, 2, 3],
      },
      buildChoice: [],
      heroAbilityTrees: {},
    });
    const { user } = buildParseAnalysisPrompt(r, ctx);
    expect(user).toContain("Talents you run (2): Idol of C'Thun, Mental Decay");
    expect(user).toContain(
      "Talents you don't run (taken by at least 60% of the 3 tops with talent data): Angelic Feather",
    );
    expect(user).toContain(
      'Talent nodes not taken, but shows in your log (you have it; never call it missing): Shadowfiend',
    );
    expect(user).toMatch(/Kill time: 5:00 vs set median 5:00/);
  });
});

describe('game data in the prompt', () => {
  it('tells the model to cite the game data and frame heavy builds first', () => {
    const { system } = buildParseAnalysisPrompt(result(), ctx);
    expect(system).toMatch(/"Game data" section quotes Blizzard's own text/);
    expect(system).toMatch(/cite that text/);
    expect(system).toMatch(/may be another spec's bonus" must not be applied/);
    expect(system).toContain(
      '# Build choice first when the build differs heavily',
    );
  });

  it('puts the build line in the context and the game data in the report', () => {
    const r: ComparisonResult = {
      ...result(),
      gameData: {
        entries: [
          {
            group: 'aura',
            name: 'Fury of the Dead',
            why: 'buff, you 0% vs median 100%; no item or class talent of this name',
            source: 'spell',
            text: 'The spirits within the Venomous Abyss aid you.',
          },
        ],
        build: {
          differing: 16,
          total: 62,
          sharePct: 25.8,
          heavy: true,
          linked: [{ name: 'Vivify', talents: ['Vital Clarity'] }],
        },
      },
    };
    const { user } = buildParseAnalysisPrompt(r, ctx);
    expect(user).toContain(
      'Build differs heavily: 16 of the 62 non-hero talents you run differ',
    );
    expect(user).toContain('Vivify (Vital Clarity)');
    expect(user).toContain('## Game data (Blizzard tooltips and item text)');
    expect(user).toContain(
      '- **Fury of the Dead** (buff, you 0% vs median 100%',
    );
  });
});

describe('splitAnalysis', () => {
  it('splits at the delimiter and trims both parts', () => {
    expect(
      splitAnalysis(
        `- cause one\n\n${SUMMARY_DELIMITER}\n\n## Ranked causes\n`,
      ),
    ).toEqual({ summary: '- cause one', breakdown: '## Ranked causes' });
  });

  it('treats text without the delimiter as summary only', () => {
    expect(splitAnalysis(' just text ')).toEqual({
      summary: 'just text',
      breakdown: '',
    });
  });
});
