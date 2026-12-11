import { beforeAll, describe, expect, it } from 'vitest';
import type { TalentIndex } from '../../sync/wcl/talent-index.js';
import {
  classifyCooldown,
  compare,
  heroAbilityTrees,
  missingTrinketAbilities,
  spread,
  type CompareInput,
  type ComparisonResult,
} from '../compare.js';
import type { ItemCatalog } from '../items.js';
import {
  applyCooldowns,
  buildProfile,
  detectCooldowns,
  type ParseProfile,
} from '../profile.js';
import { fakeProfile, loadFixture, realTalentIndex } from './helpers.js';

// Celna: Voidweaver Shadow Priest, Heroic Nek'zali (VwnQy1WM7pAbKzg4#1).
const celnaFx = loadFixture('celna-nekzali-h.json');
// Blevota: #1 Heroic Nek'zali Shadow parse, Archon (hYCAmBbP4nk8zKFM#2).
const blevotaFx = loadFixture('blevota-nekzali-h.json');

let index: TalentIndex;
let celna: ParseProfile;
let blevota: ParseProfile;

beforeAll(async () => {
  index = await realTalentIndex();
  celna = buildProfile(celnaFx.ref, celnaFx.raw, index);
  blevota = buildProfile(blevotaFx.ref, blevotaFx.raw, index);
});

function withCooldowns(target: ParseProfile, tops: ParseProfile[]) {
  const cds = detectCooldowns(tops);
  return {
    target: applyCooldowns(target, cds),
    tops: tops.map((t) => applyCooldowns(t, cds)),
  };
}

function input(overrides: Partial<CompareInput>): CompareInput {
  return {
    target: fakeProfile(),
    tops: [fakeProfile()],
    setKind: 'same-tree',
    scan: {
      pagesScanned: 1,
      pageCap: 10,
      rowsScanned: 10,
      sameTreeFound: 10,
      keptRanks: [],
    },
    buildChoice: [],
    heroAbilityTrees: {},
    ...overrides,
  };
}

describe('heroAbilityTrees', () => {
  it('maps hero talents of the class to their tree', () => {
    const trees = heroAbilityTrees(index, 'priest');
    expect(trees['Halo']).toBe('archon');
    expect(trees['Void Torrent']).toBe('voidweaver');
    expect(heroAbilityTrees(index, 'death-knight')['Halo']).toBeUndefined();
  });
});

describe('spread', () => {
  it('reports median, range and delta', () => {
    expect(spread(80, [100, 90, 110])).toEqual({
      target: 80,
      median: 100,
      min: 90,
      max: 110,
      delta: -20,
      deltaPct: -20,
    });
    expect(spread(5, []).deltaPct).toBeNull();
  });
});

describe('compare: Archon target vs Voidweaver tops (mixed)', () => {
  it('leaves Voidweaver-only abilities out of execution', () => {
    const { target, tops } = withCooldowns(blevota, [celna]);
    const result = compare(
      input({
        target,
        tops,
        setKind: 'mixed',
        heroAbilityTrees: heroAbilityTrees(index, 'priest'),
      }),
    );
    expect(blevota.heroTree).toBe('archon');
    expect(celna.abilities.some((a) => a.name === 'Void Torrent')).toBe(true);
    const names = [
      ...result.abilities.map((a) => a.name),
      ...result.cooldowns.offensive.map((c) => c.name),
      ...result.cooldowns.utility.map((c) => c.name),
    ];
    expect(names).not.toContain('Void Torrent');
    expect(result.buildChoice.excludedAbilities).toContainEqual({
      name: 'Void Torrent',
      heroTree: 'voidweaver',
    });
  });
});

