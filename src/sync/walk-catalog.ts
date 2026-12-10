import { fetchStatic } from '../apis/blizzard/index.js';
import type {
  HeroTalentTree,
  PlayableClassIndexResponse,
  PlayableClassResponse,
  PlayableSpecializationResponse,
  TalentNode,
  TalentTooltipEntry,
  TalentTreeResponse,
} from '../apis/blizzard/index.js';

export type SourceType =
  | 'class_baseline'
  | 'spec_baseline'
  | 'class_talent'
  | 'spec_talent'
  | 'hero_talent';

export interface SpellRef {
  spellId: number;
  spellName: string;
  className: string;
  specs: string[];
  sourceType: SourceType;
  heroTree?: string;
  description?: string;
  castTime?: string;
  range?: string;
  cooldown?: string;
  powerCost?: string;
}

/**
 * Talent metadata captured alongside spells during the walk. Phase
 * 5c needs talent_id → talent_name resolution because WCL's
 * CombatantInfo events return talent IDs, not names. We have the
 * data inline at walk time (from `tooltip.talent.{id, name}`) — just
 * a matter of keeping it.
 */
export interface TalentRef {
  talentId: number;
  talentName: string;
  className: string;
  specs: string[];
  tree: SourceType;
  heroTree?: string;
  nodeId: number;
  spellId?: number;
}

export interface WalkOptions {
  classFilter?: string;
  specFilter?: string;
}

export interface WalkResult {
  catalog: Map<number, SpellRef>;
  talents: Map<number, TalentRef>;
}

/**
 * Walk the talent tree per (class, spec) and accumulate two maps:
 *   - catalog: spell_id → SpellRef (with full tooltip data)
 *   - talents: talent_id → TalentRef (id, name, tree position)
 *
 * Both are populated in the same pass so we don't double-fetch.
 */
export async function walkCatalog(opts: WalkOptions): Promise<WalkResult> {
  const catalog = new Map<number, SpellRef>();
  const talents = new Map<number, TalentRef>();
  const classIndex = await fetchStatic<PlayableClassIndexResponse>(
    '/data/wow/playable-class/index',
  );

  const classFilterLower = opts.classFilter?.toLowerCase();
  const specFilterLower = opts.specFilter?.toLowerCase();

  for (const cls of classIndex.classes) {
    if (classFilterLower && cls.name.toLowerCase() !== classFilterLower) {
      continue;
    }
    const classData = await fetchStatic<PlayableClassResponse>(
      `/data/wow/playable-class/${cls.id}`,
    );
    const className = cls.name.toLowerCase();

    for (const specRef of classData.specializations) {
      if (specFilterLower && specRef.name.toLowerCase() !== specFilterLower) {
        continue;
      }
      const spec = await fetchStatic<PlayableSpecializationResponse>(
        `/data/wow/playable-specialization/${specRef.id}`,
      );
      const specName = spec.name.toLowerCase();

      const treeId = parseTalentTreeIdFromHref(spec.spec_talent_tree?.key.href);
      if (treeId === undefined) {
        console.warn(
          `[walk-catalog] no spec_talent_tree href for ${specName} ${className} — skipping talent walk`,
        );
        continue;
      }

      let tree: TalentTreeResponse;
      try {
        tree = await fetchStatic<TalentTreeResponse>(
          `/data/wow/talent-tree/${treeId}/playable-specialization/${spec.id}`,
        );
      } catch (err) {
        console.warn(
          `[walk-catalog] failed to fetch talent tree ${treeId} for ${specName} ${className}: ${(err as Error).message}`,
        );
        continue;
      }

      // Blizzard repeats hero-tree nodes inside class_talent_nodes and
      // spec_talent_nodes. Walking them there first would register them
      // as class/spec talents with no hero tree, so they are left to
      // the hero-tree walk.
      const heroNodeIds = heroTreeNodeIds(tree.hero_talent_trees);
      walkNodes(
        catalog,
        talents,
        withoutNodes(tree.class_talent_nodes, heroNodeIds),
        { className, specName, sourceType: 'class_talent' },
      );
      walkNodes(
        catalog,
        talents,
        withoutNodes(tree.spec_talent_nodes, heroNodeIds),
        { className, specName, sourceType: 'spec_talent' },
      );
      walkHeroTrees(
        catalog,
        talents,
        specHeroTrees(tree.hero_talent_trees, spec.hero_talent_trees),
        className,
        specName,
      );
    }
  }
  return { catalog, talents };
}

export function heroTreeNodeIds(
  heroTrees: HeroTalentTree[] | undefined,
): Set<number> {
  const ids = new Set<number>();
  for (const hero of heroTrees ?? []) {
    for (const node of hero.hero_talent_nodes ?? []) ids.add(node.id);
  }
  return ids;
}

/**
 * The talent-tree response carries every hero tree of the class (e.g.
 * all three priest trees for Shadow); the spec response names the two
 * the spec can pick. Without the spec list, nothing to filter by.
 */
export function specHeroTrees(
  treeHeroTrees: HeroTalentTree[] | undefined,
  specHeroTreeRefs: Array<{ id: number }> | undefined,
): HeroTalentTree[] | undefined {
  if (!treeHeroTrees || !specHeroTreeRefs) return treeHeroTrees;
  const ids = new Set(specHeroTreeRefs.map((h) => h.id));
  return treeHeroTrees.filter((h) => ids.has(h.id));
}

export function withoutNodes(
  nodes: TalentNode[] | undefined,
  exclude: Set<number>,
): TalentNode[] | undefined {
  return nodes?.filter((n) => !exclude.has(n.id));
}

function parseTalentTreeIdFromHref(
  href: string | undefined,
): number | undefined {
  if (!href) return undefined;
  const match = /\/talent-tree\/(\d+)/.exec(href);
  if (!match) return undefined;
  return Number(match[1]);
}

