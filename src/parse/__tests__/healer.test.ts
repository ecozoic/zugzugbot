import { describe, expect, it } from 'vitest';
import type { AbilityTable, CastEvent } from '../../apis/warcraftlogs/index.js';
import { classifyCooldown, compare, compareHealer } from '../compare.js';
import { loadRankings, slimCastEvent, type WclFetchContext } from '../fetch.js';
import {
  buildProfile,
  manaSummary,
  type ParseProfile,
  type RaidContext,
  type RawParseData,
} from '../profile.js';
import { buildParseAnalysisPrompt } from '../prompt.js';
import { renderReport } from '../render.js';
import { itemDamageNames } from '../sources.js';
import { fakeProfile } from './helpers.js';

// Jameswarren (Holy Priest), Heroic Nek'zali VwnQy1WM7pAbKzg4#1: a cast
// event from `events(dataType: Casts, includeResources: true)`, as WCL
// returns it (most stat fields trimmed).
const RAW_CAST = {
  timestamp: 48524,
  type: 'cast',
  sourceID: 9,
  targetID: 17,
  abilityGameID: 88625,
  fight: 1,
  resourceActor: 1,
  classResources: [{ amount: 250000, max: 250000, type: 0, cost: 1500 }],
  hitPoints: 958140,
  maxHitPoints: 958140,
  x: 13,
  y: 17592,
  itemLevel: 328,
} as CastEvent;

describe('slimCastEvent', () => {
  it('keeps the resources and drops the rest of includeResources', () => {
    expect(slimCastEvent(RAW_CAST)).toEqual({
      timestamp: 48524,
      type: 'cast',
      sourceID: 9,
      abilityGameID: 88625,
      fight: 1,
      classResources: [{ amount: 250000, max: 250000, type: 0, cost: 1500 }],
    });
  });
});

describe('manaSummary', () => {
  const cast = (t: number, amount: number, cost?: number): CastEvent => ({
    timestamp: t,
    type: 'cast',
    sourceID: 9,
    abilityGameID: 1,
    classResources: [
      { amount, max: 250000, type: 0, ...(cost ? { cost } : {}) },
    ],
  });

  it('reads end, lowest and spent per minute as a share of max mana', () => {
    const m = manaSummary(
      [
        cast(0, 250000, 25000),
        cast(1000, 125000, 25000),
        // Runic Power on a death knight is not mana.
        {
          timestamp: 1500,
          type: 'cast',
          sourceID: 9,
          abilityGameID: 2,
          classResources: [{ amount: 200, max: 1250, type: 6 }],
        },
        cast(2000, 200000),
      ],
      2,
    )!;
    expect(m.endPct).toBe(80);
    expect(m.minPct).toBe(50);
    expect(m.spentPctPerMin).toBe(10);
  });

  it('is null without mana snapshots', () => {
    expect(
      manaSummary(
        [{ timestamp: 0, type: 'cast', sourceID: 1, abilityGameID: 1 }],
        1,
      ),
    ).toBeNull();
  });
});

