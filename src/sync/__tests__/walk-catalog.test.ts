import { describe, expect, it, vi } from 'vitest';

// walk-catalog imports the Blizzard client, which validates env at load.
vi.mock('../../apis/blizzard/index.js', () => ({ fetchStatic: vi.fn() }));

import {
  heroTreeNodeIds,
  registerTalent,
  specHeroTrees,
  withoutNodes,
  type TalentRef,
} from '../walk-catalog.js';

const voidBlastSpec: TalentRef = {
  talentId: 122318,
  talentName: 'Void Blast',
  className: 'priest',
  specs: ['discipline'],
  tree: 'spec_talent',
  nodeId: 94703,
};

describe('heroTreeNodeIds + withoutNodes', () => {
  it('drops hero-tree nodes that Blizzard repeats in the spec node list', () => {
    const ids = heroTreeNodeIds([
      { id: 18, name: 'Voidweaver', hero_talent_nodes: [{ id: 94703 }] },
      { id: 19, name: 'Archon', hero_talent_nodes: [{ id: 94697 }] },
    ]);
    expect([...ids].sort()).toEqual([94697, 94703]);
    expect(
      withoutNodes([{ id: 94703 }, { id: 1 }, { id: 94697 }], ids),
    ).toEqual([{ id: 1 }]);
  });

  it('passes a missing node list through', () => {
    expect(withoutNodes(undefined, new Set([1]))).toBeUndefined();
  });
});

describe('specHeroTrees', () => {
  const all = [
    { id: 18, name: 'Voidweaver' },
    { id: 19, name: 'Archon' },
    { id: 20, name: 'Oracle' },
  ];

  it("keeps only the spec's own hero trees", () => {
    expect(
      specHeroTrees(all, [{ id: 19 }, { id: 18 }])?.map((h) => h.name),
    ).toEqual(['Voidweaver', 'Archon']);
  });

  it('keeps everything when the spec lists none', () => {
    expect(specHeroTrees(all, undefined)).toBe(all);
  });
});

describe('registerTalent', () => {
  it('lets a hero-tree sighting replace an earlier spec-tree one', () => {
    const talents = new Map<number, TalentRef>();
    registerTalent(talents, voidBlastSpec);
    registerTalent(talents, {
      ...voidBlastSpec,
      specs: ['shadow'],
      tree: 'hero_talent',
      heroTree: 'voidweaver',
    });
    expect(talents.get(122318)).toMatchObject({
      tree: 'hero_talent',
      heroTree: 'voidweaver',
      specs: ['discipline', 'shadow'],
    });
  });

  it('keeps the hero tag when a spec-tree sighting comes later', () => {
    const talents = new Map<number, TalentRef>();
    registerTalent(talents, {
      ...voidBlastSpec,
      tree: 'hero_talent',
      heroTree: 'voidweaver',
    });
    registerTalent(talents, { ...voidBlastSpec, specs: ['shadow'] });
    expect(talents.get(122318)).toMatchObject({
      tree: 'hero_talent',
      heroTree: 'voidweaver',
      specs: ['discipline', 'shadow'],
    });
  });
});