interface NodeWalkContext {
  className: string;
  specName: string;
  sourceType: SourceType;
  heroTree?: string;
}

function walkNodes(
  catalog: Map<number, SpellRef>,
  talents: Map<number, TalentRef>,
  nodes: TalentNode[] | undefined,
  ctx: NodeWalkContext,
): void {
  if (!nodes) {
    console.warn(
      `[walk-catalog] missing ${ctx.sourceType} nodes for ${ctx.specName} ${ctx.className}`,
    );
    return;
  }
  for (const node of nodes) {
    for (const rank of node.ranks ?? []) {
      const tooltips: TalentTooltipEntry[] = [];
      if (rank.tooltip) tooltips.push(rank.tooltip);
      if (rank.choice_of_tooltips) tooltips.push(...rank.choice_of_tooltips);
      for (const t of tooltips) {
        const spell = t.spell_tooltip?.spell;
        if (!spell) continue;
        registerSpell(catalog, {
          spellId: spell.id,
          spellName: spell.name,
          className: ctx.className,
          specs: [ctx.specName],
          sourceType: ctx.sourceType,
          ...(ctx.heroTree !== undefined ? { heroTree: ctx.heroTree } : {}),
          ...(t.spell_tooltip.description !== undefined
            ? { description: t.spell_tooltip.description }
            : {}),
          ...(t.spell_tooltip.cast_time !== undefined
            ? { castTime: t.spell_tooltip.cast_time }
            : {}),
          ...(t.spell_tooltip.range !== undefined
            ? { range: t.spell_tooltip.range }
            : {}),
          ...(t.spell_tooltip.cooldown !== undefined
            ? { cooldown: t.spell_tooltip.cooldown }
            : {}),
          ...(t.spell_tooltip.power_cost !== undefined
            ? { powerCost: t.spell_tooltip.power_cost }
            : {}),
        });
        if (t.talent?.id !== undefined && t.talent.name) {
          registerTalent(talents, {
            talentId: t.talent.id,
            talentName: t.talent.name,
            className: ctx.className,
            specs: [ctx.specName],
            tree: ctx.sourceType,
            ...(ctx.heroTree !== undefined ? { heroTree: ctx.heroTree } : {}),
            nodeId: node.id,
            spellId: spell.id,
          });
        }
      }
    }
  }
}

function walkHeroTrees(
  catalog: Map<number, SpellRef>,
  talents: Map<number, TalentRef>,
  heroTrees: HeroTalentTree[] | undefined,
  className: string,
  specName: string,
): void {
  if (!heroTrees) return;
  for (const hero of heroTrees) {
    const heroTreeKey = hero.name.toLowerCase().replace(/\s+/g, '-');
    walkNodes(catalog, talents, hero.hero_talent_nodes, {
      className,
      specName,
      sourceType: 'hero_talent',
      heroTree: heroTreeKey,
    });
  }
}

const SOURCE_TYPE_PRIORITY: Record<SourceType, number> = {
  class_baseline: 0,
  spec_baseline: 1,
  class_talent: 2,
  spec_talent: 3,
  hero_talent: 4,
};

/**
 * Idempotent insert into the talent map. Multi-rank talents fire
 * walkNodes once per rank — we keep the first occurrence and merge
 * specs across spec-walks of the same class. A hero-tree sighting
 * always wins over a class/spec one, so a node that one spec's tree
 * lists outside its hero trees still ends up tagged with its hero tree.
 */
export function registerTalent(
  talents: Map<number, TalentRef>,
  ref: TalentRef,
): void {
  const existing = talents.get(ref.talentId);
  if (!existing) {
    talents.set(ref.talentId, ref);
    return;
  }
  const mergedSpecs = Array.from(new Set([...existing.specs, ...ref.specs]));
  const base =
    ref.tree === 'hero_talent' && existing.tree !== 'hero_talent'
      ? ref
      : existing;
  talents.set(ref.talentId, { ...base, specs: mergedSpecs });
}

/**
 * Idempotent insert into the catalog. Exported so the overrides pass
 * can register spells it fetches while preserving the talent walk's
 * source-type priority + spec-merge semantics.
 */
export function registerSpell(
  catalog: Map<number, SpellRef>,
  ref: SpellRef,
): void {
  const existing = catalog.get(ref.spellId);
  if (!existing) {
    catalog.set(ref.spellId, ref);
    return;
  }
  const mergedSpecs = Array.from(new Set([...existing.specs, ...ref.specs]));
  const sourceType =
    SOURCE_TYPE_PRIORITY[existing.sourceType] <=
    SOURCE_TYPE_PRIORITY[ref.sourceType]
      ? existing.sourceType
      : ref.sourceType;
  const heroTree = existing.heroTree ?? ref.heroTree;
  const merged: SpellRef = {
    spellId: existing.spellId,
    spellName: existing.spellName,
    className: existing.className,
    specs: mergedSpecs,
    sourceType,
    ...(heroTree !== undefined ? { heroTree } : {}),
    ...((existing.description ?? ref.description)
      ? { description: existing.description ?? ref.description }
      : {}),
    ...((existing.castTime ?? ref.castTime)
      ? { castTime: existing.castTime ?? ref.castTime }
      : {}),
    ...((existing.range ?? ref.range)
      ? { range: existing.range ?? ref.range }
      : {}),
    ...((existing.cooldown ?? ref.cooldown)
      ? { cooldown: existing.cooldown ?? ref.cooldown }
      : {}),
    ...((existing.powerCost ?? ref.powerCost)
      ? { powerCost: existing.powerCost ?? ref.powerCost }
      : {}),
  };
  catalog.set(ref.spellId, merged);
}