describe('buildProfile for a healer', () => {
  // Healing table rows as WCL returns them for Jameswarren: `total` is
  // effective healing, `overheal` comes on the side.
  const healing: AbilityTable = {
    data: {
      totalTime: 329_775,
      entries: [
        {
          name: 'Flash Heal',
          guid: 2061,
          type: 2,
          total: 548_075,
          overheal: 119_266,
        },
        {
          name: 'Chiral Marrowgraft',
          guid: 1316938,
          type: 8,
          total: 426_519,
          overheal: 8_768_790,
        },
      ],
    },
  };
  const damage: AbilityTable = {
    data: {
      totalTime: 329_775,
      entries: [{ name: 'Holy Fire', guid: 14914, type: 2, total: 2_451_000 }],
    },
  };
  const raid: RaidContext = {
    healing: 211_302_000,
    damageTaken: 212_000_000,
    healers: 3,
    players: 14,
  };
  const raw: RawParseData = {
    metric: 'hps',
    amountTable: healing,
    damageTable: damage,
    casts: {
      data: {
        totalTime: 329_775,
        entries: [
          { name: 'Flash Heal', guid: 2061, type: 2, total: 4 },
          { name: 'Holy Fire', guid: 14914, type: 2, total: 25 },
        ],
      },
    },
    buffs: { data: { auras: [], totalTime: 329_775 } },
    deaths: { data: { entries: [] } },
    castEvents: [
      { ...RAW_CAST, timestamp: 1000, abilityGameID: 2061 },
      {
        ...RAW_CAST,
        timestamp: 300_000,
        abilityGameID: 14914,
        classResources: [{ amount: 250000, max: 250000, type: 0 }],
      },
    ],
    combatantInfo: null,
    raid,
  };
  const p = buildProfile(
    {
      player: 'Jameswarren',
      reportCode: 'VwnQy1WM7pAbKzg4',
      fightId: 1,
      fightStartMs: 0,
      fightEndMs: 329_775,
    },
    raw,
  );

  it('keeps effective healing as the amount and overheal per ability', () => {
    const flash = p.abilities.find((a) => a.name === 'Flash Heal')!;
    expect(flash.amount).toBe(548_075);
    expect(flash.overheal).toBe(119_266);
    expect(p.healer!.effective).toBe(974_594);
    expect(p.healer!.overheal).toBe(8_888_056);
  });

  it('adds damage done, mana and the raid context', () => {
    expect(p.abilities.find((a) => a.name === 'Holy Fire')!.damage).toBe(
      2_451_000,
    );
    expect(p.healer!.damagePerSec).toBeCloseTo(2_451_000 / 329.775, 3);
    expect(p.healer!.mana!.endPct).toBe(100);
    expect(p.healer!.raid).toEqual(raid);
  });
});

function healer(over: {
  healing: number;
  overheal: number;
  durationMs: number;
  raid: RaidContext;
  mana?: { endPct: number; minPct: number; spentPctPerMin: number };
}): ParseProfile {
  const p = fakeProfile({
    durationMs: over.durationMs,
    abilities: [{ name: 'Holy Word: Serenity', amount: over.healing }],
  });
  return {
    ...p,
    healer: {
      effective: over.healing,
      overheal: over.overheal,
      damagePerSec: 0,
      damageAbilities: [],
      mana: over.mana ?? null,
      raid: over.raid,
    },
  };
}

// Jameswarren against three heal.3 Archon tops: raid healing 641k vs
// ~1.09M per second, his share 15.4% vs ~28%.
const S = 329.775;
const target = healer({
  healing: 98_695 * S,
  overheal: 104_216 * S,
  durationMs: 329_775,
  raid: {
    healing: 640_749 * S,
    damageTaken: 642_856 * S,
    healers: 3,
    players: 14,
  },
  mana: { endPct: 100, minPct: 81, spentPctPerMin: 45.1 },
});
const tops = [
  [306_674, 1_090_949],
  [313_161, 1_123_751],
  [282_629, 957_092],
].map(([hps, raidHps]) =>
  healer({
    healing: hps! * 310,
    overheal: hps! * 0.8 * 310,
    durationMs: 310_000,
    raid: {
      healing: raidHps! * 310,
      damageTaken: raidHps! * 1.03 * 310,
      healers: 3,
      players: 20,
    },
    mana: { endPct: 54, minPct: 54, spentPctPerMin: 95 },
  }),
);

