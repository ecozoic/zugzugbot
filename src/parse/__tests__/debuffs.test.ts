import { describe, expect, it } from 'vitest';
import type { BuffAura } from '../../apis/warcraftlogs/index.js';
import {
  applyDotUptime,
  compare,
  compareDebuffs,
  type AbilityRow,
  type CompareInput,
} from '../compare.js';
import { bossFilterExpression } from '../fetch.js';
import { isRateLimitError } from '../pipeline.js';
import { debuffUptimes, type ProfileDebuff } from '../profile.js';
import { renderReport } from '../render.js';
import { classifyDebuffs } from '../sources.js';
import { fakeProfile } from './helpers.js';

// Celna, Heroic Nek'zali (VwnQy1WM7pAbKzg4#1, actor 10): the Debuffs /
// Enemies table with `targetID: 10`, and the same filtered to
// `target.name = "Nek'zali the Soulcoiler"`. Bands trimmed.
const CELNA_MS = 329_775;
const aura = (
  name: string,
  guid: number,
  totalUptime: number,
  abilityIcon: string,
): BuffAura => ({ name, guid, totalUptime, totalUses: 1, abilityIcon });
const CELNA_ALL: BuffAura[] = [
  aura('Vampiric Touch', 34914, 317_835, 'spell_holy_stoicism.jpg'),
  aura('Horrific Visions', 1243069, 320_695, 'inv_eyeofnzothpet.jpg'),
  aura('Shadow Word: Pain', 589, 322_670, 'spell_shadow_shadowwordpain.jpg'),
  aura('Mind Flay', 15407, 60_279, 'spell_shadow_siphonmana.jpg'),
  aura('Mind Flay', 193473, 45_672, 'spell_shadow_siphonmana.jpg'),
];
const CELNA_BOSS: BuffAura[] = [
  aura('Shadow Word: Pain', 589, 260_796, 'spell_shadow_shadowwordpain.jpg'),
  aura('Vampiric Touch', 34914, 255_960, 'spell_holy_stoicism.jpg'),
  aura('Mind Flay', 15407, 35_593, 'spell_shadow_siphonmana.jpg'),
];

describe('debuffUptimes', () => {
  it('reads any-enemy and boss uptime, one row per name', () => {
    const rows = debuffUptimes(
      { bossName: "Nek'zali the Soulcoiler", all: CELNA_ALL, boss: CELNA_BOSS },
      CELNA_MS,
    );
    const swp = rows.find((r) => r.name === 'Shadow Word: Pain')!;
    expect(swp.uptimePct).toBeCloseTo(97.8, 1);
    expect(swp.bossUptimePct).toBeCloseTo(79.1, 1);
    // Mind Flay's two aura ids are one row, keeping the higher uptime.
    const flay = rows.filter((r) => r.name === 'Mind Flay');
    expect(flay).toHaveLength(1);
    expect(flay[0]!.uptimePct).toBeCloseTo(18.3, 1);
    // On some enemy but never on the boss.
    expect(rows.find((r) => r.name === 'Horrific Visions')!.bossUptimePct).toBe(
      0,
    );
  });

  it('leaves boss uptime null when no enemy is named after the fight', () => {
    const rows = debuffUptimes(
      { bossName: 'Council', all: CELNA_ALL, boss: [] },
      CELNA_MS,
    );
    expect(rows.every((r) => r.bossUptimePct === null)).toBe(true);
  });
});

describe('bossFilterExpression', () => {
  it('quotes the fight name for target.name', () => {
    expect(bossFilterExpression("Nek'zali the Soulcoiler")).toBe(
      `target.name = "Nek'zali the Soulcoiler"`,
    );
    expect(bossFilterExpression('A "B" \\ C')).toBe(
      'target.name = "A \\"B\\" \\\\ C"',
    );
  });
});

describe('isRateLimitError', () => {
  it('matches the client 429 errors only', () => {
    expect(
      isRateLimitError(new Error('Warcraft Logs API rate-limited after retry')),
    ).toBe(true);
    expect(
      isRateLimitError(new Error('Warcraft Logs API 429: slow down')),
    ).toBe(true);
    expect(isRateLimitError(new Error('Report x not found'))).toBe(false);
  });
});