describe('compare: Voidweaver target vs Archon tops (mixed)', () => {
  let result: ComparisonResult;

  beforeAll(() => {
    const { target, tops } = withCooldowns(celna, [blevota]);
    result = compare(
      input({
        target,
        tops,
        setKind: 'mixed',
        setNote: 'no voidweaver parses',
        scan: {
          pagesScanned: 10,
          pageCap: 10,
          rowsScanned: 1000,
          sameTreeFound: 0,
          keptRanks: [1],
        },
        buildChoice: [
          {
            player: 'Blevota',
            amount: 307_511,
            heroTree: 'archon',
            heroTreeInferred: false,
          },
        ],
        heroAbilityTrees: heroAbilityTrees(index, 'priest'),
      }),
    );
  });

  it('never reports Halo as a missed cast or cooldown', () => {
    expect(blevota.abilities.some((a) => a.name === 'Halo')).toBe(true);
    expect(result.abilities.map((a) => a.name)).not.toContain('Halo');
    const cds = [...result.cooldowns.offensive, ...result.cooldowns.utility];
    expect(cds.map((c) => c.name)).not.toContain('Halo');
    expect(result.impacts.map((i) => i.label).join()).not.toMatch(/Halo/);
  });

  it('lists Halo under build choice instead', () => {
    expect(result.buildChoice.excludedAbilities).toContainEqual({
      name: 'Halo',
      heroTree: 'archon',
    });
    expect(result.buildChoice.trees).toEqual([
      {
        heroTree: 'archon',
        count: 1,
        medianAmount: 307_511,
        inferred: 0,
      },
    ]);
  });

  it('labels the set as mixed and carries the scan numbers', () => {
    expect(result.set).toMatchObject({
      kind: 'mixed',
      note: 'no voidweaver parses',
      rowsScanned: 1000,
      pagesScanned: 10,
      sameTreeFound: 0,
      size: 1,
    });
    expect(result.set.players[0]?.rank).toBe(1);
    expect(result.target.heroTree).toBe('voidweaver');
  });

  it('keeps kill time out of execution', () => {
    expect(result.killTime.targetMs).toBe(329_775);
    expect(result.killTime.medianMs).toBe(blevota.durationMs);
    expect(result.impacts.map((i) => i.category)).not.toContain('kill-time');
  });

  it('compares consumables by slot, not as cooldowns, buffs or casts', () => {
    const cds = [...result.cooldowns.offensive, ...result.cooldowns.utility];
    expect(cds.map((c) => c.name)).not.toContain('Potion of Recklessness');
    expect(result.abilities.map((a) => a.name)).not.toContain(
      'Potion of Recklessness',
    );
    expect(result.buffs.map((b) => b.name)).not.toContain(
      'Flask of the Magisters',
    );
    const slots = Object.fromEntries(
      result.consumables.map((c) => [c.slot, c.flagged]),
    );
    expect(slots).toMatchObject({ flask: false, food: false, potion: true });
  });

  it('treats Voidform as offensive and Desperate Prayer as utility', () => {
    expect(
      result.cooldowns.offensive.find((c) => c.name === 'Voidform')?.source,
    ).toBe('buff');
    expect(result.cooldowns.utility.map((c) => c.name)).toContain(
      'Desperate Prayer',
    );
  });

  it('caveats missed-ability impacts in a mixed set', () => {
    const missed = result.abilities.filter((a) => a.flag === 'missed');
    expect(missed.length).toBeGreaterThan(0);
    const caveated = result.impacts.filter((i) => i.caveat);
    expect(caveated.length).toBeGreaterThan(0);
  });

  it('leaves hero talents out of the talent diff', () => {
    const names = [
      ...result.talents.missing.map((t) => t.name),
      ...result.talents.extra.map((t) => t.name),
    ];
    expect(names).not.toContain('Halo');
    expect(names).not.toContain('Void Torrent');
  });
});

describe('compare: same-tree set', () => {
  // Stand-in Voidweaver tops: Celna's own parse under other names, a
  // bit shorter and with better active time. No Voidweaver parse exists
  // in the top 150 Heroic Nek'zali rankings to use as a real fixture.
  function top(name: string, scale: number): ParseProfile {
    return {
      ...celna,
      player: name,
      amount: celna.amount * scale,
      activeTimePct: 97,
      durationMs: 300_000,
    };
  }

  it('compares output against the median and keeps the tree', () => {
    const tops = [top('A', 1.2), top('B', 1.1), top('C', 1.3)];
    const { target, tops: withCds } = withCooldowns(celna, tops);
    const r = compare(
      input({
        target,
        tops: withCds,
        heroAbilityTrees: heroAbilityTrees(index, 'priest'),
      }),
    );
    expect(r.set.kind).toBe('same-tree');
    expect(r.output.amount.median).toBeCloseTo(celna.amount * 1.2, 6);
    expect(r.output.amount.deltaPct).toBeCloseTo((1 / 1.2 - 1) * 100, 6);
    expect(r.killTime.deltaMs).toBe(29_775);
    // Void Torrent is a Voidweaver hero talent; same tree, so it stays.
    expect(r.abilities.map((a) => a.name)).toContain('Void Torrent');
    const active = r.impacts.find((i) => i.category === 'active-time');
    expect(active?.estLoss).toBeCloseTo(
      ((97 - celna.activeTimePct) / 100) * celna.amount,
      6,
    );
  });
});

