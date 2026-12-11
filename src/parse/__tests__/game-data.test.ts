import { describe, expect, it } from 'vitest';
import { compare, type CompareInput } from '../compare.js';
import {
  BUILD_HEAVY_SHARE_PCT,
  buildFraming,
  buildFramingLine,
  renderGameData,
  selectGameData,
  truncate,
  unexplainedAuras,
  type SpellInfo,
} from '../game-data.js';
import type { ItemCatalog, ItemInfo } from '../items.js';
import type { ParseProfile, ProfileTalent } from '../profile.js';
import { buildTooltipIndex, type AbilityTooltip } from '../tooltips.js';
import { fakeProfile } from './helpers.js';

function tip(name: string, text: string, cooldown?: string): AbilityTooltip {
  return {
    spellId: name.length,
    name,
    className: 'monk',
    text,
    cooldown: cooldown ?? null,
    heroTree: null,
  };
}

const tooltips = buildTooltipIndex([
  tip(
    'Vital Clarity',
    "Vivify and Sheilun's Gift critical strike chances are increased by 15% on yourself.",
  ),
  tip('Mistline', 'Renewing Mist heals for 10% more.'),
  tip('Jade Empowerment', 'Your next Crackling Jade Lightning is empowered.'),
  tip('Crane Style', 'Rising Sun Kick and Blackout Kick heal nearby allies.'),
  tip(
    'Swift Slasher',
    'Slice and Dice grants additional attack speed equal to 100% of your Haste.',
  ),
  tip('Thousand Cuts', 'Slice and Dice grants 10% additional attack speed.'),
  tip(
    'Vivify',
    'Causes a surge of invigorating mists, healing the target.',
    '8 sec cooldown',
  ),
]);

const talents = (...names: string[]): ProfileTalent[] =>
  names.map((name, i) => ({ id: i + 1, name, rank: 1 }));

const item = (id: number, name: string, text: string): ItemInfo => ({
  id,
  name,
  slot: 'Trinket',
  baseItemLevel: 219,
  quality: 'Epic',
  setId: null,
  effects: [{ spellId: id * 10, spellName: name, text }],
});

const items: ItemCatalog = {
  items: new Map([
    [
      1,
      item(
        1,
        "Gebbo's Bottomless Bag",
        'Equip: You have a chance to pull an artifact out of the bag.',
      ),
    ],
    [
      2,
      item(
        2,
        "Voracious Heart of Ula'tek",
        'Use: Bite the heart, gaining 149 Strength or Agility for 20 sec.',
      ),
    ],
  ]),
  sets: new Map(),
};

function profile(
  you: boolean,
  extra: Partial<ParseProfile> = {},
): ParseProfile {
  return fakeProfile({
    abilities: you
      ? [{ name: 'Rising Sun Kick', castTimesMs: [0, 20_000], amount: 400 }]
      : [
          { name: 'Rising Sun Kick', castTimesMs: [0, 20_000], amount: 400 },
          { name: 'Vivify', castTimesMs: [0, 5_000, 10_000], amount: 600 },
        ],
    talents: you
      ? talents('Crane Style', 'Jade Empowerment', 'Base One', 'Base Two')
      : talents(
          'Vital Clarity',
          'Mistline',
          'Swift Slasher',
          'Base One',
          'Base Two',
        ),
    buffUptimes: you
      ? []
      : [
          { id: 1296934, name: 'Fury of the Dead', uptimePct: 100 },
          { id: 315496, name: 'Slice and Dice', uptimePct: 97 },
        ],
    gear: [{ slot: 12, id: you ? 1 : 2 }],
    ...extra,
  });
}

function result(
  target = profile(true),
  tops = [profile(false), profile(false)],
) {
  const input: CompareInput = {
    target,
    tops,
    setKind: 'same-tree',
    scan: {
      pagesScanned: 1,
      pageCap: 10,
      rowsScanned: 2,
      sameTreeFound: 2,
      keptRanks: [1, 2],
    },
    buildChoice: [],
    heroAbilityTrees: {},
    items,
  };
  return { r: compare(input), target, tops };
}

const spells = new Map<number, SpellInfo | null>([
  [
    1296934,
    {
      id: 1296934,
      name: 'Fury of the Dead',
      description:
        "The spirits within the Venomous Abyss aid you in your struggle against Ula'tek and her allies, increasing your damage and healing done.",
    },
  ],
  [315496, null],
]);

