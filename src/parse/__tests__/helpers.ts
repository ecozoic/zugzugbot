import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  loadTalentIndex,
  type TalentIndex,
} from '../../sync/wcl/talent-index.js';
import type { ParseProfile, ParseRef, RawParseData } from '../profile.js';

export interface Fixture {
  ref: ParseRef;
  raw: RawParseData;
}

export function loadFixture(name: string): Fixture {
  const url = new URL(`./fixtures/${name}`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf-8')) as Fixture;
}

export function realTalentIndex(): Promise<TalentIndex> {
  return loadTalentIndex(
    fileURLToPath(
      new URL('../../../data/blizz/talent-index.json', import.meta.url),
    ),
  );
}

export interface FakeAbility {
  name: string;
  id?: number;
  castTimesMs?: number[];
  amount?: number;
  icon?: string;
}

/** Minimal profile for unit tests; abilities' casts/cpm/share derive from inputs. */
export function fakeProfile(
  overrides: Partial<Omit<ParseProfile, 'abilities'>> & {
    abilities?: FakeAbility[];
  } = {},
): ParseProfile {
  const durationMs = overrides.durationMs ?? 300_000;
  const minutes = durationMs / 60_000;
  const abilities = (overrides.abilities ?? []).map((a, i) => {
    const castTimesMs = a.castTimesMs ?? [];
    return {
      id: a.id ?? i + 1,
      name: a.name,
      casts: castTimesMs.length,
      cpm: castTimesMs.length / minutes,
      amount: a.amount ?? 0,
      sharePct: 0,
      castTimesMs,
      ...(a.icon ? { icon: a.icon } : {}),
    };
  });
  const total = abilities.reduce((s, a) => s + a.amount, 0);
  for (const a of abilities)
    a.sharePct = total > 0 ? (a.amount / total) * 100 : 0;
  return {
    player: 'x',
    reportCode: 'r',
    fightId: 1,
    amount: total / (durationMs / 1000),
    activeTimePct: 95,
    cpm: abilities.reduce((s, a) => s + a.casts, 0) / minutes,
    cooldowns: [],
    buffUptimes: [],
    deaths: [],
    heroTree: null,
    ...overrides,
    durationMs,
    abilities,
  };
}
