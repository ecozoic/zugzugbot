import { describe, expect, it } from 'vitest';
import { compareConsumables, consumableSlot } from '../consumables.js';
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

  it('flags a flask uptime 10pp or more under the median', () => {
    const flask = (uptimePct: number) =>
      fakeProfile({
        buffUptimes: [{ id: 1, name: 'Flask of the Magisters', uptimePct }],
      });
    expect(compareConsumables(flask(85), [flask(100)])[0]?.flagged).toBe(true);
    expect(compareConsumables(flask(95), [flask(100)])[0]?.flagged).toBe(false);
  });
});