describe('classifyCooldown', () => {
  const buffTop = (firstUseMs: number) =>
    fakeProfile({
      abilities: [{ name: 'Burst', id: 7, castTimesMs: [firstUseMs, 120_000] }],
      buffUptimes: [{ id: 7, name: 'Burst', uptimePct: 15 }],
    });

  it('damage when the ability deals damage itself', () => {
    const tops = [
      fakeProfile({
        abilities: [{ name: 'Nuke', castTimesMs: [60_000], amount: 1000 }],
      }),
    ];
    expect(classifyCooldown('Nuke', 1, tops)).toBe('damage');
  });

  it('buff when it puts an aura on the caster and tops use it in the opener', () => {
    expect(classifyCooldown('Burst', 7, [buffTop(3_000), buffTop(8_000)])).toBe(
      'buff',
    );
  });

  it('utility when the self-buff is not an opener button', () => {
    expect(
      classifyCooldown('Burst', 7, [buffTop(60_000), buffTop(90_000)]),
    ).toBe('none');
  });

  it('utility when there is no aura and no damage', () => {
    const tops = [
      fakeProfile({ abilities: [{ name: 'Feather', castTimesMs: [2_000] }] }),
    ];
    expect(classifyCooldown('Feather', 1, tops)).toBe('none');
  });
});

