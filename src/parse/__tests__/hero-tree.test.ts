import { beforeAll, describe, expect, it } from 'vitest';
import type { TalentIndex } from '../../sync/wcl/talent-index.js';
import {
  classifyRankingTree,
  heroTreeKey,
  specHeroTrees,
  type HeroTreeKey,
} from '../hero-tree.js';
import { loadFixture, realTalentIndex } from './helpers.js';

let index: TalentIndex;

beforeAll(async () => {
  index = await realTalentIndex();
});

describe('specHeroTrees', () => {
  it("lists the spec's two hero trees", () => {
    expect(specHeroTrees(index, 'priest', 'shadow')).toEqual([
      'archon',
      'voidweaver',
    ]);
    expect(specHeroTrees(index, 'death-knight', 'unholy')).toEqual([
      'rider-of-the-apocalypse',
      "san'layn",
    ]);
  });
});

describe('heroTreeKey', () => {
  it("collects the target's hero-tree entry ids from CombatantInfo", () => {
    const celna = loadFixture('celna-nekzali-h.json');
    const key = heroTreeKey(celna.raw.combatantInfo, 'voidweaver', index);
    expect(key?.heroTree).toBe('voidweaver');
    // Void Blast (entry 117306) and Voidheart (136038).
    expect(key?.entryIds.has(117306)).toBe(true);
    expect(key?.entryIds.has(136038)).toBe(true);
    // A spec talent (Shadowy Apparitions' node) is not a hero entry.
    expect(key?.entryIds.has(103674)).toBe(false);
  });

  it('is null without CombatantInfo or a tree', () => {
    expect(heroTreeKey(null, 'voidweaver', index)).toBeNull();
    const celna = loadFixture('celna-nekzali-h.json');
    expect(heroTreeKey(celna.raw.combatantInfo, null, index)).toBeNull();
  });
});

describe('classifyRankingTree', () => {
  const key: HeroTreeKey = {
    heroTree: 'voidweaver',
    entryIds: new Set([117306, 136038]),
  };
  const trees = ['archon', 'voidweaver'];
  const talents = (ids: number[]) =>
    ids.map((talentID) => ({ talentID, points: 1 }));

  it('matches on any shared hero entry', () => {
    expect(classifyRankingTree(talents([1, 136038]), key, trees)).toEqual({
      heroTree: 'voidweaver',
      inferred: false,
    });
  });

  it("infers the spec's other tree when nothing is shared", () => {
    expect(classifyRankingTree(talents([1, 2]), key, trees)).toEqual({
      heroTree: 'archon',
      inferred: true,
    });
  });

  it('is unknown without talents, a key, or a two-tree spec', () => {
    const unknown = { heroTree: null, inferred: false };
    expect(classifyRankingTree(undefined, key, trees)).toEqual(unknown);
    expect(classifyRankingTree([], key, trees)).toEqual(unknown);
    expect(classifyRankingTree(talents([1]), null, trees)).toEqual(unknown);
    expect(classifyRankingTree(talents([1]), key, [])).toEqual(unknown);
  });
});