describe('unexplainedAuras', () => {
  it('lists far-off procs with no item or talent source, biggest gap first', () => {
    const { r } = result();
    expect(unexplainedAuras(r)).toEqual([
      {
        name: 'Fury of the Dead',
        id: 1296934,
        kind: 'buff',
        targetPct: 0,
        medianPct: 100,
      },
      {
        name: 'Slice and Dice',
        id: 315496,
        kind: 'buff',
        targetPct: 0,
        medianPct: 97,
      },
    ]);
  });
});

describe('buildFraming', () => {
  it('counts differing non-hero talents and links rows named in their tooltips', () => {
    const { r } = result();
    const b = buildFraming(r, 'monk', tooltips)!;
    // Missing: Vital Clarity, Mistline, Swift Slasher; extra: Crane Style, Jade Empowerment.
    expect(b.differing).toBe(5);
    expect(b.total).toBe(4);
    expect(b.heavy).toBe(true);
    expect(b.linked).toContainEqual({
      name: 'Vivify',
      talents: ['Vital Clarity'],
    });
    expect(buildFramingLine(b)).toMatch(/^Build differs heavily: 5 of the 4/);
    expect(buildFramingLine(b)).toContain('Vivify (Vital Clarity)');
  });

  it('is not heavy below the threshold', () => {
    const same = () =>
      profile(false, {
        talents: talents(...Array.from({ length: 20 }, (_, i) => `T${i}`)),
      });
    const target = profile(false, {
      talents: talents(...Array.from({ length: 19 }, (_, i) => `T${i}`), 'Odd'),
    });
    const { r } = result(target, [same(), same()]);
    const b = buildFraming(r, 'monk', tooltips)!;
    expect(b.sharePct).toBeLessThan(BUILD_HEAVY_SHARE_PCT);
    expect(b.heavy).toBe(false);
    expect(buildFramingLine(b)).toMatch(/^Build: 2 of the 20/);
  });

  it('is null without talent data', () => {
    const target = profile(true);
    delete target.talents;
    const { r } = result(target);
    expect(buildFraming(r, 'monk', tooltips)).toBeNull();
  });
});

describe('selectGameData', () => {
  const { r, target, tops } = result();
  const section = selectGameData({
    result: r,
    classSlug: 'monk',
    target,
    tops,
    tooltips,
    items,
    spells,
  });
  const by = (group: string) =>
    section.entries.filter((e) => e.group === group).map((e) => e.name);

  it('quotes tooltips for differing talents', () => {
    expect(by('talent')).toEqual(
      expect.arrayContaining(['Vital Clarity', 'Mistline', 'Crane Style']),
    );
    const vc = section.entries.find((e) => e.name === 'Vital Clarity')!;
    expect(vc.why).toBe("you don't run it; 100% of tops do");
    expect(vc.text).toContain('Vivify');
  });

  it('gives Blizzard spell text for unexplained auras, else says there is none', () => {
    const fury = section.entries.find((e) => e.name === 'Fury of the Dead')!;
    expect(fury).toMatchObject({ group: 'aura', source: 'spell' });
    expect(fury.text).toContain('Venomous Abyss');
    const snd = section.entries.find((e) => e.name === 'Slice and Dice')!;
    expect(snd.source).toBe('none');
  });

  it('adds talents whose tooltip names an unexplained aura, if anyone runs them', () => {
    const swift = section.entries.find(
      (e) => e.name === 'Swift Slasher' && e.why.startsWith('names'),
    );
    // Already listed as a differing talent, so not repeated.
    expect(swift).toBeUndefined();
    expect(by('talent')).toContain('Swift Slasher');
    // Nobody runs Thousand Cuts.
    expect(by('talent')).not.toContain('Thousand Cuts');
  });

  it('lists item text for gear the tops wear and the target does not, and vice versa', () => {
    const entries = section.entries.filter((e) => e.group === 'item');
    expect(entries.map((e) => [e.name, e.why])).toEqual([
      ["Voracious Heart of Ula'tek", "2/2 tops wear it, you don't"],
      ["Gebbo's Bottomless Bag", 'you wear it, no top does'],
    ]);
  });

  it('renders grouped markdown', () => {
    const md = renderGameData(section);
    expect(md).toMatch(/^## Game data/);
    expect(md).toContain('### Unexplained buffs and debuffs');
    expect(md).toContain('- **Fury of the Dead** (buff, you 0% vs median 100%');
  });
});

describe('truncate', () => {
  it('flattens newlines and cuts long text with an ellipsis', () => {
    expect(truncate('a\n b')).toBe('a b');
    expect(truncate('x'.repeat(20), 10)).toBe(`${'x'.repeat(9)}…`);
  });
});
