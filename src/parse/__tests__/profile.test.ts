import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { TableAbilityEntry } from '../../apis/warcraftlogs/index.js';
import {
  buildTalentIndex,
  loadTalentIndex,
} from '../../sync/wcl/talent-index.js';
import {
  activeTimePct,
  applyCooldowns,
  averageItemLevel,
  buildProfile,
  detectCooldowns,
  detectHeroTree,
  distinctUses,
  median,
  type ParseProfile,
  type ParseRef,
  type RawParseData,
} from '../profile.js';

interface Fixture {
  ref: ParseRef;
  raw: RawParseData;
}

function loadFixture(name: string): Fixture {
  const url = new URL(`./fixtures/${name}`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf-8')) as Fixture;
}

// Celna, Shadow Priest, Heroic Nek'zali kill (VwnQy1WM7pAbKzg4#1).
const celna = loadFixture('celna-nekzali-h.json');
// Blevota, #1 Heroic Nek'zali Shadow parse (hYCAmBbP4nk8zKFM#2), ranked at 307,511 dps.
const blevota = loadFixture('blevota-nekzali-h.json');

describe('buildProfile (real Celna parse)', () => {
  const profile = buildProfile(celna.ref, celna.raw);

  it('computes fight-wide dps, duration and CPM', () => {
    expect(profile.durationMs).toBe(329_775);
    expect(profile.amount).toBeCloseTo(157_798.1, 0);
    // 242 casts in the Casts table over 5.496 minutes
    expect(profile.cpm).toBeCloseTo(44.03, 2);
  });

  it('merges cast and damage entries by name even when ids differ', () => {
    const volley = profile.abilities.find((a) => a.name === 'Void Volley');
    expect(volley).toMatchObject({
      id: 1_242_173, // cast id; the damage entry is 1242189
      casts: 40,
      amount: 4_983_785,
    });
    expect(volley?.castTimesMs).toHaveLength(40);
    expect(volley?.cpm).toBeCloseTo(40 / (329_775 / 60_000), 5);
  });

  it('keeps damage-only abilities (procs, pets) with zero casts', () => {
    const apparition = profile.abilities.find(
      (a) => a.name === 'Shadowy Apparition',
    );
    expect(apparition).toMatchObject({ casts: 0, amount: 4_498_111 });
    expect(apparition?.castTimesMs).toEqual([]);
  });

  it('sorts abilities by amount and shares sum to 100%', () => {
    expect(profile.abilities[0]?.name).toBe('Shadow Word: Madness');
    const total = profile.abilities.reduce((s, a) => s + a.sharePct, 0);
    expect(total).toBeCloseTo(100, 6);
  });

  it('cast times are relative to the fight start and sorted', () => {
    const flay = profile.abilities.find((a) => a.name === 'Mind Flay');
    const times = flay?.castTimesMs ?? [];
    expect(times.length).toBe(59);
    expect(times[0]).toBeGreaterThanOrEqual(0);
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    expect(times[times.length - 1]).toBeLessThanOrEqual(profile.durationMs);
  });

  it('measures active time including channels', () => {
    expect(profile.activeTimePct).toBeCloseTo(92.2, 1);
    const withoutChannels = activeTimePct(
      celna.raw.castEvents.filter((e) => !e.fake),
      { data: { auras: [], totalTime: 0 } },
      celna.ref,
    );
    expect(withoutChannels).toBeLessThan(profile.activeTimePct);
  });

  it('computes buff uptimes as % of the fight', () => {
    const flask = profile.buffUptimes.find(
      (b) => b.name === 'Flask of the Blood Knights',
    );
    expect(flask?.uptimePct).toBeCloseTo(100, 0);
    const pi = profile.buffUptimes.find((b) => b.name === 'Power Infusion');
    expect(pi?.uptimePct).toBeCloseTo((60_047 / 329_775) * 100, 5);
  });

  it('reads ilvl and stats from CombatantInfo', () => {
    // 2H weapon with empty off-hand counts twice, shirt/tabard excluded
    expect(profile.itemLevel).toBe(335.6);
    expect(profile.stats).toEqual({
      crit: 448,
      haste: 1366,
      mastery: 1308,
      vers: 73,
      primary: 3826,
    });
    expect(profile.deaths).toEqual([]);
  });

  it('names talents via the talent index by node id', () => {
    const index = buildTalentIndex({
      synced_at: 'test',
      patch: 'test',
      by_id: {
        '103674': {
          name: 'Voidform',
          class: 'priest',
          specs: ['shadow'],
          tree: 'spec_talent',
          hero_tree: null,
          node_id: 82657,
        },
      },
    });
    const withNames = buildProfile(celna.ref, celna.raw, index);
    expect(withNames.talents).toHaveLength(80);
    expect(withNames.talents?.[0]).toEqual({
      id: 103674,
      nodeId: 82657,
      name: 'Voidform',
      rank: 1,
    });
    expect(withNames.talents?.filter((t) => t.name)).toHaveLength(1);
  });

  it('leaves ilvl/stats/talents unset when CombatantInfo is missing', () => {
    const p = buildProfile(celna.ref, { ...celna.raw, combatantInfo: null });
    expect(p.itemLevel).toBeUndefined();
    expect(p.stats).toBeUndefined();
    expect(p.talents).toBeUndefined();
    expect(p.amount).toBeCloseTo(157_798.1, 0);
  });

  it('keeps ability icons and the equipped trinket icons', () => {
    const info = celna.raw.combatantInfo!;
    const gear = [...(info.gear ?? [])];
    gear[12] = { id: 250215, icon: 'inv_alchemy_90_flask_red.jpg' };
    gear[13] = { id: 0, icon: 'inv_axe_02.jpg' };
    const casts = {
      data: {
        ...celna.raw.casts.data,
        entries: [
          {
            name: "Freightrunner's Flask",
            guid: 1_250_533,
            type: 8,
            total: 3,
            abilityIcon: 'inv_alchemy_90_flask_red.jpg',
          },
        ],
      },
    };
    const p = buildProfile(celna.ref, {
      ...celna.raw,
      casts,
      combatantInfo: { ...info, gear },
    });
    // Empty slot (id 0) is skipped.
    expect(p.trinketIcons).toEqual(['inv_alchemy_90_flask_red.jpg']);
    expect(
      p.abilities.find((a) => a.name === "Freightrunner's Flask")?.icon,
    ).toBe('inv_alchemy_90_flask_red.jpg');
  });

  it('maps deaths to fight-relative time and killing ability', () => {
    const p = buildProfile(celna.ref, {
      ...celna.raw,
      deaths: {
        data: {
          entries: [
            {
              name: 'Celna',
              id: 10,
              timestamp: celna.ref.fightStartMs + 200_000,
              killingBlow: { name: 'Caustic Waves', guid: 1_292_403 },
            },
            {
              name: 'Celna',
              id: 10,
              timestamp: celna.ref.fightStartMs + 250_000,
              killingBlow: null,
            },
          ],
        },
      },
    });
    expect(p.deaths).toEqual([
      { atMs: 200_000, killingAbility: 'Caustic Waves' },
      { atMs: 250_000 },
    ]);
  });

  it('rejects a zero-length fight', () => {
    expect(() =>
      buildProfile(
        { ...celna.ref, fightEndMs: celna.ref.fightStartMs },
        celna.raw,
      ),
    ).toThrow(/duration/);
  });
});

describe('buildProfile: composite damage rows', () => {
  // Shapes and totals from Syphin, Diabolist Demonology (VwnQy1WM7pAbKzg4#1).
  const entry = (
    name: string,
    guid: number,
    total: number,
    subentries?: TableAbilityEntry[],
  ): TableAbilityEntry => ({
    name,
    guid,
    type: 32,
    total,
    ...(subentries ? { subentries } : {}),
  });
  const table = (entries: TableAbilityEntry[]) => ({
    data: { entries, totalTime: 330_000 },
  });
  const raw: RawParseData = {
    ...celna.raw,
    castEvents: [],
    casts: table([
      entry("Hand of Gul'dan", 105_174, 64),
      entry('Ruination', 434_635, 6),
      entry('Shadow Bolt', 686, 37),
      entry('Felstorm', 89_751, 3),
    ]),
    amountTable: table([
      entry("Hand of Gul'dan", 105_174, 2_340_658, [
        entry("Hand of Gul'dan", 86_040, 1_382_694),
        entry('Ruination', 434_636, 957_964),
      ]),
      // Infernal Bolt is logged as a Shadow Bolt cast: stays merged.
      entry('Shadow Bolt', 686, 2_774_901, [
        entry('Infernal Bolt', 434_506, 1_688_444),
        entry('Shadow Bolt', 686, 1_086_457),
      ]),
      // A pet row never lists itself: Felstorm damage stays on the pet.
      // The Felguard's row carries its random name and the summon id.
      entry('Neelkrill', 30_146, 2_059_901, [
        entry('Melee', 1, 1_108_027),
        entry('Felstorm', 89_753, 951_874),
      ]),
    ]),
  };
  const ref = { ...celna.ref, fightEndMs: celna.ref.fightStartMs + 330_000 };
  const p = buildProfile(ref, raw);
  const byName = (name: string) => p.abilities.find((a) => a.name === name);

  it('splits a separately cast spell out of its family row', () => {
    expect(byName('Ruination')).toMatchObject({ casts: 6, amount: 957_964 });
    expect(byName("Hand of Gul'dan")).toMatchObject({
      casts: 64,
      amount: 1_382_694,
    });
  });

  it('keeps never-cast subentries and pet attacks on their row', () => {
    expect(byName('Shadow Bolt')?.amount).toBe(2_774_901);
    expect(byName('Infernal Bolt')).toBeUndefined();
    expect(byName('Summon Felguard')?.amount).toBe(2_059_901);
    expect(byName('Felstorm')).toMatchObject({ casts: 3, amount: 0 });
  });

  it('names a permanent pet row after its summon, not its random name', () => {
    expect(byName('Neelkrill')).toBeUndefined();
    expect(byName('Summon Felguard')).toMatchObject({
      id: 30_146,
      casts: 0,
      amount: 2_059_901,
    });
  });

  it('keeps the fight total unchanged', () => {
    const total = p.abilities.reduce((s, a) => s + a.amount, 0);
    expect(total).toBe(2_340_658 + 2_774_901 + 2_059_901);
  });
});

describe('buildProfile (real top parse)', () => {
  it("matches WCL's ranking amount", () => {
    const p = buildProfile(blevota.ref, blevota.raw);
    expect(p.amount).toBeCloseTo(307_511.04, 0);
    expect(p.activeTimePct).toBeGreaterThan(95);
  });
});

describe('averageItemLevel', () => {
  const item = (itemLevel: number) => ({ id: 1, itemLevel });
  const slots = (n: number, ilvl: number) =>
    Array.from({ length: n }, () => item(ilvl));

  it('counts a two-hander twice when the off-hand slot is empty', () => {
    const gear = slots(16, 300);
    gear[15] = item(316);
    gear[16] = { id: 0, itemLevel: 0 };
    gear[3] = item(1); // shirt
    gear.push(item(1)); // tabard, slot 17
    // 14 non-weapon slots at 300 + 316 twice = 4832 / 16
    expect(averageItemLevel(gear)).toBe(302);
  });

  it('does not double the main hand when an off-hand is equipped', () => {
    const gear = slots(17, 300);
    gear[3] = item(1);
    gear[15] = item(316);
    gear[16] = item(284);
    expect(averageItemLevel(gear)).toBe(300);
  });

  it('returns undefined for no gear', () => {
    expect(averageItemLevel([])).toBeUndefined();
  });
});

function fakeProfile(
  durationMs: number,
  abilities: Array<{ id: number; name: string; castTimesMs: number[] }>,
): ParseProfile {
  return {
    player: 'x',
    reportCode: 'r',
    fightId: 1,
    durationMs,
    amount: 0,
    activeTimePct: 0,
    cpm: 0,
    abilities: abilities.map((a) => ({
      ...a,
      casts: a.castTimesMs.length,
      cpm: 0,
      amount: 0,
      sharePct: 0,
    })),
    cooldowns: [],
    buffUptimes: [],
    deaths: [],
    heroTree: null,
  };
}

describe('detectCooldowns', () => {
  const every = (stepMs: number, durationMs: number) =>
    Array.from(
      { length: Math.floor(durationMs / stepMs) },
      (_, i) => i * stepMs,
    );

  it('flags abilities whose shortest spacing across tops is >= 45s', () => {
    const tops = [0, 1, 2].map(() =>
      fakeProfile(300_000, [
        { id: 1, name: 'Big CD', castTimesMs: every(90_000, 300_000) },
        { id: 2, name: 'Filler', castTimesMs: every(2_000, 300_000) },
        { id: 3, name: 'Once', castTimesMs: [5_000] },
      ]),
    );
    expect(detectCooldowns(tops)).toEqual([
      { id: 1, name: 'Big CD' },
      { id: 3, name: 'Once' },
    ]);
  });

  it('ignores abilities only a minority of tops cast', () => {
    const tops = [
      fakeProfile(300_000, [
        { id: 9, name: 'Shield', castTimesMs: [0, 60_000] },
      ]),
      fakeProfile(300_000, []),
      fakeProfile(300_000, []),
      fakeProfile(300_000, [{ id: 9, name: 'Shield', castTimesMs: [0] }]),
    ];
    expect(detectCooldowns(tops)).toEqual([]);
  });

  // Real Celna execution set (Lajiànmu, Джэйл, 체인풀링이밉다): one top never
  // hard-casts Vampiric Touch, one casts it twice 87s apart, one re-applies
  // it within seconds. The old median-spacing rule read [87s, 13.5s] as a
  // 50s "cooldown".
  it('does not treat a refreshed DoT with a few long gaps as a cooldown', () => {
    const tops = [
      fakeProfile(214_000, [
        { id: 34914, name: 'Vampiric Touch', castTimesMs: [61_000, 148_000] },
        { id: 194249, name: 'Voidform', castTimesMs: [8_000, 161_000] },
        { id: 10060, name: 'Power Infusion', castTimesMs: [13_000, 161_000] },
        { id: 1, name: 'Potion', castTimesMs: [3_000] },
      ]),
      fakeProfile(203_000, [
        {
          id: 34914,
          name: 'Vampiric Touch',
          castTimesMs: [56_000, 74_000, 78_000, 140_000, 172_000, 177_000],
        },
        { id: 194249, name: 'Voidform', castTimesMs: [6_000, 173_000] },
        { id: 10060, name: 'Power Infusion', castTimesMs: [6_000, 173_000] },
      ]),
      fakeProfile(232_000, [
        { id: 194249, name: 'Voidform', castTimesMs: [5_000, 128_000] },
        { id: 10060, name: 'Power Infusion', castTimesMs: [5_000, 128_000] },
        { id: 1, name: 'Potion', castTimesMs: [5_000] },
      ]),
    ];
    expect(detectCooldowns(tops).map((c) => c.name)).toEqual([
      'Potion',
      'Power Infusion',
      'Voidform',
    ]);
  });

  it('tolerates one reset in a larger set (3/4 agreement)', () => {
    const tops = [0, 1, 2, 3].map((i) =>
      fakeProfile(300_000, [
        {
          id: 1,
          name: 'Big CD',
          castTimesMs: i === 0 ? [0, 10_000, 120_000] : [0, 120_000, 240_000],
        },
      ]),
    );
    expect(detectCooldowns(tops)).toEqual([{ id: 1, name: 'Big CD' }]);
  });

  it('finds Voidform in a real top parse', () => {
    const p = buildProfile(blevota.ref, blevota.raw);
    expect(detectCooldowns([p]).map((c) => c.name)).toContain('Voidform');
  });

  it('returns [] with no tops', () => {
    expect(detectCooldowns([])).toEqual([]);
  });

  it('treats back-to-back casts (self + ally Power Infusion) as one use', () => {
    const twin = [5_000, 5_100, 125_000, 125_100, 245_000, 245_100];
    const tops = [0, 1, 2].map(() =>
      fakeProfile(300_000, [{ id: 10060, name: 'PI', castTimesMs: twin }]),
    );
    expect(detectCooldowns(tops)).toEqual([{ id: 10060, name: 'PI' }]);
    expect(distinctUses(twin)).toEqual([5_000, 125_000, 245_000]);
  });
});

describe('hero tree detection', () => {
  const realIndex = () =>
    loadTalentIndex(
      fileURLToPath(
        new URL('../../../data/blizz/talent-index.json', import.meta.url),
      ),
    );

  it('reads the hero tree from talent node ids', async () => {
    const index = await realIndex();
    expect(buildProfile(celna.ref, celna.raw, index).heroTree).toBe(
      'voidweaver',
    );
    expect(buildProfile(blevota.ref, blevota.raw, index).heroTree).toBe(
      'archon',
    );
    expect(detectHeroTree(celna.raw.combatantInfo, index)).toBe('voidweaver');
  });

  it('marks hero talents with their tree', async () => {
    const index = await realIndex();
    const talents = buildProfile(celna.ref, celna.raw, index).talents ?? [];
    const hero = talents.filter((t) => t.heroTree);
    expect(hero.length).toBeGreaterThan(0);
    expect(hero.every((t) => t.heroTree === 'voidweaver')).toBe(true);
  });

  it('is null without CombatantInfo or a talent index', () => {
    expect(buildProfile(celna.ref, celna.raw).heroTree).toBeNull();
    expect(detectHeroTree(null, undefined)).toBeNull();
  });
});

describe('applyCooldowns', () => {
  it('attaches use times by ability name, empty when never cast', () => {
    const p = fakeProfile(300_000, [
      { id: 1, name: 'Big CD', castTimesMs: [1_000, 120_000] },
    ]);
    const out = applyCooldowns(p, [
      { id: 1, name: 'Big CD' },
      { id: 2, name: 'Unused CD' },
    ]);
    expect(out.cooldowns).toEqual([
      { id: 1, name: 'Big CD', useTimesMs: [1_000, 120_000] },
      { id: 2, name: 'Unused CD', useTimesMs: [] },
    ]);
    expect(p.cooldowns).toEqual([]);
  });
});

describe('median', () => {
  it('handles odd, even and empty inputs', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBe(0);
  });
});