describe('compare: role-aware cooldowns and non-damaging casts', () => {
  // A no-damage self-buff pressed on pull (Vampiric Blood) and a
  // damaging cooldown (Dancing Rune Weapon), both on a ~100s cycle.
  const dk = (vbFirstMs: number, drwTimes: number[]) =>
    fakeProfile({
      abilities: [
        {
          name: 'Vampiric Blood',
          id: 7,
          castTimesMs: [vbFirstMs, 100_000, 200_000],
        },
        {
          name: 'Dancing Rune Weapon',
          id: 8,
          castTimesMs: drwTimes,
          amount: drwTimes.length * 100_000,
        },
        { name: 'Dark Command', id: 9, castTimesMs: [50_000, 150_000] },
      ],
      buffUptimes: [{ id: 7, name: 'Vampiric Blood', uptimePct: 20 }],
    });
  const full = [1_000, 100_000, 200_000];
  const run = (role: 'tank' | 'dps') => {
    const { target, tops } = withCooldowns(dk(5_000, [1_000, 200_000]), [
      dk(2_000, full),
      dk(3_000, full),
      dk(1_000, full),
    ]);
    return compare(input({ target, tops, role }));
  };

  it('scores a pull self-buff as offensive for dps but lists it for tanks', () => {
    const dps = run('dps');
    expect(dps.role).toBe('dps');
    expect(dps.cooldowns.offensive.map((c) => c.name)).toContain(
      'Vampiric Blood',
    );
    const tank = run('tank');
    expect(tank.role).toBe('tank');
    expect(tank.cooldowns.offensive.map((c) => c.name)).toEqual([
      'Dancing Rune Weapon',
    ]);
    expect(tank.nonDamagingCasts).toContainEqual(
      expect.objectContaining({
        name: 'Vampiric Blood',
        targetCasts: 3,
        medianCasts: 3,
        selfBuff: true,
      }),
    );
    expect(tank.nonDamagingCasts).toContainEqual(
      expect.objectContaining({ name: 'Dark Command', selfBuff: false }),
    );
    expect(tank.impacts.some((i) => i.label.startsWith('Vampiric Blood'))).toBe(
      false,
    );
  });

  it('marks a self-buff pressed at least once a minute as maintained', () => {
    // Real Vengeance Metamorphosis: Infynite 10 casts in 5:30 at 41.4%
    // uptime; Avade/Teicknician/Toyhazard 9–11 casts in 3:25–4:28.
    const meta = (seconds: number[], durationS: number, uptimePct: number) =>
      fakeProfile({
        durationMs: durationS * 1000,
        abilities: [
          {
            name: 'Metamorphosis',
            id: 187827,
            castTimesMs: seconds.map((s) => s * 1000),
          },
          // A 2-minute defensive pressed twice.
          { name: 'Big Wall', id: 9, castTimesMs: [30_000, 160_000] },
        ],
        buffUptimes: [
          { id: 187827, name: 'Metamorphosis', uptimePct },
          { id: 9, name: 'Big Wall', uptimePct: 8 },
        ],
      });
    const r = compare(
      input({
        role: 'tank',
        target: meta([3, 34, 43, 90, 136, 171, 182, 233, 262, 267], 330, 41.4),
        tops: [
          meta([6, 23, 47, 87, 94, 134, 147, 176, 192], 205, 55),
          meta([6, 19, 57, 97, 107, 141, 173, 181, 207, 254, 264], 268, 53.3),
          meta([2, 20, 61, 80, 104, 119, 139, 200, 207, 237], 258, 51),
        ],
      }),
    );
    expect(r.nonDamagingCasts.find((c) => c.name === 'Metamorphosis')).toEqual(
      expect.objectContaining({
        selfBuff: true,
        maintained: true,
        targetUptimePct: 41.4,
        medianUptimePct: 53.3,
      }),
    );
    expect(r.nonDamagingCasts.find((c) => c.name === 'Big Wall')).toEqual(
      expect.objectContaining({
        selfBuff: true,
        maintained: false,
        targetUptimePct: 8,
      }),
    );
  });

  // Vaihalla's Mountain Thane set (VwnQy1WM7pAbKzg4#1): Avatar is cut
  // short by Anger Management (shortest gaps under 45s, so no cooldown
  // row), first pressed at 1–5s with 58–71% uptime on the tops; Sprint
  // (Razukó's Assassination set) starts at ~60s with 6–14%; Divine
  // Protection (the Ret set) at a ~20s median with 7–14%.
  const burst = (
    uptime: { avatar: number; sprint: number; shield: number },
    shieldFirstMs = 15_000,
  ) =>
    fakeProfile({
      durationMs: 240_000,
      abilities: [
        {
          name: 'Avatar',
          id: 107_574,
          castTimesMs: [
            2_000, 30_000, 55_000, 95_000, 120_000, 160_000, 185_000, 220_000,
          ],
        },
        { name: 'Sprint', id: 2983, castTimesMs: [62_000, 150_000] },
        {
          name: 'Divine Protection',
          id: 498,
          castTimesMs: [shieldFirstMs, 120_000],
        },
      ],
      buffUptimes: [
        { id: 107_574, name: 'Avatar', uptimePct: uptime.avatar },
        { id: 2983, name: 'Sprint', uptimePct: uptime.sprint },
        { id: 498, name: 'Divine Protection', uptimePct: uptime.shield },
      ],
    });
  const burstRun = (role: 'dps' | 'tank') => {
    const { target, tops } = withCooldowns(
      burst({ avatar: 44.3, sprint: 2.4, shield: 0 }),
      [
        burst({ avatar: 65, sprint: 10, shield: 11 }, 2_000),
        burst({ avatar: 67, sprint: 6, shield: 14 }, 27_000),
        burst({ avatar: 58, sprint: 12, shield: 9 }, 33_000),
      ],
    );
    return compare(input({ target, tops, role }));
  };

  it('marks an opener self-buff with no fixed cooldown as offensive for dps', () => {
    const r = burstRun('dps');
    const kind = (name: string) =>
      r.nonDamagingCasts.find((c) => c.name === name);
    expect(r.cooldowns.offensive.map((c) => c.name)).not.toContain('Avatar');
    expect(kind('Avatar')).toMatchObject({ offensive: true, selfBuff: true });
    expect(kind('Sprint')).toMatchObject({ offensive: false, selfBuff: true });
    expect(kind('Divine Protection')).toMatchObject({ offensive: false });
    expect(burstRun('tank').nonDamagingCasts[0]?.offensive).toBe(false);
  });

  it('scores an offensive self-buff in Buffs and leaves defensives out', () => {
    const r = burstRun('dps');
    expect(r.buffs.map((b) => [b.name, b.flagged])).toEqual([['Avatar', true]]);
  });

  it("shows an offensive cooldown's buff without flagging it", () => {
    const { target, tops } = withCooldowns(
      dk(5_000, [1_000, 200_000]),
      [dk(2_000, full), dk(3_000, full), dk(1_000, full)].map((p) => ({
        ...p,
        buffUptimes: [{ id: 7, name: 'Vampiric Blood', uptimePct: 40 }],
      })),
    );
    const r = compare(input({ target, tops, role: 'dps' }));
    expect(r.cooldowns.offensive.map((c) => c.name)).toContain(
      'Vampiric Blood',
    );
    expect(r.buffs).toEqual([
      expect.objectContaining({
        name: 'Vampiric Blood',
        delta: -20,
        flagged: false,
        cooldown: true,
      }),
    ]);
  });

  it('keeps an icon-only potion out of cooldowns, casts and buffs', () => {
    const icon = 'inv_12_profession_alchemy_lightpotion_yellow.jpg';
    const potted = (firstMs: number) =>
      fakeProfile({
        abilities: [
          { name: "Light's Potential", id: 5, castTimesMs: [firstMs], icon },
        ],
        buffUptimes: [
          { id: 5, name: "Light's Potential", uptimePct: 12, icon },
        ],
      });
    const { target, tops } = withCooldowns(fakeProfile(), [
      potted(1_000),
      potted(2_000),
      potted(500),
    ]);
    // detectCooldowns alone sees a once-per-fight button.
    expect(tops[0]!.cooldowns.map((c) => c.name)).toEqual([
      "Light's Potential",
    ]);
    for (const role of ['dps', 'tank'] as const) {
      const r = compare(input({ target, tops, role }));
      const names = [
        ...r.cooldowns.offensive,
        ...r.cooldowns.utility,
        ...r.abilities,
        ...r.nonDamagingCasts,
        ...r.buffs,
      ].map((x) => x.name);
      expect(names).not.toContain("Light's Potential");
      expect(r.consumables).toEqual([
        expect.objectContaining({ slot: 'potion', target: 0, flagged: true }),
      ]);
    }
  });

  it('scores a damaging cooldown once, by uses, not also by its CPM', () => {
    const r = run('tank');
    const drw = r.abilities.find((a) => a.name === 'Dancing Rune Weapon');
    expect(drw).toMatchObject({ estLoss: null, cooldown: true });
    const labels = r.impacts.map((i) => `${i.category}:${i.label}`);
    const drwImpacts = labels.filter((l) => l.includes('Dancing Rune Weapon'));
    expect(drwImpacts).toHaveLength(1);
    expect(drwImpacts[0]).toMatch(
      /^cooldown:Dancing Rune Weapon: you 2 of \d possible uses$/,
    );
  });
});