function debuff(
  name: string,
  uptimePct: number,
  bossUptimePct: number | null,
  icon?: string,
): ProfileDebuff {
  return { id: 0, name, uptimePct, bossUptimePct, ...(icon ? { icon } : {}) };
}

describe('classifyDebuffs', () => {
  it('tells cast, applied, channel, talent and item debuffs apart', () => {
    const p = fakeProfile({
      abilities: [
        { name: 'Shadow Word: Pain', castTimesMs: [0], amount: 100 },
        { name: 'Blood Plague', amount: 50 },
        { name: 'Mind Flay', castTimesMs: [1000, 9000], amount: 10 },
      ],
      buffUptimes: [{ id: 15407, name: 'Mind Flay', uptimePct: 18.3 }],
      gearIcons: ['inv_trinket_fang.jpg'],
      debuffUptimes: [
        debuff('Shadow Word: Pain', 97.8, 79.1),
        debuff('Blood Plague', 97.7, 81.1),
        debuff('Mind Flay', 18.3, 10.8),
        debuff('Rend', 66, 50),
        debuff('Soul Fang Venom', 40, 30, 'inv_trinket_fang.jpg'),
        debuff('Fazed', 80, 70),
      ],
    });
    const s = classifyDebuffs([p], new Set(['Rend']));
    expect(s.get('Shadow Word: Pain')).toBe('maintained');
    expect(s.get('Blood Plague')).toBe('applied');
    expect(s.get('Mind Flay')).toBe('channel');
    expect(s.get('Rend')).toBe('talent');
    expect(s.get('Soul Fang Venom')).toBe('item');
    expect(s.get('Fazed')).toBe('other');
  });
});

// Razukó, Heroic Nek'zali: Garrote boss uptime 68.3% vs the 10 Fatebound
// tops' 75.6% median (any enemy 85.1% vs 94.5%); Garrote 2.5 vs 3.4 CPM
// in a kill 74% longer read as ~7.4k lost from casts.
function garroteSet() {
  const target = fakeProfile({
    abilities: [{ name: 'Garrote', castTimesMs: [0, 60_000], amount: 1e6 }],
    debuffUptimes: [
      debuff('Garrote', 85.1, 68.3),
      debuff('Dark Command', 8.5, 8.5),
    ],
  });
  const tops = [75.6, 74, 77, 79, 72].map((boss) =>
    fakeProfile({
      abilities: [
        { name: 'Garrote', castTimesMs: [0, 30_000, 60_000], amount: 1e6 },
        { name: 'Dark Command', castTimesMs: [10_000] },
      ],
      debuffUptimes: [
        debuff('Garrote', 94.5, boss),
        debuff('Dark Command', 7, 7),
      ],
    }),
  );
  return { target, tops };
}

describe('compareDebuffs', () => {
  it('scores boss uptime and leaves taunt debuffs out', () => {
    const { target, tops } = garroteSet();
    const all = [target, ...tops];
    const d = compareDebuffs(
      target,
      tops,
      new Set(),
      classifyDebuffs(all, new Set()),
      new Set(),
      new Set(['Dark Command']),
    );
    expect(d.available).toBe(true);
    expect(d.bossIdentified).toBe(true);
    expect(d.rows.map((r) => r.name)).toEqual(['Garrote']);
    const g = d.rows[0]!;
    expect(g.basis).toBe('boss');
    expect(g.targetUptimePct).toBe(68.3);
    expect(g.medianUptimePct).toBe(75.6);
    expect(g.medianAllPct).toBe(94.5);
    expect(g.flagged).toBe(false);
  });

  it('flags a 10pp boss-uptime shortfall unless it is a cooldown debuff', () => {
    const target = fakeProfile({
      abilities: [{ name: 'Sigil of Flame', castTimesMs: [0], amount: 1 }],
      debuffUptimes: [debuff('Sigil of Flame', 55.1, 43.2)],
    });
    const tops = [70.5, 70, 71].map((b) =>
      fakeProfile({
        abilities: [{ name: 'Sigil of Flame', castTimesMs: [0], amount: 1 }],
        debuffUptimes: [debuff('Sigil of Flame', 84.7, b)],
      }),
    );
    const sources = classifyDebuffs([target, ...tops], new Set());
    expect(
      compareDebuffs(target, tops, new Set(), sources, new Set()).rows[0]!
        .flagged,
    ).toBe(true);
    const cd = compareDebuffs(
      target,
      tops,
      new Set(),
      sources,
      new Set(['Sigil of Flame']),
    ).rows[0]!;
    expect(cd.flagged).toBe(false);
    expect(cd.cooldown).toBe(true);
  });

  it('falls back to any-enemy uptime when the boss is unknown', () => {
    const { target, tops } = garroteSet();
    const strip = (p: typeof target) => ({
      ...p,
      debuffUptimes: p.debuffUptimes!.map((x) => ({
        ...x,
        bossUptimePct: null,
      })),
    });
    const d = compareDebuffs(
      strip(target),
      tops.map(strip),
      new Set(),
      classifyDebuffs([target, ...tops], new Set()),
      new Set(),
    );
    expect(d.bossIdentified).toBe(false);
    expect(d.rows[0]!.basis).toBe('all');
    expect(d.rows[0]!.targetUptimePct).toBe(85.1);
  });

  it('is unavailable without the target debuffs', () => {
    const { tops } = garroteSet();
    const d = compareDebuffs(
      fakeProfile(),
      tops,
      new Set(),
      new Map(),
      new Set(),
    );
    expect(d.available).toBe(false);
  });
});

