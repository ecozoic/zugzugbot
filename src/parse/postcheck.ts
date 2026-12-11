/**
 * Cheap checks of the model's summary against the data it was given
 * (plan 2.6). They warn, never block: a miss is a hint to read the
 * summary, not proof of an error.
 */

export interface PostCheckWarning {
  kind: 'number' | 'reversed-pair' | 'general-knowledge';
  message: string;
}

/**
 * A number as quoted in prose: `22k`, `9.9k`, `12,373`, `79.1%`,
 * `0.4`, `5:30`. Small whole numbers (counts like "3/3", "top 3")
 * and years are too common to check.
 */
interface Quoted {
  text: string;
  /** Candidate values it may stand for. */
  match: (n: number) => boolean;
  clock?: string;
}

// Clock times first, so "4:10" isn't read as "4" and "10".
const NUMBER_RE =
  /(?<![\w:])(?<clock>\d{1,2}:\d{2})(?![\w:])|(?<![\w.:])(?<num>\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(?<suf>\s?[kK]|%)?(?![\w:])/g;

function parseQuoted(text: string): Quoted[] {
  const out: Quoted[] = [];
  for (const m of text.matchAll(NUMBER_RE)) {
    const clock = m.groups?.clock;
    if (clock) {
      out.push({ text: clock, match: () => false, clock });
      continue;
    }
    const raw = m.groups!.num!;
    const suffix = (m.groups?.suf ?? '').trim().toLowerCase();
    const value = Number(raw.replace(/,/g, ''));
    if (!Number.isFinite(value)) continue;
    if (suffix === 'k') {
      // "22k" is anything that rounds to it at its own precision.
      const decimals = raw.includes('.') ? raw.split('.')[1]!.length : 0;
      const step = 1000 / 10 ** decimals;
      out.push({
        text: m[0],
        match: (n) => Math.abs(n - value * 1000) <= step / 2 + 1e-9,
      });
      continue;
    }
    if (suffix !== '%' && Number.isInteger(value) && value <= 10) continue;
    const decimals = raw.includes('.') ? raw.split('.')[1]!.length : 0;
    const half = 0.5 / 10 ** decimals;
    out.push({
      text: m[0],
      match: (n) => Math.abs(n - value) <= half + 1e-9,
    });
  }
  return out;
}

/** Every number written in the data (tables and context), as values. */
function dataNumbers(data: string): { values: number[]; clocks: Set<string> } {
  const values: number[] = [];
  const clocks = new Set<string>();
  for (const m of data.matchAll(NUMBER_RE)) {
    if (m.groups?.clock) {
      clocks.add(m.groups.clock);
      continue;
    }
    const v = Number(m.groups!.num!.replace(/,/g, ''));
    if (Number.isFinite(v)) {
      values.push(v);
      // A delta is often quoted without its sign or as a difference.
      values.push(Math.abs(v));
    }
  }
  return { values, clocks };
}

/** Numbers quoted in `summary` that appear nowhere in `data`. */
export function unmatchedNumbers(summary: string, data: string): string[] {
  const { values, clocks } = dataNumbers(data);
  const out: string[] = [];
  for (const q of parseQuoted(summary)) {
    const found = q.clock ? clocks.has(q.clock) : values.some(q.match);
    if (!found) out.push(q.text.trim());
  }
  return [...new Set(out)];
}

const PAIR_RE =
  /((?:\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(?:\s?[kK]|%)?)\s+vs\.?\s+(?:the\s+)?(?:median\s+|set median\s+)?((?:\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(?:\s?[kK]|%)?)/g;

/**
 * "A vs B" pairs whose two numbers sit on one data line in the opposite
 * order, and never in the quoted order: likely swapped sides (Celna's
 * summary said Shadow Word: Pain did "22k vs 9.9k", the table row reads
 * you 9,914, median 22,287). Lines are table rows and context lines,
 * which always put the player first.
 */
export function reversedPairs(summary: string, data: string): string[] {
  const lines = data.split('\n');
  const out: string[] = [];
  for (const m of summary.matchAll(PAIR_RE)) {
    const [a] = parseQuoted(m[1]!);
    const [b] = parseQuoted(m[2]!);
    if (!a || !b || a.clock || b.clock) continue;
    let sameOrder = false;
    let swapped = false;
    for (const line of lines) {
      const nums: number[] = [];
      for (const d of line.matchAll(NUMBER_RE)) {
        const num = d.groups?.num;
        if (num) nums.push(Number(num.replace(/,/g, '')));
      }
      const ia = nums.findIndex(a.match);
      const ib = nums.findIndex(b.match);
      if (ia < 0 || ib < 0 || ia === ib) continue;
      if (ia < ib) sameOrder = true;
      else swapped = true;
    }
    if (swapped && !sameOrder) out.push(m[0]);
  }
  return out;
}

/** Phrases that signal training-data knowledge rather than the logs. */
export const GENERAL_KNOWLEDGE_PHRASES = [
  'typically',
  'generally',
  'usually',
  'in midnight',
  'is known to',
  'on cooldown',
  'fixed cooldown',
];

export function generalKnowledgePhrases(text: string): string[] {
  const lower = text.toLowerCase();
  return GENERAL_KNOWLEDGE_PHRASES.filter((p) =>
    new RegExp(`\\b${p.replace(/ /g, '\\s+')}\\b`).test(lower),
  );
}

/**
 * Runs all checks. `summary` is the Discord summary, `fullText` the whole
 * model output (for the phrase check), `data` the user message the model
 * saw (context + tables).
 */
export function postCheck(
  summary: string,
  fullText: string,
  data: string,
): PostCheckWarning[] {
  const out: PostCheckWarning[] = [];
  const missing = unmatchedNumbers(summary, data);
  if (missing.length > 0) {
    out.push({
      kind: 'number',
      message: `summary numbers not found in the tables: ${missing.join(', ')}`,
    });
  }
  for (const pair of reversedPairs(summary, data)) {
    out.push({
      kind: 'reversed-pair',
      message: `"${pair}" looks reversed: the tables give these the other way round (you first)`,
    });
  }
  const phrases = generalKnowledgePhrases(fullText);
  if (phrases.length > 0) {
    out.push({
      kind: 'general-knowledge',
      message: `possible general-knowledge claims (${phrases.map((p) => `"${p}"`).join(', ')}): check they come from the data`,
    });
  }
  return out;
}