describe('compare: abilities from talents the target lacks', () => {
  // Vaihalla (Mountain Thane Fury, VwnQy1WM7pAbKzg4#1) didn't take Odyn's
  // Fury (60% of the tops did; 6/10 cast it) and read "never cast,
  // ~6.4k lost". Shiv-like baseline buttons the target has stay flagged.
  const fury = (odyn: boolean, talents?: string[]) =>
    fakeProfile({
      abilities: [
        { name: 'Rampage', castTimesMs: [0, 10_000], amount: 500_000 },
        ...(odyn
          ? [{ name: "Odyn's Fury", castTimesMs: [5_000], amount: 100_000 }]
          : []),
      ],
      ...(talents
        ? { talents: talents.map((name, i) => ({ id: i, name, rank: 1 })) }
        : {}),
    });
  const classTalents = ["Odyn's Fury", 'Rampage', 'Bloodcraze'];
  const run = (targetTalents?: string[]) =>
    compare(
      input({
        target: fury(false, targetTalents),
        tops: [
          fury(true, ["Odyn's Fury", 'Rampage']),
          fury(true, ["Odyn's Fury", 'Rampage']),
          fury(false, ['Rampage']),
        ],
        classTalents,
      }),
    );

  it('moves them from execution to the Talents section', () => {
    const r = run(['Rampage', 'Bloodcraze']);
    expect(r.talents.untalentedAbilities).toEqual([
      { name: "Odyn's Fury", usedByTops: 2 },
    ]);
    expect(r.abilities.map((a) => a.name)).not.toContain("Odyn's Fury");
    expect(r.impacts.some((i) => i.label.startsWith("Odyn's Fury"))).toBe(
      false,
    );
  });

  it('keeps them as missed casts when the target has the talent or no talent data', () => {
    for (const talents of [["Odyn's Fury", 'Rampage'], undefined]) {
      const r = run(talents);
      expect(r.talents.untalentedAbilities).toEqual([]);
      expect(r.abilities.find((a) => a.name === "Odyn's Fury")?.flag).toBe(
        'missed',
      );
    }
  });
});

