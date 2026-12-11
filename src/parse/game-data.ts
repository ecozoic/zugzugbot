import type { ComparisonResult } from './compare.js';
import { mentions, type ItemCatalog } from './items.js';
import type { ParseProfile } from './profile.js';
import {
  classKey,
  tooltipFor,
  type AbilityTooltip,
  type TooltipIndex,
} from './tooltips.js';

/**
 * Definitive game text for the analysis (plan 2.14): only what bears on
 * this comparison, so the prompt stays small. Pure; the CLI loads the
 * tooltips, item data and spell tooltips and passes them in.
 */
export interface SpellInfo {
  id: number;
  name: string;
  description: string;
}

export type GameDataGroup = 'talent' | 'ability' | 'aura' | 'item' | 'set';

export interface GameDataEntry {
  group: GameDataGroup;
  name: string;
  /** Why it is here, in the comparison's terms ("you don't run it; 100% of tops do"). */
  why: string;
  /** Where the text comes from. */
  source: 'tooltip' | 'spell' | 'item' | 'item-set' | 'none';
  text: string;
}

/**
 * Build-choice-first framing (plan 2.14). When the target's non-hero
 * talents differ from the tops' majority on at least
 * BUILD_HEAVY_SHARE_PCT of the talents the target runs, the per-spell
 * gaps tied to those talents are a build choice first: Ee (Mistweaver)
 * differs on 16 of 62 (Ancient Teachings 43% of her healing, no Vivify)
 * and her analysis had read them as execution. On the 14 Heroic
 * Nek'zali players the share splits cleanly: 11 at 0–16%, then Ee 26%,
 * Celna 28%, Jameswarren 37%; 20% sits in the gap.
 */
export const BUILD_HEAVY_SHARE_PCT = 20;

export interface BuildFraming {
  /** Non-hero talents the target lacks (≥ 60% of tops run) plus ones it runs that ≤ 40% do. */
  differing: number;
  /** Non-hero talents the target runs. */
  total: number;
  sharePct: number;
  heavy: boolean;
  /** Ability rows named after a differing talent, or named in its tooltip. */
  linked: Array<{ name: string; talents: string[] }>;
}

export interface GameDataSection {
  entries: GameDataEntry[];
  build: BuildFraming | null;
}

export interface GameDataInput {
  result: ComparisonResult;
  classSlug: string;
  target: ParseProfile;
  tops: ParseProfile[];
  tooltips: TooltipIndex;
  items: ItemCatalog | null;
  /** Blizzard spell tooltips for unexplained auras (see `unexplainedAuras`). */
  spells: Map<number, SpellInfo | null>;
}

export const MAX_TEXT_CHARS = 360;
const MAX_TALENTS = 8;
const MAX_TALENTS_HEAVY = 16;
const MAX_ABILITIES = 8;
const MAX_AURAS = 6;
const MAX_MENTIONS_PER_AURA = 3;
const MAX_ITEMS = 8;
/** An unexplained aura must be at least this far from the median to get text. */
export const AURA_GAP_PP = 10;
/** Share-of-output difference that makes an unflagged ability row "differ". */
const LINKED_SHARE_PP = 3;

