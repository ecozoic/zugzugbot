import {
  registerSpell,
  walkCatalog,
  type SourceType,
  type SpellRef,
  type TalentRef,
} from '../src/sync/walk-catalog.js';
import { readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  iconUrlFromAbilityFile,
  writeAbilityFile,
} from '../src/sync/write-abilities.js';
import { writeSpellIndex } from '../src/sync/build-spell-index.js';
import { writeTalentIndex } from '../src/sync/build-talent-index.js';
import { loadOverrides } from '../src/sync/load-overrides.js';
import {
  blizzardRequestCount,
  fetchStatic,
} from '../src/apis/blizzard/index.js';
import type { SpellResponse } from '../src/apis/blizzard/index.js';

interface Args {
  classFilter?: string;
  specFilter?: string;
  dryRun: boolean;
  overridesOnly: boolean;
  talentIndexOnly: boolean;
  patch: string;
}

const DEFAULT_PATCH = '12.1.7';
const POOL_SIZE = 8;
const OVERRIDES_PATH = 'kb/wow/_overrides.json';
const ABILITIES_DIR = 'kb/wow/_abilities';

/** Existing ability files: filename list and spell id → icon url. */
async function readExistingAbilities(): Promise<{
  filenames: string[];
  icons: Map<number, string | null>;
}> {
  let filenames: string[] = [];
  try {
    filenames = (await readdir(ABILITIES_DIR)).filter((f) => f.endsWith('.md'));
  } catch {
    return { filenames, icons: new Map() };
  }
  const icons = new Map<number, string | null>();
  for (const filename of filenames) {
    const id = Number(filename.split('-')[0]);
    if (!Number.isFinite(id)) continue;
    const content = await readFile(path.join(ABILITIES_DIR, filename), 'utf-8');
    const icon = iconUrlFromAbilityFile(content);
    if (icon !== undefined) icons.set(id, icon);
  }
  return { filenames, icons };
}

