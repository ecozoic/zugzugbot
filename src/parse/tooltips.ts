import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Ability and talent tooltips from the Blizzard ability sync
 * (`kb/wow/_abilities/*.md`, plan 5a): definitive game text the analysis
 * may quote (plan 2.14). Read from disk, no API calls.
 */
export interface AbilityTooltip {
  spellId: number;
  name: string;
  /** As in the files: lowercase, "death knight". */
  className: string;
  /** Tooltip text, the H1 removed. */
  text: string;
  /** Base tooltip cooldown ("2 min cooldown"), before talents; null when none. */
  cooldown: string | null;
  heroTree: string | null;
}

export interface TooltipIndex {
  byId: Map<number, AbilityTooltip>;
  /** `classKey(class):nameKey(name)` → tooltip (first file wins). */
  byClassName: Map<string, AbilityTooltip>;
  /** Tooltips per class key, for "which talents mention X". */
  byClass: Map<string, AbilityTooltip[]>;
}

export const ABILITIES_DIR = 'kb/wow/_abilities';

export function classKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z]/g, '');
}

export function nameKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function unquote(raw: string): string | null {
  const v = raw.trim();
  if (v === '~' || v === '') return null;
  return v.startsWith('"') ? (JSON.parse(v) as string) : v;
}

/** One ability file → tooltip; null when the file isn't one. */
export function parseAbilityFile(content: string): AbilityTooltip | null {
  const text = content.replace(/\r\n?/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!m) return null;
  const fm = new Map<string, string>();
  for (const line of m[1]!.split('\n')) {
    const i = line.indexOf(': ');
    if (i > 0) fm.set(line.slice(0, i), line.slice(i + 2));
  }
  const id = Number(fm.get('spell_id'));
  const name = unquote(fm.get('spell_name') ?? '');
  const className = unquote(fm.get('class') ?? '');
  if (!Number.isFinite(id) || !name || !className) return null;
  const body = m[2]!
    .trim()
    .replace(/^# .*\n*/, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
  return {
    spellId: id,
    name,
    className,
    text: body,
    cooldown: unquote(fm.get('cooldown') ?? ''),
    heroTree: unquote(fm.get('hero_tree') ?? ''),
  };
}

export function buildTooltipIndex(tooltips: AbilityTooltip[]): TooltipIndex {
  const byId = new Map<number, AbilityTooltip>();
  const byClassName = new Map<string, AbilityTooltip>();
  const byClass = new Map<string, AbilityTooltip[]>();
  for (const t of tooltips) {
    byId.set(t.spellId, t);
    const ck = classKey(t.className);
    const key = `${ck}:${nameKey(t.name)}`;
    if (!byClassName.has(key)) byClassName.set(key, t);
    byClass.set(ck, [...(byClass.get(ck) ?? []), t]);
  }
  return { byId, byClassName, byClass };
}

export async function loadTooltipIndex(
  dir: string = ABILITIES_DIR,
): Promise<TooltipIndex> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.md')).sort();
  const tooltips: AbilityTooltip[] = [];
  for (const f of files) {
    const t = parseAbilityFile(await readFile(join(dir, f), 'utf-8'));
    if (t) tooltips.push(t);
  }
  return buildTooltipIndex(tooltips);
}

/** A class's tooltip for a spell or talent name. */
export function tooltipFor(
  index: TooltipIndex,
  classSlug: string,
  name: string,
): AbilityTooltip | undefined {
  return index.byClassName.get(`${classKey(classSlug)}:${nameKey(name)}`);
}
