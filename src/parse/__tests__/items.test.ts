import { describe, expect, it } from 'vitest';
import type {
  ItemResponse,
  ItemSetResponse,
} from '../../apis/blizzard/index.js';
import {
  buildItemMatcher,
  effectQuery,
  grants,
  itemMatchLabel,
  mentions,
  setPieceCounts,
  slimItem,
  slimItemSet,
  type ItemCatalog,
  type ItemInfo,
  type ItemSetInfo,
} from '../items.js';
import type { GearPiece, ParseProfile } from '../profile.js';
import { fakeProfile } from './helpers.js';

// Texts and ids from the cached Blizzard responses (patch 12.1.7).
const RET_SET: ItemSetInfo = {
  id: 2062,
  name: 'Radiance of the Consecrated Flame',
  itemIds: [271468, 271466, 271465, 271464, 271463],
  bonuses: [
    {
      pieces: 2,
      text: 'Set: Divine Purpose has an additional 10% chance to activate, and consuming it grants Divine Power, increasing Holy damage done by 10% for 12 sec.',
    },
    {
      pieces: 4,
      text: 'Set: Consuming Divine Purpose grants Divine Arbiter, empowering your other Holy Power spenders to unleash an arbiter of light at their primary target.',
    },
  ],
};

const FROST_SET: ItemSetInfo = {
  id: 2067,
  name: "Primal Leywarden's Attire",
  itemIds: [1, 2, 3, 4, 5],
  bonuses: [
    {
      pieces: 4,
      text: 'Set: Casting Glacial Spike has a chance to rapidly generate 5 Icicles over 1 sec. Shatter damage increased by 5%.',
    },
  ],
};

function item(
  id: number,
  name: string,
  effects: Array<[number, string, string]> = [],
  setId: number | null = null,
): ItemInfo {
  return {
    id,
    name,
    slot: 'Trinket',
    baseItemLevel: 219,
    quality: 'Epic',
    setId,
    effects: effects.map(([spellId, spellName, text]) => ({
      spellId,
      spellName,
      text,
    })),
  };
}

const GEBBO = item(270164, "Gebbo's Bottomless Bag", [
  [
    1292291,
    "Gebbo's Bottomless Bag",
    'Equip: You have a chance to pull an artifact of questionable value out of the bag when casting spells and abilities, enhancing your secondary stats in various ways.',
  ],
]);
const RELIQUARY = item(268265, 'Aqirbane Reliquary', [
  [
    1317582,
    'Venomcursed Ascendance',
    'Equip: Your spells and abilities have a chance to increase a random secondary stat.',
  ],
]);
const SWARMCALLER = item(270001, 'Band of the Swarmcaller', [
  [
    1300001,
    'Band of the Swarmcaller',
    "Equip: Your attacks have a chance to amplify the band's whispers, calling forth an Acidbrood Scourge. The scourge flies into your target and detonates.",
  ],
]);
const HELM = item(271465, 'Warhelm of the Consecrated Flame', [], 2062);

function catalog(items: ItemInfo[], sets: ItemSetInfo[] = []): ItemCatalog {
  return {
    items: new Map(items.map((i) => [i.id, i])),
    sets: new Map(sets.map((s) => [s.id, s])),
  };
}

function wearing(...pieces: Array<Partial<GearPiece> & { id: number }>) {
  return pieces.map((p, slot) => ({ slot, ...p }));
}