function parseArgs(): Args {
  const argv = process.argv.slice(2);
  const args: Args = {
    dryRun: false,
    overridesOnly: false,
    talentIndexOnly: false,
    patch: process.env.WOW_PATCH ?? DEFAULT_PATCH,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--class') {
      const next = argv[++i];
      if (!next) {
        console.error('--class requires a value');
        process.exit(1);
      }
      args.classFilter = next;
    } else if (arg === '--spec') {
      const next = argv[++i];
      if (!next) {
        console.error('--spec requires a value');
        process.exit(1);
      }
      args.specFilter = next;
    } else if (arg === '--dry-run') {
      args.dryRun = true;
    } else if (arg === '--overrides-only') {
      args.overridesOnly = true;
    } else if (arg === '--talent-index-only') {
      args.talentIndexOnly = true;
    } else if (arg === '--patch') {
      const next = argv[++i];
      if (!next) {
        console.error('--patch requires a value');
        process.exit(1);
      }
      args.patch = next;
    } else {
      console.error(`Unknown arg: ${arg}`);
      process.exit(1);
    }
  }
  if (args.specFilter && !args.classFilter) {
    console.error(
      '--spec requires --class (some spec names are shared across classes; ' +
        'e.g. "frost" is both Mage and Death Knight).',
    );
    process.exit(1);
  }
  if (
    args.talentIndexOnly &&
    (args.classFilter || args.specFilter || args.overridesOnly)
  ) {
    console.error(
      '--talent-index-only requires a full unfiltered walk; cannot combine with --class, --spec, or --overrides-only.',
    );
    process.exit(1);
  }
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs();
  const syncedAt = new Date().toISOString();

  if (args.talentIndexOnly) {
    console.log(
      '--talent-index-only: walking talent trees, writing data/blizz/talent-index.json only.',
    );
    const { catalog: walkedCatalog, talents } = await walkCatalog({});
    console.log(
      `Talent walk: ${walkedCatalog.size} spells / ${talents.size} talents discovered.`,
    );
    if (!args.dryRun) {
      await writeTalentIndex(talents, { syncedAt, patch: args.patch });
      console.log(
        `Wrote data/blizz/talent-index.json (${talents.size} entries). ` +
          'Skipped ability files + spell-index.',
      );
    } else {
      console.log('(dry-run: no files written)');
    }
    return;
  }

  const filtered = Boolean(
    args.classFilter || args.specFilter || args.overridesOnly,
  );

  const filterDesc = [
    args.classFilter ? `class=${args.classFilter}` : null,
    args.specFilter ? `spec=${args.specFilter}` : null,
  ]
    .filter(Boolean)
    .join(', ');
  let catalog: Map<number, SpellRef>;
  let walkedTalents: Map<number, TalentRef> = new Map();
  let talentCount = 0;
  if (args.overridesOnly) {
    console.log(
      `--overrides-only: skipping talent walk${filterDesc ? ` (${filterDesc})` : ''}.`,
    );
    catalog = new Map();
  } else {
    console.log(
      `Walking Blizzard catalog${filterDesc ? ` (${filterDesc})` : ''}...`,
    );
    const result = await walkCatalog({
      ...(args.classFilter !== undefined
        ? { classFilter: args.classFilter }
        : {}),
      ...(args.specFilter !== undefined ? { specFilter: args.specFilter } : {}),
    });
    catalog = result.catalog;
    walkedTalents = result.talents;
    talentCount = catalog.size;
    console.log(
      `Talent walk: ${talentCount} spells / ${walkedTalents.size} talents discovered.`,
    );
  }

  // Pass 2: overrides — fetch each spell + media, register in catalog
  const overrides = await loadOverrides(OVERRIDES_PATH, {
    ...(args.classFilter !== undefined
      ? { classFilter: args.classFilter }
      : {}),
    ...(args.specFilter !== undefined ? { specFilter: args.specFilter } : {}),
  });
  const overrideAddedNames: string[] = [];
  let overrideFailed = 0;
  for (const entry of overrides) {
    try {
      const spell = await fetchStatic<SpellResponse>(
        `/data/wow/spell/${entry.spell_id}`,
      );
      const wasNew = !catalog.has(entry.spell_id);
      registerSpell(catalog, {
        spellId: spell.id,
        spellName: spell.name,
        className: entry.class.toLowerCase(),
        specs: entry.specs.map((s) => s.toLowerCase()),
        sourceType: entry.source_type as SourceType,
        ...(spell.description !== undefined
          ? { description: spell.description }
          : {}),
      });
      if (wasNew) overrideAddedNames.push(spell.name);
    } catch (err) {
      overrideFailed++;
      console.warn(
        `[overrides] failed to fetch spell ${entry.spell_id} (${entry.class}): ${(err as Error).message}`,
      );
    }
  }

  // Per-pass summary
  console.log('\nDiscovery summary:');
  console.log(`  talent walk:        ${talentCount} discovered`);
  const overridePreview = overrideAddedNames.slice(0, 3).join(', ');
  const overrideSuffix =
    overrideAddedNames.length > 0
      ? ` (${overridePreview}${overrideAddedNames.length > 3 ? ', ...' : ''})`
      : '';
  console.log(
    `  overrides:          +${overrideAddedNames.length}${overrideSuffix}${overrideFailed > 0 ? ` (${overrideFailed} failed)` : ''}`,
  );
  console.log(`  total:              ${catalog.size} ability files`);

  if (args.dryRun) {
    const sample = [...catalog.values()].slice(0, 5);
    console.log('\nSample of first 5 catalog entries:');
    for (const ref of sample) {
      console.log(
        `  - ${ref.spellId} ${ref.spellName} (${ref.sourceType}, specs=[${ref.specs.join(', ')}])`,
      );
    }
  }

  // Write phase
  const warnings: string[] = [];
  let written = 0;
  let failed = 0;
  const existing = await readExistingAbilities();
  const writtenNames = new Set<string>();

  const entries: Array<[number, SpellRef]> = [...catalog.entries()];
  const workers = Array.from({ length: POOL_SIZE }, async () => {
    while (entries.length > 0) {
      const next = entries.shift();
      if (!next) return;
      const [, ref] = next;
      const knownIconUrl = existing.icons.get(ref.spellId);
      try {
        const result = await writeAbilityFile({
          ref,
          patch: args.patch,
          syncedAt,
          dryRun: args.dryRun,
          ...(knownIconUrl !== undefined ? { knownIconUrl } : {}),
        });
        writtenNames.add(result.filename);
        written++;
        if (result.warning) warnings.push(result.warning);
      } catch (err) {
        failed++;
        warnings.push(
          `[${ref.spellId}] ${ref.spellName}: ${(err as Error).message}`,
        );
      }
    }
  });
  await Promise.all(workers);

  if (!args.dryRun && !filtered) {
    await writeSpellIndex(catalog, { syncedAt, patch: args.patch });
    await writeTalentIndex(walkedTalents, { syncedAt, patch: args.patch });
    // Spells gone from the talent trees (or renamed, which changes the
    // filename) would otherwise linger in the KB with old text.
    const stale =
      failed > 0 ? [] : existing.filenames.filter((f) => !writtenNames.has(f));
    for (const f of stale) await rm(path.join(ABILITIES_DIR, f));
    console.log(`\nRemoved ${stale.length} stale ability files.`);
    if (stale.length > 0) {
      console.log(`  ${stale.slice(0, 20).join(', ')}`);
    }
  } else if (!args.dryRun && filtered) {
    console.log(
      '\n[skipped index write — filtered run; rerun without filters to refresh spell-index.json + talent-index.json]',
    );
  }

  console.log(
    `\nWrote ${written} ability files (${failed} failed, ${warnings.length} warnings).`,
  );
  console.log(`Blizzard API requests: ${blizzardRequestCount()}.`);
  if (warnings.length > 0) {
    console.log('\nWarnings:');
    warnings.slice(0, 50).forEach((w) => console.log(`  - ${w}`));
    if (warnings.length > 50) {
      console.log(`  ... ${warnings.length - 50} more`);
    }
  }
  if (args.dryRun) {
    console.log('\n(dry-run: no files written)');
  }
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('sync-blizz-abilities failed:', err);
  process.exit(1);
});