describe('compare: procs and item effects', () => {
  // Shapes from Infynite's set (VwnQy1WM7pAbKzg4#1): Arcanoweave Insight
  // (embellishment), Fel Flame Fortification (talent proc), Immolation
  // Aura (cast), Void Eruption (embellishment damage).
  const parse = (arcano: number, eruption: number) =>
    fakeProfile({
      abilities: [
        // Real share of Void Eruption: ~1–2% of the parse.
        { name: 'Immolation Aura', castTimesMs: [0], amount: 100_000 },
        {
          name: 'Void Eruption',
          amount: eruption,
          icon: 'inv_elemental_primal_shadow.jpg',
        },
      ],
      buffUptimes: [
        { id: 1, name: 'Immolation Aura', uptimePct: 65 },
        { id: 2, name: 'Fel Flame Fortification', uptimePct: 65 },
        {
          id: 3,
          name: 'Arcanoweave Insight',
          uptimePct: arcano,
          icon: 'inv_elemental_primal_mana.jpg',
        },
      ],
    });
  const tops = [parse(69, 3000), parse(70, 2500), parse(68, 2800)];
  const target = parse(46, 0);
  target.buffUptimes = target.buffUptimes.map((b) =>
    b.name === 'Immolation Aura' ? { ...b, uptimePct: 50 } : b,
  );
  const r = compare(
    input({ target, tops, classTalents: ['Fel Flame Fortification'] }),
  );

  it('scores only maintained buffs', () => {
    expect(r.buffs.map((b) => [b.name, b.flagged])).toEqual([
      ['Immolation Aura', true],
    ]);
  });

  it('lists talent and item procs without scoring them', () => {
    expect(r.procBuffs).toEqual([
      {
        name: 'Arcanoweave Insight',
        id: 3,
        source: 'item',
        targetUptimePct: 46,
        medianUptimePct: 69,
        usedByTops: 3,
      },
      {
        name: 'Fel Flame Fortification',
        id: 2,
        source: 'talent',
        targetUptimePct: 65,
        medianUptimePct: 65,
        usedByTops: 3,
      },
    ]);
  });

  it('moves embellishment damage out of execution into gear', () => {
    expect(r.abilities.map((a) => a.name)).not.toContain('Void Eruption');
    expect(r.gear.itemEffects).toEqual([
      {
        name: 'Void Eruption',
        targetAmount: 0,
        medianAmount: 2800 / 300,
        usedByTops: 3,
      },
    ]);
  });
});

describe('missingTrinketAbilities', () => {
  const top = () =>
    fakeProfile({
      abilities: [
        {
          name: 'Voracious Heart',
          castTimesMs: [0],
          amount: 100,
          icon: 'trinket_heart.jpg',
        },
        { name: 'Heart Strike', castTimesMs: [0], amount: 100, icon: 'hs.jpg' },
      ],
      trinketIcons: ['trinket_heart.jpg', 'trinket_tablet.jpg'],
    });

  it('moves an ability from a trinket the target does not wear to gear', () => {
    const target = fakeProfile({
      abilities: [{ name: 'Heart Strike', castTimesMs: [0], amount: 100 }],
      trinketIcons: ['trinket_golem.jpg'],
    });
    const tops = [top(), top()];
    expect(missingTrinketAbilities(target, tops)).toEqual([
      { name: 'Voracious Heart', usedByTops: 2 },
    ]);
    const r = compare(input({ target, tops }));
    expect(r.gear.missingTrinketAbilities.map((t) => t.name)).toEqual([
      'Voracious Heart',
    ]);
    expect(r.abilities.map((a) => a.name)).not.toContain('Voracious Heart');
  });

  it('keeps it as execution when the target wears the trinket', () => {
    const target = fakeProfile({ trinketIcons: ['trinket_heart.jpg'] });
    expect(missingTrinketAbilities(target, [top(), top()])).toEqual([]);
  });

  it('does nothing without the target gear', () => {
    expect(missingTrinketAbilities(fakeProfile(), [top()])).toEqual([]);
  });
});

