import { describe, expect, it } from 'vitest';
import {
  compareConsumables,
  consumableNames,
  consumableSlot,
  consumableSlots,
} from '../consumables.js';
import { buildProfile, type ParseProfile } from '../profile.js';
import { fakeProfile, loadFixture, realTalentIndex } from './helpers.js';

describe('consumableSlot', () => {
  it.each([
    ['Flask of the Blood Knights', 'flask'],
    ['Flask of the Shattered Sun', 'flask'],
    ['Phial of Tepid Versatility', 'flask'],
    ['Well Fed', 'food'],
    ['Hearty Well Fed', 'food'],
    ['Ethereal Augmentation', 'augment-rune'],
    ['Crystallized Augment Rune', 'augment-rune'],
    ["Vantus Rune: Ula'tek", 'vantus-rune'],
    ['Potion of Recklessness', 'potion'],
    ['Tempered Potion', 'potion'],
  ])('%s is %s', (name, slot) => {
    expect(consumableSlot(name)).toBe(slot);
  });

  it.each([
    // An on-use trinket, not a flask.
    "Freightrunner's Flask",
    // Weapon-enchant procs, not augment runes.
    'Rune of Critical Power',
    'Rune of Burning Haste',
    'Rune of Sanguination',
    'Power Infusion',
  ])('%s is not a consumable', (name) => {
    expect(consumableSlot(name)).toBeNull();
  });

  // Midnight potions without "Potion" in the name (VwnQy1WM7pAbKzg4 tops).
  it.each([
    ["Light's Potential", 'inv_12_profession_alchemy_lightpotion_yellow.jpg'],
    ['Liquid Luster', 'inv_121_professions_alchemy_potion_amani_blue.jpg'],
  ])('%s is a potion by its item icon', (name, icon) => {
    expect(consumableSlot(name, icon)).toBe('potion');
    expect(consumableSlot(name)).toBeNull();
  });

  it('keeps flask icons (which say "potion" too) out of the potion slot', () => {
    expect(
      consumableSlot(
        'Flask of the Blood Knights',
        'inv_12_profession_alchemy_flask_sindoreipotion_white-.jpg',
      ),
    ).toBe('flask');
    expect(
      consumableSlot(
        'Some Flask Proc',
        'inv_12_profession_alchemy_flask_sindoreipotion_red--.jpg',
      ),
    ).toBeNull();
  });
});

describe('consumableNames', () => {
  it('marks a name everywhere once any parse shows it as a consumable', () => {
    const icon = 'inv_12_profession_alchemy_lightpotion_yellow.jpg';
    const withIcon = fakeProfile({
      abilities: [{ name: "Light's Potential", castTimesMs: [1_000], icon }],
    });
    const buffOnly = fakeProfile({
      buffUptimes: [{ id: 1, name: 'Well Fed', uptimePct: 100 }],
    });
    expect([...consumableNames([withIcon, buffOnly])].sort()).toEqual([
      "Light's Potential",
      'Well Fed',
    ]);
  });
});