describe('applyDotUptime', () => {
  const row = (over: Partial<AbilityRow>): AbilityRow => ({
    name: 'Shadow Word: Pain',
    targetCpm: 0.4,
    medianCpm: 1.3,
    targetSharePct: 6.3,
    medianSharePct: 9.8,
    targetAmount: 9_914,
    medianAmount: 22_287,
    usedByTops: 3,
    estLoss: 12_373,
    ...over,
  });
  const comparison = (target: number, med: number) => ({
    available: true,
    topsWithData: 3,
    bossIdentified: true,
    procs: [],
    rows: [
      {
        name: 'Shadow Word: Pain',
        source: 'maintained' as const,
        basis: 'boss' as const,
        targetUptimePct: target,
        medianUptimePct: med,
        targetAllPct: 97.8,
        medianAllPct: 96.6,
        delta: target - med,
        flagged: false,
        usedByTops: 3,
      },
    ],
  });

  it("replaces a DoT's cast-rate loss with its uptime loss (Celna's Shadow Word: Pain)", () => {
    const [swp] = applyDotUptime([row({})], comparison(79.1, 76.7));
    expect(swp!.estLoss).toBe(0);
    expect(swp!.dotUptime).toEqual({
      basis: 'boss',
      targetPct: 79.1,
      medianPct: 76.7,
    });
  });

  it('charges the uptime shortfall share of the median DoT damage', () => {
    const [swp] = applyDotUptime([row({})], comparison(61.2, 66.1));
    expect(swp!.estLoss).toBeCloseTo((4.9 / 66.1) * 22_287, 0);
  });

  it('leaves short debuffs (median under 30%) on cast rate', () => {
    const [swp] = applyDotUptime([row({})], comparison(5, 8));
    expect(swp!.estLoss).toBe(12_373);
    expect(swp!.dotUptime).toBeUndefined();
  });
});

describe('compare + render with debuffs', () => {
  it('renders the debuff section and labels the DoT impact by uptime', () => {
    const { target, tops } = garroteSet();
    const input: CompareInput = {
      target,
      tops,
      setKind: 'same-tree',
      scan: {
        pagesScanned: 1,
        pageCap: 10,
        rowsScanned: 100,
        sameTreeFound: 5,
        keptRanks: [1, 2, 3, 4, 5],
      },
      buildChoice: [],
      heroAbilityTrees: {},
    };
    const r = compare(input);
    expect(r.debuffs.rows[0]!.name).toBe('Garrote');
    const md = renderReport(r, {
      className: 'Rogue',
      specName: 'Assassination',
      bossName: "Nek'zali the Soulcoiler",
      difficulty: 4,
      kill: true,
      metric: 'dps',
    });
    expect(md).toContain('## Debuffs on enemies (DoT uptime)');
    expect(md).toContain(
      '| Garrote | 68.3% | 75.6% | -7.3pp | 85.1% | 94.5% | 5/5 |',
    );
    expect(md).toContain(
      'debuff: loss from boss uptime you 68.3% vs median 75.6%, not casts',
    );
  });
});
