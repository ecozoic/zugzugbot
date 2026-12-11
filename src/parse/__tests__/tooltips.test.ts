import { describe, expect, it } from 'vitest';
import {
  buildTooltipIndex,
  parseAbilityFile,
  tooltipFor,
} from '../tooltips.js';

const FILE = [
  '---',
  'game: wow',
  'kind: ability',
  'spell_id: 10060',
  'spell_name: Power Infusion',
  'spell_name_normalized: power-infusion',
  'class: priest',
  'specs: ["discipline", "holy", "shadow"]',
  'source_type: class_talent',
  'hero_tree: ~',
  'cooldown: "2 min cooldown"',
  '---',
  '',
  '# Power Infusion (Priest)',
  '',
  'Infuses the target with power for 15 sec, increasing haste by 20%.',
  '',
  'Can only be cast on players.',
  '',
].join('\r\n');

describe('parseAbilityFile', () => {
  it('reads id, name, class, cooldown and the body without its heading', () => {
    expect(parseAbilityFile(FILE)).toEqual({
      spellId: 10060,
      name: 'Power Infusion',
      className: 'priest',
      text: 'Infuses the target with power for 15 sec, increasing haste by 20%.\nCan only be cast on players.',
      cooldown: '2 min cooldown',
      heroTree: null,
    });
  });

  it('returns null for files without frontmatter', () => {
    expect(parseAbilityFile('# just a heading')).toBeNull();
  });
});

describe('tooltipFor', () => {
  it('looks up by class slug and name, ignoring case and punctuation', () => {
    const dk = parseAbilityFile(
      FILE.replace('class: priest', 'class: death knight').replace(
        'spell_name: Power Infusion',
        "spell_name: Death's Advance",
      ),
    )!;
    const index = buildTooltipIndex([parseAbilityFile(FILE)!, dk]);
    expect(tooltipFor(index, 'priest', 'power infusion')?.spellId).toBe(10060);
    expect(tooltipFor(index, 'death-knight', "Death's Advance")?.name).toBe(
      "Death's Advance",
    );
    expect(tooltipFor(index, 'mage', 'Power Infusion')).toBeUndefined();
    expect(index.byClass.get('deathknight')).toHaveLength(1);
  });
});
