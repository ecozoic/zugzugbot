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
  alignPetNames,
  applyCooldowns,
  AUTO_ATTACK_CAST_IDS,
  averageItemLevel,
  BASELINE_SUMMON_NAMES,
  buildProfile,
  castEntries,
  chargeCooldown,
  detectCooldowns,
  detectHeroTree,
  distinctUses,
  isPetNamedRow,
  median,
  permanentPetName,
  possibleUses,
  rechargeBoundMs,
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
    // Band starts are fight-relative (consumables.ts secondary buffs).
    expect(pi?.bandStartsMs?.length).toBeGreaterThan(0);
    for (const s of pi?.bandStartsMs ?? []) {
      expect(s).toBeGreaterThanOrEqual(-60_000);
      expect(s).toBeLessThanOrEqual(profile.durationMs);
    }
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
    gear[3] = { id: 151116, icon: 'inv_shirt_06.jpg' };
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
    // Every equipped item except empty slots.
    expect(p.gearIcons).toEqual(['inv_alchemy_90_flask_red.jpg']);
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
      // No Infernal Bolt cast in this Casts table: stays merged.
      entry('Shadow Bolt', 686, 2_774_901, [
        entry('Infernal Bolt', 434_506, 1_688_444),
        entry('Shadow Bolt', 686, 1_086_457),
      ]),
      // A pet row never lists itself: Felstorm damage stays on the pet.
      // The Felguard's row carries its random name and the summon id,
      // and its only source is the pet of that name.
      {
        ...entry('Neelkrill', 30_146, 2_059_901, [
          entry('Melee', 1, 1_108_027),
          entry('Felstorm', 89_753, 951_874),
        ]),
        sources: [{ name: 'Neelkrill', type: 'Pet' }],
      },
    ]),
  };
  const ref = { ...celna.ref, fightEndMs: celna.ref.fightStartMs + 330_000 };
  // Summon Felguard is a Demonology talent (spell 30146) in the index.
  const index = buildTalentIndex({
    synced_at: 'test',
    patch: 'test',
    by_id: {
      '141000': {
        name: 'Summon Felguard',
        class: 'warlock',
        specs: ['demonology'],
        tree: 'spec_talent',
        hero_tree: null,
        node_id: 1,
        spell_id: 30_146,
      },
    },
  });
  const p = buildProfile(ref, raw, index);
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
    expect(byName('Summon Felguard')?.petNamed).toBeUndefined();
  });

  it('marks the row for alignPetNames when the summon is unknown', () => {
    const plain = buildProfile(ref, raw);
    expect(plain.abilities.find((a) => a.name === 'Neelkrill')).toMatchObject({
      id: 30_146,
      petNamed: true,
    });
  });

  it('keeps the fight total unchanged', () => {
    const total = p.abilities.reduce((s, a) => s + a.amount, 0);
    expect(total).toBe(2_340_658 + 2_774_901 + 2_059_901);
  });
});