describe('slimItem / slimItemSet', () => {
  it('keeps name, slot, level, set and Use/Equip text', () => {
    const r: ItemResponse = {
      id: 270173,
      name: "Zul'jin's Guillotine Technique",
      level: 219,
      quality: { type: 'EPIC', name: 'Epic' },
      inventory_type: { type: 'TRINKET', name: 'Trinket' },
      preview_item: {
        spells: [
          {
            spell: { id: 1291728, name: 'Guillotine' },
            description:
              'Equip: You have a chance to hurl an axe.\r\n\r\nDamage increased.',
          },
          { spell: { id: 1, name: 'No text' } },
        ],
        set: { item_set: { id: 2070, name: "Bite of Zul'jan" } },
      },
    };
    expect(slimItem(r)).toEqual({
      id: 270173,
      name: "Zul'jin's Guillotine Technique",
      slot: 'Trinket',
      baseItemLevel: 219,
      quality: 'Epic',
      setId: 2070,
      effects: [
        {
          spellId: 1291728,
          spellName: 'Guillotine',
          text: 'Equip: You have a chance to hurl an axe.\nDamage increased.',
        },
      ],
    });
  });

  it('sorts bonuses by pieces and strips the "(2) " prefix', () => {
    const r: ItemSetResponse = {
      id: 2070,
      name: "Bite of Zul'jan",
      items: [{ id: 270173, name: 'a' }],
      effects: [
        { display_string: '(4) Set: four', required_count: 4 },
        { display_string: '(2) Set: two', required_count: 2 },
      ],
    };
    expect(slimItemSet(r).bonuses).toEqual([
      { pieces: 2, text: 'Set: two' },
      { pieces: 4, text: 'Set: four' },
    ]);
  });
});

describe('setPieceCounts', () => {
  it("counts distinct pieces per set, Blizzard's set id first", () => {
    const cat = catalog([HELM], [RET_SET]);
    const gear = wearing(
      { id: 271465 }, // set via Blizzard item data
      { id: 271463, setId: 2062 }, // set via WCL only
      { id: 271463, setId: 2062 }, // same item twice counts once
      { id: 999 },
    );
    expect(setPieceCounts(gear, cat)).toEqual(new Map([[2062, 2]]));
  });
});

describe('mentions / grants', () => {
  it('matches multi-word names on word boundaries, any case', () => {
    expect(
      mentions('calling forth an Acidbrood Scourge.', 'Acidbrood Scourge'),
    ).toBe(true);
    expect(mentions('emit a burnout wave, dealing', 'Burnout Wave')).toBe(true);
    expect(mentions('Divine Purposeful', 'Divine Purpose')).toBe(false);
  });

  it('needs single words to be long, capitalized and not a stat', () => {
    expect(mentions('applying Venomfang to both targets', 'Venomfang')).toBe(
      true,
    );
    expect(mentions('applying venomfang', 'Venomfang')).toBe(false);
    expect(mentions('increasing your Haste by 67', 'Haste')).toBe(false);
    expect(mentions('a Fury of', 'Fury')).toBe(false);
  });

  it('grants needs a granting verb before the name', () => {
    expect(grants(RET_SET.bonuses[1]!.text, 'Divine Arbiter')).toBe(true);
    expect(grants(RET_SET.bonuses[0]!.text, 'Divine Power')).toBe(true);
    expect(grants(FROST_SET.bonuses[0]!.text, 'Shatter')).toBe(false);
    expect(
      grants(
        'Harvesting 4 or more Soul Fragments; generates 2 Soul Fragments',
        'Soul Fragments',
      ),
    ).toBe(false);
    expect(
      grants(
        'rending a Necrotic Tear that persists until death',
        'Necrotic Tear',
      ),
    ).toBe(true);
  });
});

