import { beforeAll, describe, expect, it } from 'vitest';
import { compare, heroAbilityTrees } from '../compare.js';
import { applyCooldowns, buildProfile, detectCooldowns } from '../profile.js';
import {
  renderReport,
  table,
  treeName,
  type RenderContext,
} from '../render.js';
import { fakeProfile, loadFixture, realTalentIndex } from './helpers.js';

const ctx: RenderContext = {
  className: 'Priest',
  specName: 'Shadow',
  bossName: "Nek'zali the Soulcoiler",
  difficulty: 4,
  kill: true,
  metric: 'dps',
};

function section(md: string, heading: string): string {
  const start = md.indexOf(`## ${heading}`);
  if (start < 0) throw new Error(`no section ${heading}`);
  const next = md.indexOf('\n## ', start + 1);
  return md.slice(start, next < 0 ? undefined : next);
}

describe('renderReport (Celna vs Blevota, mixed)', () => {
  let md: string;

  beforeAll(async () => {
    const index = await realTalentIndex();
    const celnaFx = loadFixture('celna-nekzali-h.json');
    const blevotaFx = loadFixture('blevota-nekzali-h.json');
    const celna = buildProfile(celnaFx.ref, celnaFx.raw, index);
    const blevota = buildProfile(blevotaFx.ref, blevotaFx.raw, index);
    const cds = detectCooldowns([blevota]);
    const result = compare({
      target: applyCooldowns(celna, cds),
      tops: [applyCooldowns(blevota, cds)],
      setKind: 'mixed',
      setNote: 'Only 0 voidweaver parse(s) in the top 50 scanned.',
      scan: {
        pagesScanned: 10,
        pageCap: 10,
        rowsScanned: 1000,
        sameTreeFound: 0,
        keptRanks: [1],
      },
      buildChoice: [
        {
          player: 'Blevota',
          amount: 307_511,
          heroTree: 'archon',
          heroTreeInferred: true,
        },
      ],
      heroAbilityTrees: heroAbilityTrees(index, 'priest'),
    });
    md = renderReport(result, ctx);
  });

  it('renders every section in order', () => {
    const headings = [...md.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
    expect(headings).toEqual([
      'Summary',
      'Build choice (hero tree)',
      'Execution (vs mixed set)',
      'Cooldowns',
      'Defensive and utility casts (listed, not scored)',
      'Consumables',
      'Buffs',
      'Debuffs on enemies (DoT uptime)',
      'Talents (non-hero differences)',
      'Gear / stats',
      'Deaths',
    ]);
    expect(md).toMatch(
      /^# Celna: Shadow Priest, Nek'zali the Soulcoiler \(Heroic, kill\)/,
    );
  });

  it('labels the mixed set and the hero tree', () => {
    expect(md).toContain('Hero tree: **Voidweaver**');
    expect(md).toContain('Execution set: **mixed**');
    expect(md).toContain('> **Warning:** Only 0 voidweaver parse(s)');
  });

  it('shows the hero-tree split and puts Halo under build choice only', () => {
    const build = section(md, 'Build choice');
    expect(build).toContain('Overall top 1: 1/1 Archon.');
    expect(build).toContain('Halo (Archon)');
    expect(build).toContain(
      "1 parse(s) with no hero talent in common with yours are counted as the spec's other tree",
    );
    expect(section(md, 'Execution')).not.toMatch(/\| Halo \|/);
    expect(section(md, 'Cooldowns')).not.toMatch(/Halo/);
  });

  it('reports kill time as its own line in the summary', () => {
    const summary = section(md, 'Summary');
    expect(summary).toContain('**Kill time** (a separate factor');
    expect(summary).toMatch(/\| DPS \| 157,798 \| 307,511 \|/);
  });

  it('shows consumables by slot', () => {
    const c = section(md, 'Consumables');
    expect(c).toMatch(
      /\| Flask \| Flask of the Blood Knights \| 100% \| 100% \| 1\/1 \| {2}\|/,
    );
    expect(c).toMatch(/\| Combat potion \| none \| 0 use\(s\) .*\| missing \|/);
    expect(section(md, 'Buffs')).not.toContain('Flask of the Magisters');
  });

  it('scores offensive cooldowns and lists the rest as defensive/utility casts', () => {
    const cds = section(md, 'Cooldowns');
    expect(cds).toMatch(/\| Voidform \| buff \|/);
    expect(cds).not.toContain('Desperate Prayer');
    expect(section(md, 'Defensive and utility casts')).toMatch(
      /\| Desperate Prayer \| 1 \| 1 \| .* \| cooldown \| 3\.0% \| 3\.5% \|/,
    );
    expect(md).not.toContain('Role: **tank**');
    // A dps spec's frequent self-buff (Power Word: Shield) is a defensive.
    expect(section(md, 'Defensive and utility casts')).not.toContain(
      'maintained',
    );
  });

  it("marks a cooldown's buff instead of flagging it, and leaves defensives out of Buffs", () => {
    const buffs = section(md, 'Buffs');
    expect(buffs).toMatch(
      /\| Voidform \| .* \| cooldown: scored in Cooldowns \|/,
    );
    expect(buffs).not.toContain('Desperate Prayer');
  });
});

describe('renderReport (tank)', () => {
  it('states the role and explains tank cooldown scoring', () => {
    const p = () =>
      fakeProfile({
        abilities: [{ name: 'Heart Strike', castTimesMs: [0], amount: 1e5 }],
      });
    const md = renderReport(
      compare({
        target: p(),
        tops: [p(), p()],
        setKind: 'same-tree',
        scan: {
          pagesScanned: 1,
          pageCap: 10,
          rowsScanned: 100,
          sameTreeFound: 2,
          keptRanks: [1, 2],
        },
        buildChoice: [],
        heroAbilityTrees: {},
        role: 'tank',
      }),
      { ...ctx, className: 'DeathKnight', specName: 'Blood' },
    );
    expect(md).toContain('Role: **tank**. WCL ranks tanks by DPS');
    expect(section(md, 'Cooldowns')).toContain('Tank role:');
  });
});

describe('renderReport (same tree, no data gaps)', () => {
  it('names the same-tree set and handles empty sections', () => {
    const target = fakeProfile({
      heroTree: 'voidweaver',
      abilities: [{ name: 'Nuke', castTimesMs: [0], amount: 100_000 }],
    });
    const tops = [0, 1, 2, 3, 4].map(() =>
      fakeProfile({
        heroTree: 'voidweaver',
        abilities: [{ name: 'Nuke', castTimesMs: [0], amount: 120_000 }],
      }),
    );
    const md = renderReport(
      compare({
        target,
        tops,
        setKind: 'same-tree',
        scan: {
          pagesScanned: 5,
          pageCap: 10,
          rowsScanned: 437,
          sameTreeFound: 5,
          keptRanks: [120, 200, 310, 400, 437],
        },
        buildChoice: [],
        heroAbilityTrees: {},
      }),
      ctx,
    );
    expect(md).toContain(
      'Execution set: **5 Voidweaver parses**, overall ranks 120 to 437 (437 ranked parses on 5 rankings page(s) scanned, cap 10).',
    );
    expect(md).toContain('## Execution (vs Voidweaver parses)');
    expect(md).not.toContain('Small sample');
    expect(section(md, 'Deaths')).toContain('None.');
    expect(section(md, 'Talents')).toContain('Talent data unavailable.');
    expect(section(md, 'Gear')).toContain('Gear data unavailable.');
    expect(section(md, 'Defensive and utility casts')).toContain('None.');
  });
});

describe('renderReport (same tree, small sample)', () => {
  it('shows the small-sample note under the set line', () => {
    const p = () =>
      fakeProfile({
        heroTree: 'voidweaver',
        abilities: [{ name: 'Nuke', castTimesMs: [0], amount: 100_000 }],
      });
    const md = renderReport(
      compare({
        target: p(),
        tops: [p(), p(), p(), p(), p(), p()],
        setKind: 'same-tree',
        setNote:
          'Small sample (6 parses): only 6 voidweaver parses in the top 50 scanned (scan cap 50).',
        scan: {
          pagesScanned: 10,
          pageCap: 10,
          rowsScanned: 1000,
          sameTreeFound: 6,
          keptRanks: [],
        },
        buildChoice: [],
        heroAbilityTrees: {},
      }),
      ctx,
    );
    expect(md).toContain('Execution set: **6 Voidweaver parses**');
    expect(md).toContain('> **Note:** Small sample (6 parses)');
  });
});

describe('renderReport (extra abilities)', () => {
  it('says "no top used it" instead of "only 0/N"', () => {
    // Only the first top got damage from Rare Proc; none had Odd Trinket.
    const tops = [0, 1, 2, 3].map((i) =>
      fakeProfile({
        abilities: [
          { name: 'Nuke', castTimesMs: [0], amount: 100_000 },
          ...(i === 0 ? [{ name: 'Rare Proc', amount: 5_000 }] : []),
        ],
      }),
    );
    const target = fakeProfile({
      abilities: [
        { name: 'Nuke', castTimesMs: [0], amount: 90_000 },
        { name: 'Odd Trinket', amount: 4_000 },
        { name: 'Rare Proc', amount: 1_000 },
      ],
    });
    const md = renderReport(
      compare({
        target,
        tops,
        setKind: 'same-tree',
        scan: {
          pagesScanned: 1,
          pageCap: 10,
          rowsScanned: 4,
          sameTreeFound: 4,
          keptRanks: [1, 2, 3, 4],
        },
        buildChoice: [],
        heroAbilityTrees: {},
      }),
      ctx,
    );
    const exec = section(md, 'Execution');
    expect(exec).toMatch(/\| Odd Trinket \|.*\| no top used it \(0\/4\) \|/);
    expect(exec).toMatch(/\| Rare Proc \|.*\| only 1\/4 tops used it \|/);
  });
});

describe('renderReport (procs and item effects)', () => {
  it('lists procs apart from scored buffs and item damage under gear', () => {
    // Shapes from Syphin's set (VwnQy1WM7pAbKzg4#1).
    const parse = (eyes: number, eruption: number, tyrant: number) =>
      fakeProfile({
        abilities: [
          {
            name: 'Summon Demonic Tyrant',
            castTimesMs: [0],
            amount: 100_000,
          },
          {
            name: 'Void Eruption',
            amount: eruption,
            icon: 'inv_elemental_primal_shadow.jpg',
          },
        ],
        buffUptimes: [
          { id: 1, name: 'Summon Demonic Tyrant', uptimePct: tyrant },
          { id: 2, name: "Mind's Eyes", uptimePct: eyes },
          {
            id: 3,
            name: 'Arcanoweave Insight',
            uptimePct: eyes,
            icon: 'inv_elemental_primal_mana.jpg',
          },
          // A 100% passive that reads 99.99% on the target.
          {
            id: 4,
            name: 'Fury of the Dead',
            uptimePct: eruption > 0 ? 100 : 99.99,
          },
        ],
      });
    const md = renderReport(
      compare({
        target: parse(65, 0, 20),
        tops: [parse(77, 4000, 35), parse(76, 4200, 34)],
        setKind: 'same-tree',
        scan: {
          pagesScanned: 1,
          pageCap: 10,
          rowsScanned: 2,
          sameTreeFound: 2,
          keptRanks: [1, 2],
        },
        buildChoice: [],
        heroAbilityTrees: {},
        classTalents: ["Mind's Eyes"],
      }),
      ctx,
    );
    const buffs = section(md, 'Buffs');
    expect(buffs).toMatch(
      /\| Summon Demonic Tyrant \| 20\.0% \| 34\.5% \|.*\| yes \|/,
    );
    expect(buffs).toContain(
      '### Procs and passives below the median (listed, not scored)',
    );
    expect(buffs).toMatch(
      /\| Mind's Eyes \| talent proc \| 65\.0% \| 76\.5% \|/,
    );
    expect(buffs).not.toContain('Fury of the Dead');
    expect(buffs).not.toContain('Arcanoweave Insight');
    const gear = section(md, 'Gear');
    expect(gear).toContain(
      'Damage from items, embellishments and enchants (gear choice, not execution): Void Eruption (you 0, median 14, 2/2 tops).',
    );
    expect(gear).toContain(
      'Item and embellishment procs (listed, not scored): Arcanoweave Insight (you 65%, median 77%, 2/2 tops).',
    );
    expect(section(md, 'Execution')).not.toContain('Void Eruption');
  });
});

describe('table / treeName', () => {
  it('escapes pipes in cells', () => {
    expect(table(['a', 'b'], [['x|y', 'z']])).toBe(
      '| a | b |\n| --- | --- |\n| x\\|y | z |',
    );
  });

  it('title-cases hero tree slugs', () => {
    expect(treeName('rider-of-the-apocalypse')).toBe('Rider of the Apocalypse');
    expect(treeName(null)).toBe('unknown');
  });
});
