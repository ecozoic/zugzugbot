import type {
  CombatantInfoData,
  RankingTalent,
} from '../apis/warcraftlogs/index.js';
import {
  lookupTalentByNode,
  type TalentIndex,
} from '../sync/wcl/talent-index.js';

/**
 * A hero tree's talent *entry* ids, learnt from one player's
 * CombatantInfo. Rankings rows (`includeCombatantInfo: true`) list
 * talents as `{ talentID, points }` with entry ids only, no node ids,
 * and the Blizzard-derived talent index is keyed by node, so entry ids
 * can't be looked up directly. CombatantInfo carries both, so the
 * target's own talents give us their tree's entry ids.
 */
export interface HeroTreeKey {
  heroTree: string;
  entryIds: Set<number>;
}

export function heroTreeKey(
  info: CombatantInfoData | null,
  heroTree: string | null,
  index: TalentIndex | undefined,
): HeroTreeKey | null {
  if (!info || !heroTree || !index) return null;
  const entryIds = new Set<number>();
  for (const t of info.talentTree ?? []) {
    if (t.nodeID === undefined) continue;
    const meta = lookupTalentByNode(index, t.nodeID);
    if (meta?.tree === 'hero_talent' && meta.hero_tree === heroTree) {
      entryIds.add(t.id);
    }
  }
  return entryIds.size > 0 ? { heroTree, entryIds } : null;
}

/** The hero trees a spec can pick, from the talent index (two per spec). */
export function specHeroTrees(
  index: TalentIndex,
  classSlug: string,
  specSlug: string,
): string[] {
  const cls = normalize(classSlug);
  const spec = normalize(specSlug);
  const trees = new Set<string>();
  for (const entry of Object.values(index.file.by_id)) {
    if (entry.tree !== 'hero_talent' || !entry.hero_tree) continue;
    if (normalize(entry.class) !== cls) continue;
    if (!entry.specs.some((s) => normalize(s) === spec)) continue;
    trees.add(entry.hero_tree);
  }
  return [...trees].sort();
}

function normalize(name: string): string {
  return name.replace(/[^a-z]/gi, '').toLowerCase();
}

export interface RankingTree {
  heroTree: string | null;
  /** True when the tree was inferred as "the spec's other tree". */
  inferred: boolean;
}

/**
 * Hero tree of one rankings row. Hero talents are exclusive to their
 * tree, so sharing any one entry with the key's tree proves the row is
 * on it. A row with talents but none of the key's entries is on the
 * spec's other tree, when the spec has exactly two. No talents → null.
 */
export function classifyRankingTree(
  talents: RankingTalent[] | undefined,
  key: HeroTreeKey | null,
  specTrees: string[],
): RankingTree {
  if (!talents || talents.length === 0 || !key) {
    return { heroTree: null, inferred: false };
  }
  if (talents.some((t) => key.entryIds.has(t.talentID))) {
    return { heroTree: key.heroTree, inferred: false };
  }
  const others = specTrees.filter((t) => t !== key.heroTree);
  if (specTrees.includes(key.heroTree) && others.length === 1) {
    return { heroTree: others[0]!, inferred: true };
  }
  return { heroTree: null, inferred: false };
}
