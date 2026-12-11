import { describe, expect, it } from 'vitest';
import type {
  PlayerDetail,
  ReportActor,
  ReportFight,
} from '../../apis/warcraftlogs/index.js';
import {
  clampTop,
  findPlayer,
  findRankedActor,
  flattenPlayerDetails,
  isAnonymizedReport,
  itemLevelBracket,
  resolveSpec,
  selectFight,
} from '../resolve.js';

// Trimmed from report VwnQy1WM7pAbKzg4.
const fights: ReportFight[] = [
  {
    id: 1,
    encounterID: 3470,
    difficulty: 4,
    kill: true,
    startTime: 45458,
    endTime: 375233,
    name: "Nek'zali the Soulcoiler",
  },
  {
    id: 2,
    encounterID: 0,
    difficulty: null,
    kill: null,
    startTime: 375238,
    endTime: 375239,
    name: "Nek'zali the Soulcoiler",
  },
  {
    id: 7,
    encounterID: 3429,
    difficulty: 4,
    kill: true,
    startTime: 994819,
    endTime: 1478749,
    name: 'The Coiled Altar',
  },
  {
    id: 8,
    encounterID: 3492,
    difficulty: 4,
    kill: false,
    startTime: 2279601,
    endTime: 2534389,
    name: "Ula'tek",
  },
];

const celna: PlayerDetail = {
  name: 'Celna',
  id: 10,
  type: 'Priest',
  server: 'Silvermoon',
  specs: [{ spec: 'Shadow', count: 1 }],
  minItemLevel: 335,
  maxItemLevel: 335,
};

describe('selectFight', () => {
  it('picks the given fight', () => {
    expect(selectFight(fights, 1)).toEqual({ fight: fights[0], warnings: [] });
  });

  it("'last' picks the last boss kill, skipping wipes", () => {
    expect(selectFight(fights, 'last').fight.id).toBe(7);
  });

  it('throws when there are no kills', () => {
    expect(() => selectFight([fights[3]!], 'last')).toThrow(/no boss kills/);
  });

  it('rejects trash fights', () => {
    expect(() => selectFight(fights, 2)).toThrow(/trash/);
    expect(() => selectFight(fights, 2)).toThrow(
      expect.objectContaining({ kind: 'trash-fight' }),
    );
  });

  it('allows wipes with a warning', () => {
    const out = selectFight(fights, 8);
    expect(out.fight.id).toBe(8);
    expect(out.warnings[0]).toMatch(/wipe/);
  });

  it('lists fight ids when the fight is missing', () => {
    expect(() => selectFight(fights, 99)).toThrow(/1, 2, 7, 8/);
  });
});

describe('findPlayer', () => {
  const players = flattenPlayerDetails({
    dps: [celna],
    healers: [{ ...celna, name: 'Jameswarren', id: 9 }],
  });

  it('matches case-insensitively', () => {
    expect(findPlayer(players, 'cElNa ').id).toBe(10);
  });

  it('lists the fight players when not found', () => {
    expect(() => findPlayer(players, 'Nobody')).toThrow(
      /Players: Celna, Jameswarren/,
    );
    expect(() => findPlayer(players, 'Nobody')).toThrow(
      expect.objectContaining({
        kind: 'player-not-found',
        players: ['Celna', 'Jameswarren'],
      }),
    );
  });

  // Same report: the rogue is "Razukó"; typing "Razuko" used to fail.
  it('falls back to an accent-insensitive match', () => {
    const withAccent = [
      ...players,
      { ...celna, name: 'Razukó', id: 11, type: 'Rogue' },
    ];
    expect(findPlayer(withAccent, 'Razuko').id).toBe(11);
    expect(findPlayer(withAccent, 'razukó').id).toBe(11);
  });

  it('prefers the exact name and refuses an ambiguous accent fold', () => {
    const both = [
      { ...celna, name: 'Razuko', id: 20 },
      { ...celna, name: 'Razukó', id: 21 },
    ];
    expect(findPlayer(both, 'Razuko').id).toBe(20);
    expect(findPlayer(both, 'Razukó').id).toBe(21);
    expect(() => findPlayer(both, 'RAZUKÒ')).toThrow(/not in this fight/);
  });
});

describe('resolveSpec', () => {
  it('maps class + most-seen spec to a SpecEntry', () => {
    expect(resolveSpec(celna)).toMatchObject({
      className: 'Priest',
      specName: 'Shadow',
      metric: 'dps',
    });
    const switched = {
      ...celna,
      specs: [
        { spec: 'Holy', count: 1 },
        { spec: 'Discipline', count: 3 },
      ],
    };
    expect(resolveSpec(switched)).toMatchObject({
      specName: 'Discipline',
      metric: 'hps',
    });
  });

  it('throws on an unknown class/spec', () => {
    expect(() => resolveSpec({ ...celna, specs: [] })).toThrow(/Priest\/\?/);
  });
});

describe('itemLevelBracket', () => {
  const brackets = { min: 272, max: 344, bucket: 3, type: 'Item Level' };

  it('matches WCL buckets (bracket 3 = ilvl 278-280)', () => {
    expect(itemLevelBracket(brackets, 278)).toBe(3);
    expect(itemLevelBracket(brackets, 280.9)).toBe(3);
    expect(itemLevelBracket(brackets, 281)).toBe(4);
    expect(itemLevelBracket(brackets, 335.6)).toBe(22);
  });

  it('clamps to the zone range', () => {
    expect(itemLevelBracket(brackets, 200)).toBe(1);
    expect(itemLevelBracket(brackets, 400)).toBe(25);
  });
});

describe('findRankedActor', () => {
  const fight: ReportFight = { ...fights[0]!, friendlyPlayers: [10, 20] };
  const actors: ReportActor[] = [
    { id: 10, name: 'Zurato', server: 'TwistingNether', subType: 'Priest' },
    { id: 30, name: 'Zurato', server: 'Silvermoon', subType: 'Unknown' },
    { id: 20, name: 'Other', server: 'Silvermoon', subType: 'Mage' },
  ];

  it('prefers the actor that was in the fight', () => {
    const out = findRankedActor(actors, fight, {
      name: 'zurato',
      server: { name: 'Silvermoon', region: 'EU' },
    });
    expect(out?.id).toBe(10);
  });

  it('breaks ties by server, ignoring spaces', () => {
    const both = { ...fight, friendlyPlayers: [10, 30] };
    const out = findRankedActor(actors, both, {
      name: 'Zurato',
      server: { name: 'Twisting Nether', region: 'EU' },
    });
    expect(out?.id).toBe(10);
  });

  it('returns null when the name is absent', () => {
    expect(findRankedActor(actors, fight, { name: 'Ghost' })).toBeNull();
  });
});

describe('clampTop', () => {
  it('clamps to 5..25', () => {
    expect(clampTop(1)).toBe(5);
    expect(clampTop(10)).toBe(10);
    expect(clampTop(100)).toBe(25);
  });
});

describe('isAnonymizedReport', () => {
  it('recognises the a: prefix of anonymized ranking rows', () => {
    expect(isAnonymizedReport('a:P4D1xYq8jtdCJGWc')).toBe(true);
    expect(isAnonymizedReport('VwnQy1WM7pAbKzg4')).toBe(false);
  });
});
