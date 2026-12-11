import { beforeAll, describe, expect, it } from 'vitest';
import type { TalentIndex } from '../../sync/wcl/talent-index.js';
import { ignoredBuffs } from '../buffs.js';
import { compare } from '../compare.js';
import { fakeProfile, realTalentIndex } from './helpers.js';

let index: TalentIndex;

beforeAll(async () => {
  index = await realTalentIndex();
});

describe('ignoredBuffs', () => {
  it('ignores listed externals and other classes’ talents, not own ones', () => {
    const ignored = ignoredBuffs(index, 'priest', fakeProfile());
    expect(ignored['Renew']).toEqual({ reason: 'external-list' });
    expect(ignored['Power Word: Shield']).toEqual({ reason: 'external-list' });
    expect(ignored['Riptide']?.reason).toBe('external-list');
    // A Shaman talent seen on a Priest is someone else's.
    expect(ignored['Ancestral Vigor']).toEqual({
      reason: 'other-class',
      className: 'shaman',
    });
    // Priest talents stay scored.
    expect(ignored['Power Infusion']).toBeUndefined();
    expect(ignored['Mental Fortitude']).toBeUndefined();
  });

  // Seen as "other" procs on the Heroic Nek'zali sets: Bloodlust on the
  // Ret set, Time Warp on the Assassination and Frost sets.
  it('ignores the Bloodlust family, even for the class that casts it', () => {
    const mage = fakeProfile({
      abilities: [{ name: 'Time Warp', castTimesMs: [1_000] }],
    });
    for (const name of ['Bloodlust', 'Heroism', 'Time Warp']) {
      expect(ignoredBuffs(index, 'mage', mage)[name]).toEqual({
        reason: 'external-list',
      });
    }
  });

  it('keeps another class’s talent name when the target cast it', () => {
    const target = fakeProfile({
      abilities: [{ name: 'Ancestral Vigor', castTimesMs: [0] }],
    });
    expect(ignoredBuffs(index, 'priest', target)['Ancestral Vigor']).toBe(
      undefined,
    );
  });
});

describe('compare: ignored buffs', () => {
  it('lists ignored buffs instead of scoring them', () => {
    const buffs = (renew: number) => [
      { id: 139, name: 'Renew', uptimePct: renew },
      { id: 1, name: 'Voidform', uptimePct: 20 },
    ];
    // Voidform is cast, so it is a maintained (scored) buff.
    const voidform = [{ name: 'Voidform', id: 1, castTimesMs: [0] }];
    const r = compare({
      target: fakeProfile({ buffUptimes: buffs(5), abilities: voidform }),
      tops: [
        fakeProfile({ buffUptimes: buffs(40), abilities: voidform }),
        fakeProfile({ buffUptimes: buffs(50), abilities: voidform }),
      ],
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
      ignoredBuffs: { Renew: { reason: 'external-list' } },
    });
    expect(r.buffs.map((b) => b.name)).toEqual(['Voidform']);
    expect(r.ignoredBuffs).toEqual([
      {
        name: 'Renew',
        reason: 'external-list',
        targetUptimePct: 5,
        medianUptimePct: 45,
      },
    ]);
  });
});
