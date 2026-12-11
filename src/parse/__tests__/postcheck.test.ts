import { describe, expect, it } from 'vitest';
import {
  generalKnowledgePhrases,
  postCheck,
  reversedPairs,
  unmatchedNumbers,
} from '../postcheck.js';

// Celna's earlier Opus summary line and the table row it quoted
// (VwnQy1WM7pAbKzg4#1): the summary swapped the two DPS numbers.
const ROW =
  '| Shadow Word: Pain | 0.4 | 1.3 | 6.3% | 9.8% | 9,914 | 22,287 | 12,373 |  |';
const KILL =
  '**Kill time** (a separate factor, not your execution): you 5:30 vs set median 3:34 (+54.3%).';
const DATA = [KILL, ROW].join('\n');

describe('reversedPairs', () => {
  it("flags Celna's swapped Shadow Word: Pain pair", () => {
    expect(
      reversedPairs(
        '- [execution] Shadow Word: Pain is 0.4 vs 1.3 CPM and 6.3% vs 9.8% share (~12.4k est.), with 22k vs 9.9k DPS from it.',
        DATA,
      ),
    ).toEqual(['22k vs 9.9k']);
  });

  it('accepts pairs in the table order', () => {
    expect(
      reversedPairs('Shadow Word: Pain 9.9k vs median 22k DPS', DATA),
    ).toEqual([]);
    expect(reversedPairs('0.4 vs 1.3 CPM', DATA)).toEqual([]);
  });
});

describe('unmatchedNumbers', () => {
  it('matches rounded, k-suffixed, percent and clock forms', () => {
    expect(
      unmatchedNumbers(
        'Kill took 5:30 vs 3:34 (+54.3%); ~12.4k est.; 22k; 9,914; 6.3%',
        DATA,
      ),
    ).toEqual([]);
  });

  it('reports numbers the tables never show, but skips small counts', () => {
    expect(
      unmatchedNumbers('about 35k lost over 3 causes, 4:10 kill', DATA),
    ).toEqual(['35k', '4:10']);
  });
});

describe('generalKnowledgePhrases', () => {
  it("catches hedges and Crescendo's fixed-cooldown claim", () => {
    expect(
      generalKnowledgePhrases(
        'Frozen Orb is a fixed cooldown: send it on cooldown. Consumables are typically worth several percent.',
      ),
    ).toEqual(['typically', 'on cooldown', 'fixed cooldown']);
    expect(generalKnowledgePhrases('Shadow Word: Pain uptime 79.1%')).toEqual(
      [],
    );
  });
});

describe('postCheck', () => {
  it('collects all warnings', () => {
    const w = postCheck('22k vs 9.9k, 35k', 'generally fine', DATA);
    expect(w.map((x) => x.kind)).toEqual([
      'number',
      'reversed-pair',
      'general-knowledge',
    ]);
  });
});