describe('compareHealer', () => {
  const h = compareHealer(target, tops, {
    filter: 'heal.3',
    applied: true,
    found: 3,
  });

  it('separates the raid context from the healer', () => {
    expect(h.context.healers!.target).toBe(3);
    expect(h.context.topHealerCounts).toEqual([3, 3, 3]);
    expect(h.context.raidHealingPerSec!.target).toBeCloseTo(640_749, 0);
    expect(h.context.raidHealingPerSec!.median).toBeCloseTo(1_090_949, 0);
    expect(h.context.healingSharePct!.target).toBeCloseTo(15.4, 1);
    expect(h.context.healingSharePct!.median).toBeCloseTo(28.1, 1);
    // 15.4% of the median top raid's 1.09M healing per second.
    expect(h.context.hpsAtMedianRaidVolume!).toBeCloseTo(
      0.15403 * 1_090_949,
      -2,
    );
  });

  it('compares overheal and mana', () => {
    expect(h.execution.overhealPct.target).toBeCloseTo(51.4, 1);
    expect(h.execution.overhealPct.median).toBeCloseTo(44.4, 1);
    expect(h.execution.manaEndPct!.target).toBe(100);
    expect(h.execution.manaEndPct!.median).toBe(54);
    expect(h.execution.manaTops).toBe(3);
  });

  it('renders the healer sections and prompt context', () => {
    const r = compare({
      target,
      tops,
      setKind: 'same-tree',
      scan: {
        pagesScanned: 10,
        pageCap: 10,
        rowsScanned: 1000,
        sameTreeFound: 3,
        keptRanks: [402, 474, 832],
      },
      buildChoice: [],
      heroAbilityTrees: {},
      role: 'healer',
      healerFilter: { filter: 'heal.3', applied: true, found: 3 },
    });
    const ctx = {
      className: 'Priest',
      specName: 'Holy',
      bossName: "Nek'zali the Soulcoiler",
      difficulty: 4,
      kill: true,
      metric: 'hps',
    };
    const md = renderReport(r, ctx);
    expect(md).toContain(
      '## Healing context (raid and fight, not your execution)',
    );
    expect(md).toContain('WCL rankings filter `heal.3`');
    expect(md).toContain('## Healer execution');
    expect(md).toContain('| Overheal you | Overheal median |');
    expect(md).toMatch(/Role: \*\*healer\*\*, ranked by HPS/);
    const { system, user } = buildParseAnalysisPrompt(r, {
      ...ctx,
      requestedTop: 10,
    });
    expect(system).toContain('# Healers (when the context says Role: healer)');
    expect(system).toMatch(/Never present an HPS gap/);
    expect(system).toMatch(
      /caveat line must say .* healing parses are less diagnostic than damage parses/,
    );
    expect(user).toContain('Role: healer (ranked by HPS)');
    expect(user).toContain('Healer-count filter: heal.3 applied');
    expect(user).toMatch(/Share of raid healing: you 15\.4% vs median 28\.1%/);
  });
});

describe('classifyCooldown for healers', () => {
  it("scores a healer's self-buff cooldown even when it isn't pressed on pull", () => {
    // Apotheosis: first pressed ~1:30 into the kill by the tops.
    const tops = [90_000, 95_000, 100_000].map((t) =>
      fakeProfile({
        abilities: [{ name: 'Apotheosis', castTimesMs: [t, t + 120_000] }],
        buffUptimes: [{ id: 1, name: 'Apotheosis', uptimePct: 20 }],
      }),
    );
    expect(classifyCooldown('Apotheosis', 1, tops, 'dps')).toBe('none');
    expect(classifyCooldown('Apotheosis', 1, tops, 'healer')).toBe('buff');
  });
});

describe('itemDamageNames', () => {
  it('keeps a big row with item art but no worn item in execution', () => {
    // Ancient Teachings (Mistweaver), icon inv_jewelcrafting_jadeserpent,
    // 43% of Ee's healing; Omnium Folio is a real item at ~1%.
    const p = fakeProfile({
      abilities: [
        { name: 'Vivify', castTimesMs: [0], amount: 50 },
        {
          name: 'Ancient Teachings',
          amount: 45,
          icon: 'inv_jewelcrafting_jadeserpent.jpg',
        },
        {
          name: 'Omnium Folio',
          amount: 1,
          icon: 'inv_12_profession_inscription_folio.jpg',
        },
      ],
    });
    expect([...itemDamageNames([p], new Set())]).toEqual(['Omnium Folio']);
  });
});

describe('loadRankings', () => {
  it('keys filtered pages apart and keeps the unfiltered key unchanged', async () => {
    const keys: string[] = [];
    const ctx: WclFetchContext = {
      cache: {
        cached: async <T>(key: string): Promise<T> => {
          keys.push(key);
          return [] as T;
        },
        stats: () => ({ hits: 0, misses: 0, expired: 0, staleFallbacks: 0 }),
      },
      parseTtlMs: 1,
      rankingsTtlMs: 1,
    };
    const args = {
      encounterId: 3470,
      difficulty: 4,
      className: 'Priest',
      specName: 'Holy',
      metric: 'hps' as const,
    };
    await loadRankings(ctx, args);
    await loadRankings(ctx, { ...args, filter: 'heal.3', page: 2 });
    expect(keys).toEqual([
      'rankings:3470:4:Priest:Holy:hps:all:talents:p1',
      'rankings:3470:4:Priest:Holy:hps:all:filter=heal.3:talents:p2',
    ]);
  });
});
