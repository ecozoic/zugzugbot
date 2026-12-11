import { describe, expect, it } from 'vitest';
import {
  classifyBuffs,
  classTalentNames,
  isItemEffect,
  itemDamageNames,
} from '../sources.js';
import { fakeProfile, realTalentIndex } from './helpers.js';

// Names, ids and icons from Infynite (Vengeance, VwnQy1WM7pAbKzg4#1).
const RING = '8268560.jpg'; // Acidbrood Scourge's ring (gear slot 10)
const TRINKET = '8268563.jpg'; // Devastating Power's trinket (gear slot 13)

const vengeance = () =>
  fakeProfile({
    abilities: [
      {
        name: 'Immolation Aura',
        id: 258920,
        castTimesMs: [0, 30_000],
        amount: 100,
        icon: 'ability_demonhunter_immolation.jpg',
      },
      {
        name: 'Fiery Brand',
        id: 204021,
        castTimesMs: [0],
        amount: 100,
        icon: 'ability_demonhunter_fierybrand.jpg',
      },
      {
        name: 'Voidfall Meteor',
        amount: 500,
        icon: 'inv_12_dh_void_ability_voidfall.jpg',
      },
      {
        name: 'Spirit Bomb',
        castTimesMs: [5_000],
        amount: 300,
        icon: 'inv_icon_shadowcouncilorb_purple.jpg',
      },
      {
        name: 'Void Eruption',
        amount: 20,
        icon: 'inv_elemental_primal_shadow.jpg',
      },
      { name: 'Acidbrood Scourge', amount: 15, icon: RING },
      {
        name: 'Omnium Folio',
        amount: 10,
        icon: 'inv_12_profession_mining_miningspecializations_overloded.jpg',
      },
      {
        name: 'Venomfang',
        amount: 40,
        icon: 'inv_121_trinket_raid_ulatek_fang_green.jpg',
      },
      { name: 'Melee', amount: 200, icon: 'inv_axe_02.jpg' },
    ],
    buffUptimes: [
      // Buff id 207771, cast id 204021: matched by name.
      { id: 207771, name: 'Fiery Brand', uptimePct: 30 },
      { id: 258920, name: 'Immolation Aura', uptimePct: 65 },
      { id: 393009, name: 'Fel Flame Fortification', uptimePct: 65 },
      {
        id: 1229746,
        name: 'Arcanoweave Insight',
        uptimePct: 46,
        icon: 'inv_elemental_primal_mana.jpg',
      },
      { id: 1310414, name: 'Devastating Power', uptimePct: 100, icon: TRINKET },
      {
        id: 1287772,
        name: 'Rune of Critical Power',
        uptimePct: 80,
        icon: 'spell_mage_overpowered.jpg',
      },
      {
        id: 203981,
        name: 'Soul Fragments',
        uptimePct: 76,
        icon: 'spell_shadow_soulgem.jpg',
      },
    ],
    gearIcons: [
      'inv_helm_leather_raiddemonhunterulatek_d_01.jpg',
      RING,
      TRINKET,
    ],
  });

describe('isItemEffect', () => {
  it('matches item-art icons and equipped item icons', () => {
    expect(isItemEffect('inv_elemental_primal_mana.jpg')).toBe(true);
    expect(isItemEffect('inv_121_trinket_raid_ulatek_ritualvessel.jpg')).toBe(
      true,
    );
    expect(isItemEffect(RING, [RING])).toBe(true);
    expect(isItemEffect(RING)).toBe(false);
  });

  it('does not match class spell icons, including class inv_ icons', () => {
    expect(isItemEffect('inv_12_dh_void_ability_voidfall.jpg')).toBe(false);
    expect(isItemEffect('inv_eyeofnzothpet.jpg')).toBe(false);
    expect(isItemEffect('ability_demonhunter_immolation.jpg')).toBe(false);
    expect(isItemEffect(undefined)).toBe(false);
  });
});

describe('classifyBuffs', () => {
  it('splits maintained, talent, item and other buffs', () => {
    const sources = classifyBuffs(
      [vengeance()],
      new Set(['Fel Flame Fortification', 'Fiery Brand']),
    );
    expect(Object.fromEntries(sources)).toEqual({
      'Fiery Brand': 'maintained',
      'Immolation Aura': 'maintained',
      'Fel Flame Fortification': 'talent',
      'Arcanoweave Insight': 'item',
      'Devastating Power': 'item',
      'Rune of Critical Power': 'other',
      'Soul Fragments': 'other',
    });
  });

  it('is maintained when most parses with the buff cast it (target never pressed it)', () => {
    const top = () =>
      fakeProfile({
        abilities: [{ name: 'Metamorphosis', castTimesMs: [0] }],
        buffUptimes: [{ id: 187827, name: 'Metamorphosis', uptimePct: 50 }],
      });
    const target = fakeProfile({
      buffUptimes: [{ id: 187827, name: 'Metamorphosis', uptimePct: 5 }],
    });
    expect(
      classifyBuffs([target, top(), top()], new Set()).get('Metamorphosis'),
    ).toBe('maintained');
  });

  // Vaihalla's Mountain Thane set (VwnQy1WM7pAbKzg4#1): the Whirlwind buff
  // was on all 11 parses, but only one top ever cast Whirlwind; the rest
  // get it from Thunder Blast. Not a button the player maintains.
  it('is not maintained when only a minority of the parses with it cast it', () => {
    const withBuff = (casts: boolean) =>
      fakeProfile({
        abilities: casts
          ? [{ name: 'Whirlwind', id: 190411, castTimesMs: [0] }]
          : [{ name: 'Thunder Blast', id: 435222, castTimesMs: [0] }],
        buffUptimes: [{ id: 85739, name: 'Whirlwind', uptimePct: 55 }],
      });
    const set = [withBuff(false), withBuff(true), withBuff(false)];
    expect(classifyBuffs(set, new Set()).get('Whirlwind')).toBe('other');
  });
});

describe('itemDamageNames', () => {
  it('finds item, embellishment and enchant damage, not class damage', () => {
    expect([...itemDamageNames([vengeance()], new Set())].sort()).toEqual([
      'Acidbrood Scourge',
      'Omnium Folio',
      'Venomfang',
      'Void Eruption',
    ]);
  });

  it('never moves a class talent or a cast ability', () => {
    const p = vengeance();
    const names = itemDamageNames([p], new Set(['Void Eruption']));
    expect(names.has('Void Eruption')).toBe(false);
    const cast = fakeProfile({
      abilities: [
        { name: 'Omnium Folio', castTimesMs: [0], amount: 10, icon: 'x.jpg' },
      ],
    });
    expect(itemDamageNames([p, cast], new Set()).has('Omnium Folio')).toBe(
      false,
    );
  });
});

describe('classTalentNames', () => {
  it('lists every talent of the class, hero talents included', async () => {
    const index = await realTalentIndex();
    const names = classTalentNames(index, 'warlock');
    expect(names).toContain("Mind's Eyes"); // Diabolist hero talent
    expect(names).toContain('Hellbent Commander');
    expect(names).not.toContain('Fiery Brand');
    expect(classTalentNames(index, 'demon-hunter')).toContain('Fiery Brand');
  });
});