describe('compare: cooldowns, deaths, talents, build choice', () => {
  const nukeTimes = [0, 60_000, 120_000, 180_000, 240_000];

  it('scores missed damage cooldown uses by per-use damage', () => {
    const tops = [0, 1, 2].map(() =>
      fakeProfile({
        abilities: [{ name: 'Nuke', castTimesMs: nukeTimes, amount: 500_000 }],
      }),
    );
    const target = fakeProfile({
      abilities: [{ name: 'Nuke', castTimesMs: [0, 120_000], amount: 200_000 }],
    });
    const { target: t, tops: ts } = withCooldowns(target, tops);
    const r = compare(input({ target: t, tops: ts }));
    const nuke = r.cooldowns.offensive[0]!;
    expect(nuke).toMatchObject({
      name: 'Nuke',
      source: 'damage',
      cooldownMs: 60_000,
      targetUses: 2,
      possibleUses: 6,
      missedUses: 4,
      targetDriftMs: 60_000,
      medianDriftMs: 0,
    });
    // 4 missed × 100k per use over 300s
    expect(nuke.estLoss).toBeCloseTo((4 * 100_000) / 300, 6);
  });

  it('counts possible uses of a charge cooldown with its charges', () => {
    // Staggered 2-charge pattern (Fiery Brand shape), 48s recharge.
    const brand = [2_000, 23_000, 50_000, 98_000, 146_000, 194_000, 242_000];
    const tops = [0, 1, 2].map(() =>
      fakeProfile({
        durationMs: 260_000,
        abilities: [
          { name: 'Brand', castTimesMs: brand, amount: brand.length * 1000 },
        ],
      }),
    );
    const target = fakeProfile({
      durationMs: 330_000,
      abilities: [
        { name: 'Brand', castTimesMs: [0, 15_000, 88_000], amount: 3000 },
      ],
    });
    const { target: t, tops: ts } = withCooldowns(target, tops);
    const row = compare(input({ target: t, tops: ts })).cooldowns.offensive[0];
    expect(row).toMatchObject({
      name: 'Brand',
      charges: 2,
      cooldownMs: 48_000,
      // 2 charges at the pull + floor(330 / 48) recharges
      possibleUses: 8,
      missedUses: 5,
      targetDriftMs: null,
    });
  });

  it('reports time lost to a death', () => {
    const target = fakeProfile({
      abilities: [{ name: 'Nuke', amount: 300_000 }],
      deaths: [{ atMs: 200_000, killingAbility: 'Caustic Waves' }],
    });
    const r = compare(input({ target }));
    expect(r.deaths).toEqual([
      { atMs: 200_000, killingAbility: 'Caustic Waves', timeLostMs: 100_000 },
    ]);
    const death = r.impacts.find((i) => i.category === 'death');
    // 1000 dps over 200s alive → 500 dps lost to 100s dead
    expect(death?.estLoss).toBeCloseTo(500, 6);
  });

  it('lists non-hero talents the tops agree on, by name', () => {
    const talents = (names: string[]) =>
      names.map((name, i) => ({ id: i + 1, name, rank: 1 }));
    const tops = [
      fakeProfile({ talents: talents(['A', 'B', 'C']) }),
      fakeProfile({ talents: talents(['A', 'B']) }),
      fakeProfile({ talents: talents(['A', 'C']) }),
    ];
    const target = fakeProfile({
      // Same name under a different id must not show as missing + extra.
      talents: [
        { id: 99, name: 'A', rank: 1 },
        { id: 50, name: 'Z', rank: 1 },
        { id: 51, name: 'Halo', rank: 1, heroTree: 'archon' },
      ],
    });
    const r = compare(input({ target, tops }));
    expect(r.talents.missing).toEqual([
      { name: 'B', topsPct: (2 / 3) * 100 },
      { name: 'C', topsPct: (2 / 3) * 100 },
    ]);
    expect(r.talents.extra).toEqual([{ name: 'Z', topsPct: 0 }]);
  });

  it('splits the overall top N by hero tree', () => {
    const r = compare(
      input({
        target: fakeProfile({ heroTree: 'voidweaver' }),
        buildChoice: [
          {
            player: 'a',
            amount: 300,
            heroTree: 'archon',
            heroTreeInferred: true,
          },
          {
            player: 'b',
            amount: 280,
            heroTree: 'archon',
            heroTreeInferred: true,
          },
          {
            player: 'c',
            amount: 250,
            heroTree: 'voidweaver',
            heroTreeInferred: false,
          },
          { player: 'd', amount: 260, heroTree: null, heroTreeInferred: false },
        ],
      }),
    );
    const b = r.buildChoice;
    expect(b.trees.map((t) => [t.heroTree, t.count, t.medianAmount])).toEqual([
      ['archon', 2, 290],
      ['voidweaver', 1, 250],
    ]);
    expect(b.unknownTree).toBe(1);
    expect(b.trees[0]?.inferred).toBe(2);
    expect(b.targetTreeVsBestPct).toBeCloseTo(((250 - 290) / 290) * 100, 6);
  });
});