describe('castEntries: composite Casts rows', () => {
  // Shapes and totals from Vaihalla, Mountain Thane Fury
  // (VwnQy1WM7pAbKzg4#1), and 小祁大王's Odyn's Fury row
  // (h2zcq6VNGjJHda9F#4). A composite row's own total counts only its
  // own spell.
  const entry = (
    name: string,
    guid: number,
    total: number,
    subentries?: TableAbilityEntry[],
  ): TableAbilityEntry => ({
    name,
    guid,
    type: 1,
    total,
    ...(subentries ? { subentries } : {}),
  });
  const table = (entries: TableAbilityEntry[]) => ({
    data: { entries, totalTime: 330_000 },
  });
  const casts = table([
    entry('Thunder Clap', 6343, 1, [
      entry('Thunder Blast', 435_222, 18),
      entry('Thunder Clap', 6343, 1),
    ]),
    entry("Odyn's Fury", 385_060, 9, [
      entry("Odyn's Fury Off-Hand", 385_061, 18),
      entry("Odyn's Fury", 385_060, 9),
      entry("Odyn's Fury", 385_062, 9),
    ]),
    entry('Rampage', 184_367, 87),
  ]);

  it('pulls a separately cast spell out of its family row', () => {
    expect(castEntries(casts).map((e) => [e.name, e.guid, e.total])).toEqual([
      ['Thunder Clap', 6343, 1],
      ['Thunder Blast', 435_222, 18],
      ["Odyn's Fury", 385_060, 9],
      ['Rampage', 184_367, 87],
    ]);
  });

  it('skips a proc logged as a cast alongside another cast', () => {
    // Razukó (Fatebound Assassination, VwnQy1WM7pAbKzg4#1): the coin flip
    // lands in the finisher's millisecond (61916 Envenom, 61917 coin).
    const fate = table([
      entry('Hand of Fate', 452_536, 0, [
        entry('Fatebound Coin (Tails)', 452_538, 4),
      ]),
      entry('Envenom', 32_645, 3),
    ]);
    const ev = (timestamp: number, abilityGameID: number) => ({
      timestamp,
      type: 'cast',
      sourceID: 11,
      abilityGameID,
    });
    const events = [
      ev(48_619, 452_538),
      ev(58_918, 32_645),
      ev(58_918, 452_538),
      ev(61_916, 32_645),
      ev(61_917, 452_538),
      ev(65_923, 32_645),
      ev(65_923, 452_538),
    ];
    expect(castEntries(fate, events).map((e) => e.name)).toEqual([
      'Hand of Fate',
      'Envenom',
    ]);
    // Thunder Blast has its own GCD: kept.
    const thunder = [ev(47_022, 435_222), ev(49_000, 184_367)];
    expect(castEntries(casts, thunder).map((e) => e.name)).toContain(
      'Thunder Blast',
    );
  });

  it('skips a subentry that is also its own row', () => {
    const both = table([
      entry('Shadow Bolt', 686, 37, [entry('Infernal Bolt', 434_506, 8)]),
      entry('Infernal Bolt', 434_506, 8),
    ]);
    expect(castEntries(both).map((e) => e.name)).toEqual([
      'Shadow Bolt',
      'Infernal Bolt',
    ]);
  });

  it('counts the folded casts in buildProfile and splits their damage', () => {
    const raw: RawParseData = {
      ...celna.raw,
      castEvents: [],
      casts,
      amountTable: table([
        entry('Thunder Clap', 6343, 2_130_320, [
          entry('Thunder Blast', 435_222, 2_040_722),
          entry('Thunder Clap', 6343, 89_598),
        ]),
      ]),
    };
    const ref = { ...celna.ref, fightEndMs: celna.ref.fightStartMs + 330_000 };
    const p = buildProfile(ref, raw);
    expect(p.abilities.find((a) => a.name === 'Thunder Blast')).toMatchObject({
      casts: 18,
      amount: 2_040_722,
    });
    expect(p.abilities.find((a) => a.name === 'Thunder Clap')).toMatchObject({
      casts: 1,
      amount: 89_598,
    });
    expect(p.cpm).toBeCloseTo((1 + 18 + 9 + 87) / 5.5, 5);
  });
});

describe('buildProfile: auto attacks logged as casts', () => {
  // Dahood (Retribution, VwnQy1WM7pAbKzg4#1): Crusading Strikes swings
  // logged as casts every ~1–3s (47929, 50671, 51739, 51781, 52810...).
  const ref = { ...celna.ref, fightEndMs: celna.ref.fightStartMs + 60_000 };
  const start = ref.fightStartMs;
  const swing = (t: number) => ({
    timestamp: start + t,
    type: 'cast',
    sourceID: 8,
    abilityGameID: 408_385,
  });
  it('lists Crusading Strikes as an auto attack', () => {
    expect(AUTO_ATTACK_CAST_IDS.has(408_385)).toBe(true);
  });
  const raw: RawParseData = {
    ...celna.raw,
    buffs: { data: { auras: [], totalTime: 60_000 } },
    castEvents: [
      ...Array.from({ length: 40 }, (_, i) => swing(i * 1_500)),
      {
        timestamp: start + 30_000,
        type: 'cast',
        sourceID: 8,
        abilityGameID: 255_937,
      },
    ],
    casts: {
      data: {
        totalTime: 60_000,
        entries: [
          { name: 'Crusading Strikes', guid: 408_385, type: 1, total: 40 },
          { name: 'Wake of Ashes', guid: 255_937, type: 1, total: 1 },
        ],
      },
    },
  };
  const p = buildProfile(ref, raw);

  it('leaves swings out of active time and total CPM', () => {
    // Only Wake of Ashes' GCD counts: 1.5s of 60s.
    expect(p.activeTimePct).toBeCloseTo(2.5, 5);
    expect(p.cpm).toBe(1);
  });

  it('keeps the auto attack as its own ability row', () => {
    expect(
      p.abilities.find((a) => a.name === 'Crusading Strikes'),
    ).toMatchObject({ casts: 40 });
  });
});