describe('compareConsumables', () => {
  it('covers the flask slot with any flask (Celna vs Blevota)', async () => {
    const index = await realTalentIndex();
    const celnaFx = loadFixture('celna-nekzali-h.json');
    const blevotaFx = loadFixture('blevota-nekzali-h.json');
    const celna = buildProfile(celnaFx.ref, celnaFx.raw, index);
    const blevota = buildProfile(blevotaFx.ref, blevotaFx.raw, index);

    const rows = compareConsumables(celna, [blevota]);
    const bySlot = Object.fromEntries(rows.map((r) => [r.slot, r]));
    expect(bySlot.flask).toMatchObject({
      targetNames: ['Flask of the Blood Knights'],
      topsWith: 1,
      flagged: false,
    });
    expect(bySlot.flask?.target).toBeCloseTo(100, 2);
    expect(bySlot.flask?.median).toBeCloseTo(100, 2);
    expect(bySlot.food).toMatchObject({
      targetNames: ['Hearty Well Fed'],
      flagged: false,
    });
    expect(bySlot.potion).toMatchObject({
      targetNames: [],
      target: 0,
      median: 1,
      flagged: true,
    });
    expect(bySlot['vantus-rune']?.flagged).toBe(true);
    expect(bySlot['augment-rune']).toBeUndefined();
  });

  it('counts a pre-pull potion (buff without a cast) as one use', () => {
    const prePot = fakeProfile({
      buffUptimes: [{ id: 1, name: 'Potion of Recklessness', uptimePct: 8 }],
    });
    const twoPots = fakeProfile({
      abilities: [
        { name: 'Potion of Recklessness', castTimesMs: [1_000, 200_000] },
      ],
      buffUptimes: [{ id: 1, name: 'Potion of Recklessness', uptimePct: 20 }],
    });
    const none: ParseProfile = fakeProfile();
    const [potion] = compareConsumables(prePot, [twoPots, twoPots, none]);
    expect(potion).toMatchObject({
      slot: 'potion',
      target: 1,
      median: 2,
      topsWith: 2,
      flagged: true,
    });
  });

  it("counts an icon-only potion (Light's Potential) in the potion slot", () => {
    const icon = 'inv_12_profession_alchemy_lightpotion_yellow.jpg';
    const potted = fakeProfile({
      abilities: [{ name: "Light's Potential", castTimesMs: [1_000], icon }],
      buffUptimes: [{ id: 1, name: "Light's Potential", uptimePct: 12, icon }],
    });
    const [potion] = compareConsumables(fakeProfile(), [potted, potted]);
    expect(potion).toMatchObject({
      slot: 'potion',
      target: 0,
      median: 1,
      topsWith: 2,
      flagged: true,
    });
  });

  // Syphin's tops (VwnQy1WM7pAbKzg4#1): Liquid Luster (1295132) also
  // applies Lustrous Gleam (1295147, spell icon), same starts and uptime.
  const lusterIcon = 'inv_121_professions_alchemy_potion_amani_blue.jpg';
  const luster = (starts: number[], uptimePct: number, cast: boolean) =>
    fakeProfile({
      abilities: cast
        ? [{ name: 'Liquid Luster', castTimesMs: starts, icon: lusterIcon }]
        : [],
      buffUptimes: [
        {
          id: 1235111,
          name: 'Flask of the Shattered Sun',
          uptimePct: 100,
          bandStartsMs: [-2_000],
        },
        {
          id: 1295132,
          name: 'Liquid Luster',
          uptimePct,
          icon: lusterIcon,
          bandStartsMs: starts,
        },
        {
          id: 1295147,
          name: 'Lustrous Gleam',
          uptimePct,
          icon: 'ability_malkorok_blightofyshaarj_yellow.jpg',
          bandStartsMs: starts.map((s) => s + 2),
        },
      ],
    });

  it('puts a potion’s secondary buff (Lustrous Gleam) in the potion slot', () => {
    // 닭콤: two potions; Dodepmaster: pre-pull, no cast.
    const tops = [
      luster([3_000, 317_000], 12.2, true),
      luster([0], 10.1, false),
      luster([5_000], 9.8, true),
    ];
    const slots = consumableSlots(tops);
    expect(slots.get('Lustrous Gleam')).toBe('potion');
    expect(slots.get('Liquid Luster')).toBe('potion');
    expect(consumableNames(tops)).toContain('Lustrous Gleam');
    const potion = compareConsumables(fakeProfile(), tops).find(
      (r) => r.slot === 'potion',
    );
    expect(potion).toMatchObject({ median: 1, topsWith: 3 });
  });

  it('keeps a buff that only sometimes starts with the potion out', () => {
    // A trinket proc that fired with the potion once, and alone in
    // another parse (no potion there), is not the potion's.
    const withPot = luster([4_000], 10, true);
    withPot.buffUptimes.push({
      id: 9,
      name: 'Trinket Proc',
      uptimePct: 10,
      bandStartsMs: [4_000],
    });
    const alone = fakeProfile({
      buffUptimes: [
        { id: 9, name: 'Trinket Proc', uptimePct: 6, bandStartsMs: [90_000] },
      ],
    });
    expect(consumableSlots([withPot, alone]).has('Trinket Proc')).toBe(false);
    // A cast buff (on-use trinket pressed with the potion) is never one.
    const used = luster([4_000], 10, true);
    used.abilities.push({
      id: 8,
      name: 'On Use',
      casts: 1,
      cpm: 0,
      amount: 0,
      sharePct: 0,
      castTimesMs: [4_000],
    });
    used.buffUptimes.push({
      id: 8,
      name: 'On Use',
      uptimePct: 10,
      bandStartsMs: [4_000],
    });
    expect(consumableSlots([used]).has('On Use')).toBe(false);
  });

  it('does not tie pre-pull auras to the flask', () => {
    const p = luster([4_000], 10, true);
    p.buffUptimes.push({
      id: 7,
      name: 'Fury of the Dead',
      uptimePct: 100,
      bandStartsMs: [-2_000],
    });
    expect(consumableSlots([p]).has('Fury of the Dead')).toBe(false);
  });

  it('flags a flask uptime 10pp or more under the median', () => {
    const flask = (uptimePct: number) =>
      fakeProfile({
        buffUptimes: [{ id: 1, name: 'Flask of the Magisters', uptimePct }],
      });
    expect(compareConsumables(flask(85), [flask(100)])[0]?.flagged).toBe(true);
    expect(compareConsumables(flask(95), [flask(100)])[0]?.flagged).toBe(false);
  });
});