export function truncate(text: string, max = MAX_TEXT_CHARS): string {
  const t = text.replace(/\s*\n\s*/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

export interface UnexplainedAura {
  name: string;
  id: number | null;
  kind: 'buff' | 'debuff';
  targetPct: number;
  medianPct: number;
}

/**
 * Procs and passives no item or class talent explains, far enough from
 * the median to matter (Fury of the Dead 0% vs 100%, Slice and Dice 0%
 * vs 97% for Biqqi). Biggest gap first. Their ids are what the CLI looks
 * up on the Blizzard spell endpoint.
 */
export function unexplainedAuras(r: ComparisonResult): UnexplainedAura[] {
  const out: UnexplainedAura[] = [];
  for (const b of r.procBuffs) {
    if (b.source !== 'other') continue;
    if (Math.abs(b.medianUptimePct - b.targetUptimePct) < AURA_GAP_PP) continue;
    out.push({
      name: b.name,
      id: b.id ?? null,
      kind: 'buff',
      targetPct: b.targetUptimePct,
      medianPct: b.medianUptimePct,
    });
  }
  if (r.debuffs.available) {
    for (const d of r.debuffs.procs) {
      if (d.source !== 'other') continue;
      if (Math.abs(d.medianAllPct - d.targetAllPct) < AURA_GAP_PP) continue;
      out.push({
        name: d.name,
        id: d.id ?? null,
        kind: 'debuff',
        targetPct: d.targetAllPct,
        medianPct: d.medianAllPct,
      });
    }
  }
  return out
    .sort(
      (a, b) =>
        Math.abs(b.medianPct - b.targetPct) -
          Math.abs(a.medianPct - a.targetPct) || a.name.localeCompare(b.name),
    )
    .slice(0, MAX_AURAS);
}

function differingTalents(
  r: ComparisonResult,
): Array<{ name: string; why: string }> {
  const t = r.talents;
  return [
    ...t.missing.map((d) => ({
      name: d.name,
      why: `you don't run it; ${Math.round(d.topsPct)}% of tops do`,
    })),
    ...t.extra.map((d) => ({
      name: d.name,
      why: `you run it; ${Math.round(d.topsPct)}% of tops do`,
    })),
  ];
}

export function buildFraming(
  r: ComparisonResult,
  classSlug: string,
  tooltips: TooltipIndex,
): BuildFraming | null {
  const total = r.talents.targetNonHero;
  if (total === null || total === 0 || r.talents.sampleSize === 0) return null;
  const diffs = differingTalents(r);
  const differing = diffs.length;
  const sharePct = (differing / total) * 100;
  const texts = diffs.map((d) => ({
    name: d.name,
    text: tooltipFor(tooltips, classSlug, d.name)?.text ?? '',
  }));
  const linked: BuildFraming['linked'] = [];
  for (const a of r.abilities) {
    const differs =
      a.flag !== undefined ||
      (a.estLoss ?? 0) > 0 ||
      Math.abs(a.targetSharePct - a.medianSharePct) >= LINKED_SHARE_PP;
    if (!differs) continue;
    const talents = texts
      .filter((t) => t.name === a.name || mentions(t.text, a.name))
      .map((t) => t.name);
    if (talents.length > 0) linked.push({ name: a.name, talents });
  }
  for (const u of r.talents.untalentedAbilities) {
    if (!linked.some((l) => l.name === u.name)) {
      linked.push({ name: u.name, talents: [u.name] });
    }
  }
  return {
    differing,
    total,
    sharePct,
    heavy: sharePct >= BUILD_HEAVY_SHARE_PCT,
    linked,
  };
}

function tooltipEntry(
  group: GameDataGroup,
  name: string,
  why: string,
  t: AbilityTooltip | undefined,
): GameDataEntry | null {
  if (!t) return null;
  const cd = t.cooldown
    ? `; tooltip cooldown ${t.cooldown}, before talents`
    : '';
  return {
    group,
    name,
    why: why + cd,
    source: 'tooltip',
    text: truncate(t.text),
  };
}

/** Names of abilities, cooldowns, buffs and debuffs the comparison flags. */
function flaggedAbilityNames(r: ComparisonResult): string[] {
  const names: string[] = [];
  const add = (n: string) => {
    if (!names.includes(n)) names.push(n);
  };
  [...r.abilities]
    .filter((a) => (a.estLoss ?? 0) > 0)
    .sort((a, b) => (b.estLoss ?? 0) - (a.estLoss ?? 0))
    .slice(0, 5)
    .forEach((a) => add(a.name));
  for (const c of r.cooldowns.offensive) {
    if (c.missedUses > 0) add(c.name);
  }
  for (const b of r.buffs) if (b.flagged) add(b.name);
  for (const d of r.debuffs.rows) if (d.flagged) add(d.name);
  return names;
}

function talentRunners(
  name: string,
  target: ParseProfile,
  tops: ParseProfile[],
): { you: boolean; tops: number } {
  const runs = (p: ParseProfile) =>
    (p.talents ?? []).some((t) => t.name === name);
  return { you: runs(target), tops: tops.filter(runs).length };
}

function itemText(
  catalog: ItemCatalog,
  id: number,
): { name: string; text: string } | null {
  const item = catalog.items.get(id);
  if (!item || item.effects.length === 0) return null;
  return {
    name: item.name,
    text: truncate(item.effects.map((e) => e.text).join(' ')),
  };
}

export function selectGameData(input: GameDataInput): GameDataSection {
  const { result: r, classSlug, target, tops, tooltips } = input;
  const entries: GameDataEntry[] = [];
  const has = (group: GameDataGroup, name: string) =>
    entries.some((e) => e.group === group && e.name === name);
  const build = buildFraming(r, classSlug, tooltips);

  // Talents the build differs on, and abilities from talents not taken.
  const talentCap = build?.heavy ? MAX_TALENTS_HEAVY : MAX_TALENTS;
  const talentRows = [
    ...differingTalents(r),
    ...r.talents.untalentedAbilities.map((a) => ({
      name: a.name,
      why: `an ability from a talent you don't have; ${a.usedByTops}/${r.set.size} tops used it`,
    })),
  ];
  for (const d of talentRows) {
    if (entries.filter((e) => e.group === 'talent').length >= talentCap) break;
    if (has('talent', d.name)) continue;
    const e = tooltipEntry(
      'talent',
      d.name,
      d.why,
      tooltipFor(tooltips, classSlug, d.name),
    );
    if (e) entries.push(e);
  }

  // Flagged abilities, cooldowns, buffs and debuffs.
  let abilities = 0;
  for (const name of flaggedAbilityNames(r)) {
    if (abilities >= MAX_ABILITIES) break;
    const e = tooltipEntry(
      'ability',
      name,
      'flagged in the comparison',
      tooltipFor(tooltips, classSlug, name),
    );
    if (e) {
      entries.push(e);
      abilities++;
    }
  }

  // Unexplained procs and passives: Blizzard spell text, else a class
  // tooltip of that name, plus class talents whose text names it.
  const classTips = tooltips.byClass.get(classKey(classSlug)) ?? [];
  for (const a of unexplainedAuras(r)) {
    const spell = a.id !== null ? input.spells.get(a.id) : undefined;
    const tip = tooltipFor(tooltips, classSlug, a.name);
    const why = `${a.kind}, you ${a.targetPct.toFixed(0)}% vs median ${a.medianPct.toFixed(0)}%; no item or class talent of this name`;
    if (spell?.description) {
      entries.push({
        group: 'aura',
        name: a.name,
        why,
        source: 'spell',
        text: truncate(spell.description),
      });
    } else if (tip) {
      entries.push({
        group: 'aura',
        name: a.name,
        why,
        source: 'tooltip',
        text: truncate(tip.text),
      });
    } else {
      entries.push({
        group: 'aura',
        name: a.name,
        why,
        source: 'none',
        text: 'No Blizzard tooltip available for this aura.',
      });
    }
    let shown = 0;
    for (const t of classTips) {
      if (shown >= MAX_MENTIONS_PER_AURA) break;
      if (t.name === a.name || !mentions(t.text, a.name)) continue;
      const runners = talentRunners(t.name, target, tops);
      if (!runners.you && runners.tops === 0) continue;
      if (has('talent', t.name)) continue;
      entries.push({
        group: 'talent',
        name: t.name,
        why: `names ${a.name}; you ${runners.you ? 'run' : "don't run"} it, ${runners.tops}/${tops.length} tops do`,
        source: 'tooltip',
        text: truncate(t.text),
      });
      shown++;
    }
  }

  // Gear differences: items most tops wear and the target doesn't, and
  // items only the target wears, with their effect text.
  if (input.items) {
    const worn = (p: ParseProfile) => new Set((p.gear ?? []).map((g) => g.id));
    const targetIds = worn(target);
    const topCounts = new Map<number, number>();
    for (const p of tops) {
      for (const id of worn(p)) topCounts.set(id, (topCounts.get(id) ?? 0) + 1);
    }
    const candidates: Array<{ id: number; why: string }> = [];
    for (const [id, n] of [...topCounts].sort((a, b) => b[1] - a[1])) {
      if (n >= tops.length / 2 && !targetIds.has(id)) {
        candidates.push({
          id,
          why: `${n}/${tops.length} tops wear it, you don't`,
        });
      }
    }
    for (const id of targetIds) {
      if (!topCounts.has(id)) {
        candidates.push({ id, why: 'you wear it, no top does' });
      }
    }
    let items = 0;
    for (const c of candidates) {
      if (items >= MAX_ITEMS) break;
      const t = itemText(input.items, c.id);
      if (!t || has('item', t.name)) continue;
      entries.push({
        group: 'item',
        name: t.name,
        why: c.why,
        source: 'item',
        text: t.text,
      });
      items++;
    }
  }

  for (const s of r.gear.sets) {
    for (const b of s.bonuses) {
      entries.push({
        group: 'set',
        name: `${s.name} ${b.pieces}pc`,
        why: `you ${b.target ? 'have it' : "don't have it"} (${s.targetPieces} pieces); ${b.tops}/${s.topPieces.length} tops have it${s.textMayBeOtherSpec ? "; this text names nothing in these logs and may be another spec's bonus: don't apply it" : ''}`,
        source: 'item-set',
        text: truncate(b.text),
      });
    }
  }

  return { entries, build };
}

const GROUP_TITLES: Record<GameDataGroup, string> = {
  talent: 'Talents',
  ability: 'Flagged abilities',
  aura: 'Unexplained buffs and debuffs',
  item: 'Items (gear differences)',
  set: 'Set bonuses',
};

export function renderGameData(section: GameDataSection): string {
  const lines = [
    '## Game data (Blizzard tooltips and item text)',
    '',
    'Definitive game text for what this comparison flags: talent and ability tooltips (Blizzard ability sync, current patch, base values before talents and gear), Blizzard spell text for unexplained auras, item "Use:"/"Equip:" text and set bonus text. Anything not here or in the tables is unexplained from the logs.',
  ];
  if (section.entries.length === 0) {
    lines.push('', 'No game data matched this comparison.');
    return lines.join('\n');
  }
  for (const group of Object.keys(GROUP_TITLES) as GameDataGroup[]) {
    const list = section.entries.filter((e) => e.group === group);
    if (list.length === 0) continue;
    lines.push('', `### ${GROUP_TITLES[group]}`, '');
    for (const e of list) {
      lines.push(`- **${e.name}** (${e.why}): ${e.text}`);
    }
  }
  return lines.join('\n');
}

/** One context line for the prompt and the Talents section. */
export function buildFramingLine(b: BuildFraming): string {
  const base = `${b.differing} of the ${b.total} non-hero talents you run differ from the tops' majority (${b.sharePct.toFixed(0)}%; build-heavy at ${BUILD_HEAVY_SHARE_PCT}% or more)`;
  if (!b.heavy) return `Build: ${base}.`;
  const linked =
    b.linked.length > 0
      ? ` Rows tied to those talents (named after one, or named in its tooltip): ${b.linked
          .map((l) => `${l.name} (${l.talents.join(', ')})`)
          .join('; ')}.`
      : '';
  return `Build differs heavily: ${base}. Per-spell gaps on rows tied to differing talents are build choice first, execution second.${linked}`;
}