describe('buildProfile: baseline warlock demons', () => {
  // Pet-named rows from Heroic Nek'zali Demonology tops: an Imp
  // "루프토그" (688, nHVBPyG4f1Q8Tk36#19) and a Felhunter "Luuphom"
  // (691, TDgdYAbH9R6nKk2t#5). No talent index needed.
  const petRow = (name: string, guid: number, total: number) => ({
    name,
    guid,
    type: 4,
    total,
    abilityIcon: 'spell_shadow_summonimp.jpg',
    sources: [{ name, type: 'Pet' }],
  });
  const raw: RawParseData = {
    ...celna.raw,
    castEvents: [],
    casts: { data: { entries: [], totalTime: 300_000 } },
    amountTable: {
      data: {
        totalTime: 300_000,
        entries: [
          petRow('루프토그', 688, 3_835_556),
          petRow('Luuphom', 691, 3_309_333),
        ],
      },
    },
  };
  const ref = { ...celna.ref, fightEndMs: celna.ref.fightStartMs + 300_000 };

  it('names Imp and Felhunter rows after their summon', () => {
    const p = buildProfile(ref, raw);
    expect(p.abilities.map((a) => [a.name, a.id, a.petNamed])).toEqual([
      ['Summon Imp', 688, undefined],
      ['Summon Felhunter', 691, undefined],
    ]);
  });

  it('covers the four baseline demons', () => {
    expect([...BASELINE_SUMMON_NAMES.entries()]).toEqual([
      [688, 'Summon Imp'],
      [691, 'Summon Felhunter'],
      [697, 'Summon Voidwalker'],
      [366_222, 'Summon Sayaad'],
    ]);
  });
});

describe('isPetNamedRow', () => {
  // Real rows: Syphin (Demonology), Bedsteolde (Beast Mastery,
  // W8qyTHrB3Qk7PnGw#4), 모비노기 (Unholy, JMkavq7H9Rzyf2FC#8).
  const row = (name: string, sources: Array<[string, string]>) => ({
    name,
    guid: 1,
    type: 1,
    total: 1,
    sources: sources.map(([n, type]) => ({ name: n, type })),
  });

  it('is a row named after its only pet source', () => {
    expect(isPetNamedRow(row('Neelkrill', [['Neelkrill', 'Pet']]))).toBe(true);
    expect(isPetNamedRow(row('Nimb', [['Nimb', 'Pet']]))).toBe(true);
    expect(isPetNamedRow(row('지하돌격자', [['지하돌격자', 'Pet']]))).toBe(
      true,
    );
  });

  it('is not a spell-named pet row, a shared row or a player row', () => {
    expect(
      isPetNamedRow(row('Summon Demonic Tyrant', [['Demonic Tyrant', 'Pet']])),
    ).toBe(false);
    expect(
      isPetNamedRow(
        row('Blood Beast', [
          ['Blood Beast', 'Pet'],
          ['모비노기', 'DeathKnight'],
        ]),
      ),
    ).toBe(false);
    expect(isPetNamedRow(row('Kill Command', [['Nimb', 'Pet']]))).toBe(false);
    expect(isPetNamedRow(row('Fracture', [['Infynite', 'DemonHunter']]))).toBe(
      false,
    );
  });
});