describe('compare with item data', () => {
  // Retribution set and Gebbo's Bottomless Bag, as in Morgannion's set.
  const items: ItemCatalog = {
    items: new Map([
      [
        271465,
        {
          id: 271465,
          name: 'Warhelm of the Consecrated Flame',
          slot: 'Head',
          baseItemLevel: 219,
          quality: 'Epic',
          setId: 2062,
          effects: [],
        },
      ],
      [
        270164,
        {
          id: 270164,
          name: "Gebbo's Bottomless Bag",
          slot: 'Trinket',
          baseItemLevel: 219,
          quality: 'Epic',
          setId: null,
          effects: [
            {
              spellId: 1292291,
              spellName: "Gebbo's Bottomless Bag",
              text: 'Equip: You have a chance to pull an artifact of questionable value out of the bag.',
            },
          ],
        },
      ],
    ]),
    sets: new Map([
      [
        2062,
        {
          id: 2062,
          name: 'Radiance of the Consecrated Flame',
          itemIds: [271465, 271463, 271464, 271466, 271468],
          bonuses: [
            {
              pieces: 2,
              text: 'Set: consuming it grants Divine Power, increasing Holy damage done by 10%.',
            },
            {
              pieces: 4,
              text: 'Set: Consuming Divine Purpose grants Divine Arbiter.',
            },
          ],
        },
      ],
    ]),
  };
  const tier = (n: number) =>
    [271465, 271463, 271464, 271466, 271468]
      .slice(0, n)
      .map((id, slot) => ({ slot, id, setId: 2062 }));
  const ret = (pieces: number, bag: boolean) =>
    fakeProfile({
      abilities: [
        { name: 'Final Verdict', castTimesMs: [0, 10_000], amount: 500 },
        { name: 'Divine Arbiter', id: 1306162, amount: 200 },
      ],
      buffUptimes: [
        { id: 1305230, name: 'Divine Power', uptimePct: 90 },
        ...(bag
          ? [{ id: 1292300, name: 'Brittle Torga Totem', uptimePct: 20 }]
          : []),
      ],
      gear: [...tier(pieces), ...(bag ? [{ slot: 12, id: 270164 }] : [])],
    });

  it('labels set-bonus procs, item procs and counts set pieces', () => {
    const r = compare(
      input({
        target: ret(4, false),
        tops: [ret(5, true), ret(5, true), ret(5, false)],
        items,
      }),
    );
    expect(r.gear.itemDataAvailable).toBe(true);
    const arbiter = r.abilities.find((a) => a.name === 'Divine Arbiter');
    expect(arbiter?.setBonus).toBe(
      'set: Radiance of the Consecrated Flame 4pc (the set bonus grants it), you have it',
    );
    const torga = r.procBuffs.find((b) => b.name === 'Brittle Torga Totem');
    expect(torga).toMatchObject({
      source: 'item',
      id: 1292300,
      item: "item: Gebbo's Bottomless Bag (spell id next to the item's)",
    });
    expect(r.procBuffs.find((b) => b.name === 'Divine Power')?.item).toBe(
      'set: Radiance of the Consecrated Flame 2pc (the set bonus grants it)',
    );
    expect(r.gear.sets).toEqual([
      {
        id: 2062,
        name: 'Radiance of the Consecrated Flame',
        targetPieces: 4,
        topPieces: [5, 5, 5],
        bonuses: [
          {
            pieces: 2,
            text: items.sets.get(2062)!.bonuses[0]!.text,
            target: true,
            tops: 3,
          },
          {
            pieces: 4,
            text: items.sets.get(2062)!.bonuses[1]!.text,
            target: true,
            tops: 3,
          },
        ],
        textMayBeOtherSpec: false,
      },
    ]);
  });

  it('moves a set-bonus damage row to gear when the target lacks the bonus', () => {
    const r = compare(
      input({ target: ret(2, false), tops: [ret(5, false)], items }),
    );
    expect(r.abilities.some((a) => a.name === 'Divine Arbiter')).toBe(false);
    expect(
      r.gear.itemEffects.find((e) => e.name === 'Divine Arbiter')?.item,
    ).toBe(
      'set: Radiance of the Consecrated Flame 4pc (the set bonus grants it)',
    );
    expect(r.gear.sets[0]?.bonuses.map((b) => b.target)).toEqual([true, false]);
  });

  it('flags set text that names nothing in the logs as maybe another spec', () => {
    const sub: ItemCatalog = {
      items: new Map(),
      sets: new Map([
        [
          2064,
          {
            id: 2064,
            name: "Chosen Bloodslayer's Hexweave",
            itemIds: [],
            bonuses: [
              { pieces: 2, text: 'Set: Backstab has 100% increased damage.' },
            ],
          },
        ],
      ]),
    };
    const rogue = () =>
      fakeProfile({
        abilities: [{ name: 'Dispatch', castTimesMs: [0], amount: 100 }],
        gear: [1, 2, 3, 4].map((id, slot) => ({ slot, id, setId: 2064 })),
      });
    const r = compare(input({ target: rogue(), tops: [rogue()], items: sub }));
    expect(r.gear.sets[0]?.textMayBeOtherSpec).toBe(true);
  });

  it('without item data, sets are empty and nothing is relabelled', () => {
    const r = compare(input({ target: ret(4, false), tops: [ret(5, true)] }));
    expect(r.gear.itemDataAvailable).toBe(false);
    expect(r.gear.sets).toEqual([]);
    expect(r.abilities.find((a) => a.name === 'Divine Arbiter')?.setBonus).toBe(
      undefined,
    );
  });
});