describe('buildItemMatcher', () => {
  const buffRows = (p: ParseProfile) => p.buffUptimes;

  function withBuffs(
    gear: GearPiece[],
    buffs: Array<{ id: number; name: string; icon?: string }>,
  ): ParseProfile {
    return fakeProfile({
      gear,
      buffUptimes: buffs.map((b) => ({ ...b, uptimePct: 50 })),
    });
  }

  it("matches an item's spell id, then its name", () => {
    const p = withBuffs(wearing({ id: RELIQUARY.id }), [
      { id: 1317582, name: 'Something' },
      { id: 1317581, name: 'Venomcursed Ascendance' },
    ]);
    const match = buildItemMatcher([p], catalog([RELIQUARY]));
    expect(match(effectQuery('Something', [p], buffRows))?.basis).toBe(
      'spell-id',
    );
    expect(
      match(effectQuery('Venomcursed Ascendance', [p], buffRows)),
    ).toMatchObject({
      kind: 'item',
      name: 'Aqirbane Reliquary',
      basis: 'name',
    });
  });

  it('matches set bonus and item text that grant the effect', () => {
    const p = withBuffs(wearing({ id: HELM.id }, { id: SWARMCALLER.id }), []);
    const match = buildItemMatcher(
      [p],
      catalog([HELM, SWARMCALLER], [RET_SET]),
    );
    const q = (name: string) => ({ name, ids: [9], icons: [], presentIn: [0] });
    expect(match(q('Divine Arbiter'))).toEqual({
      kind: 'set',
      id: 2062,
      name: 'Radiance of the Consecrated Flame',
      basis: 'set-bonus',
      pieces: 4,
    });
    expect(match(q('Acidbrood Scourge'))?.basis).toBe('item-text');
    expect(match(q('Divine Purpose'))).toBeNull();
  });

  it('falls back to the worn icon, then a nearby spell id', () => {
    const p = withBuffs(wearing({ id: GEBBO.id, icon: 'bag.jpg' }), []);
    const match = buildItemMatcher([p], catalog([GEBBO]));
    expect(
      match({ name: 'X', ids: [5], icons: ['bag.jpg'], presentIn: [0] })?.basis,
    ).toBe('icon');
    expect(
      match({
        name: 'Brittle Torga Totem',
        ids: [1292300],
        icons: [],
        presentIn: [0],
      })?.basis,
    ).toBe('spell-id-near');
    expect(
      match({ name: 'Far', ids: [1292400], icons: [], presentIn: [0] }),
    ).toBeNull();
  });

  it('co-occurrence needs a partial wearer set unique to one item and a close id', () => {
    const fish = { id: 1308013, name: '50-Lb Midnight Salmon' };
    const racial = { id: 372014, name: 'Visage' };
    const profiles = [
      withBuffs(wearing({ id: RELIQUARY.id }), []),
      withBuffs(wearing({ id: GEBBO.id }, { id: RELIQUARY.id }), [
        fish,
        racial,
      ]),
      withBuffs(wearing({ id: GEBBO.id }, { id: RELIQUARY.id }), [
        fish,
        racial,
      ]),
      withBuffs(wearing({ id: RELIQUARY.id }), []),
    ];
    const match = buildItemMatcher(profiles, catalog([GEBBO, RELIQUARY]));
    expect(match(effectQuery(fish.name, profiles, buffRows))).toMatchObject({
      name: "Gebbo's Bottomless Bag",
      basis: 'co-occurrence',
    });
    // Same wearers, but a racial's id is nowhere near the bag's.
    expect(match(effectQuery(racial.name, profiles, buffRows))).toBeNull();
    // Damage rows don't use co-occurrence.
    expect(
      match(effectQuery(fish.name, profiles, buffRows), { strongOnly: true }),
    ).toBeNull();
  });

  it('co-occurrence ignores effects all parses but one share', () => {
    const fish = { id: 1308013, name: '50-Lb Midnight Salmon' };
    const profiles = [
      withBuffs([], []),
      withBuffs(wearing({ id: GEBBO.id }), [fish]),
      withBuffs(wearing({ id: GEBBO.id }), [fish]),
    ];
    const match = buildItemMatcher(profiles, catalog([GEBBO]));
    expect(match(effectQuery(fish.name, profiles, buffRows))).toBeNull();
  });
});

describe('itemMatchLabel', () => {
  it('names the item or set and the basis', () => {
    expect(
      itemMatchLabel({
        kind: 'item',
        id: 1,
        name: "Gebbo's Bottomless Bag",
        basis: 'spell-id-near',
      }),
    ).toBe("item: Gebbo's Bottomless Bag (spell id next to the item's)");
    expect(
      itemMatchLabel({
        kind: 'set',
        id: 2062,
        name: 'Radiance',
        basis: 'set-bonus',
        pieces: 4,
      }),
    ).toBe('set: Radiance 4pc (the set bonus grants it)');
  });
});