describe('alignPetNames', () => {
  const withPets = (pets: Array<[string, number, number]>) =>
    fakeProfile(
      300_000,
      pets.map(([name, id]) => ({ id, name, castTimesMs: [] })),
    );
  const mark = (p: ParseProfile, amounts: number[]) => ({
    ...p,
    abilities: p.abilities.map((a, i) => ({
      ...a,
      amount: amounts[i]!,
      petNamed: true as const,
    })),
  });

  it('renames personal pet names to one name per summon spell', () => {
    // Two Beast Mastery hunters (Call Pet 1 = 883) and their pets'
    // personal names (Nimb is Bedsteolde's real row, the second is made
    // up); "Lesser Ghoul" is a creature name both share.
    const a = mark(
      withPets([
        ['Nimb', 883, 0],
        ['Lesser Ghoul', 275_430, 0],
      ]),
      [500, 50],
    );
    const b = mark(
      withPets([
        ['Fluffles', 883, 0],
        ['Lesser Ghoul', 275_430, 0],
      ]),
      [700, 60],
    );
    const [x, y] = alignPetNames([a, b]);
    expect(x!.abilities.map((p) => [p.name, p.amount])).toEqual([
      [permanentPetName(883), 500],
      ['Lesser Ghoul', 50],
    ]);
    expect(y!.abilities.map((p) => p.name)).toEqual([
      'Permanent pet (spell 883)',
      'Lesser Ghoul',
    ]);
    expect(x!.abilities[0]?.petNamed).toBeUndefined();
  });

  it('leaves a single parse alone', () => {
    const a = mark(withPets([['Nimb', 883, 0]]), [500]);
    expect(alignPetNames([a])[0]).toBe(a);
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

  // Real Vengeance execution set for Infynite (VwnQy1WM7pAbKzg4#1):
  // fight length and use times (s) of Fiery Brand (2 charges) and Fel
  // Devastation (~40s, one charge) for the 10 Annihilator tops.
  const vengeanceTops: Array<[number, number[], number[]]> = [
    [205, [1, 45, 90, 123, 175, 197], [12, 54, 99, 140, 198]],
    [268, [4, 42, 95, 133, 166, 199, 253], [11, 53, 101, 146, 190, 259]],
    [258, [1, 19, 57, 97, 171, 200, 243], [230]],
    [267, [2, 23, 50, 98, 170, 195, 243], [12, 54, 95, 139, 180, 221, 262]],
    [222, [1, 53, 119, 146, 178, 218], [3, 56, 99, 148, 194]],
    [210, [3, 44, 106, 151, 174, 203], [7, 50, 93, 135, 181]],
    [221, [1, 30, 84, 135, 170, 215], [58]],
    [216, [5, 34, 85, 113, 181], [61, 201]],
    [252, [2, 40, 69, 125, 164, 212, 243], [23, 139, 202]],
    [258, [1, 62, 108, 144, 214, 251], []],
  ];
  const sec = (s: number[]) => s.map((x) => x * 1000);
  const vengeance = vengeanceTops.map(([d, brand, felDev]) =>
    fakeProfile(d * 1000, [
      { id: 204021, name: 'Fiery Brand', castTimesMs: sec(brand) },
      { id: 212084, name: 'Fel Devastation', castTimesMs: sec(felDev) },
    ]),
  );

  it('detects a charge cooldown spent staggered (real Fiery Brand)', () => {
    expect(detectCooldowns(vengeance)).toEqual([
      { id: 204021, name: 'Fiery Brand', charges: 2, cooldownMs: 48_000 },
    ]);
  });

  it('keeps a ~40s single-charge cooldown out (real Fel Devastation)', () => {
    const felDev = vengeance.map((p) => ({
      uses: p.abilities.find((a) => a.name === 'Fel Devastation')!.castTimesMs,
      durationMs: p.durationMs,
    }));
    expect(chargeCooldown(felDev.filter((t) => t.uses.length > 0))).toBeNull();
  });

  it('detects charges spent back to back', () => {
    // Pairs every 100s: two charges recharging in ~50s each. The window
    // 0s..202s holds 6 uses, so the recharge is at most 202 / 4 = 50.5s.
    const pairs = [0, 2_000, 100_000, 102_000, 200_000, 202_000];
    const tops = [0, 1, 2].map(() =>
      fakeProfile(300_000, [{ id: 5, name: 'Twin', castTimesMs: pairs }]),
    );
    expect(detectCooldowns(tops)).toEqual([
      { id: 5, name: 'Twin', charges: 2, cooldownMs: 50_500 },
    ]);
  });

  it('does not read a frequent self-buff as a charge cooldown', () => {
    // Real Vengeance Metamorphosis (Avade, Teicknician, Toyhazard).
    const meta = [
      [205, [6, 23, 47, 87, 94, 134, 147, 176, 192]],
      [268, [6, 19, 57, 97, 107, 141, 173, 181, 207, 254, 264]],
      [258, [2, 20, 61, 80, 104, 119, 139, 200, 207, 237]],
    ] as const;
    const tops = meta.map(([d, t]) =>
      fakeProfile(d * 1000, [
        { id: 187827, name: 'Metamorphosis', castTimesMs: sec([...t]) },
      ]),
    );
    expect(detectCooldowns(tops)).toEqual([]);
  });

  it('possibleUses: every charge at the pull plus one per recharge', () => {
    expect(possibleUses(330_000, 48_000, 2)).toBe(8);
    expect(possibleUses(300_000, 60_000)).toBe(6);
  });

  it('rechargeBoundMs: longest recharge the uses allow', () => {
    // One charge: the shortest gap.
    expect(rechargeBoundMs([0, 10, 50, 55, 200], 1)).toBe(5);
    // Two charges: 0..55 holds 4 uses (2 recharges) → 27.5.
    expect(rechargeBoundMs([0, 10, 50, 55, 200], 2)).toBe(27.5);
    expect(rechargeBoundMs([0, 10], 2)).toBeNull();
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
