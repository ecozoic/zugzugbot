# Phase 5d — Parse comparison ("why is my parse lower than the top parses?")

**Status:** Draft
**Parent plan:** `v2-rebuild.md` (Phase 5)
**Depends on:** Phase 5c WCL client + rankings (`src/apis/warcraftlogs/`, `src/sync/wcl/rankings.ts`)
**Goal:** given a Warcraft Logs report URL and a player name, pull the top
5–10 parses for that player's class/spec on the same boss + difficulty,
diff the player's performance against them, and have Claude explain what
is responsible for the gap.

This is a **separate feature** from `/zz` RAG Q&A. Nothing in the `/zz`
path changes.

Delivery order (decided 2026-12-10): **CLI first**, tune the analysis
locally, **then** wire it into Discord as `/zzparse`.

---

## 1. User-facing shape

### CLI (5d-1 → 5d-3)

```
npm run parse -- <wcl-report-url> <player-name> [--top 10] [--page-cap 10] [--ilvl-bracket] [--no-llm] [--model <id>] [--refresh]
```

- `<wcl-report-url>` — e.g. `https://www.warcraftlogs.com/reports/AbC123xYz?fight=14`.
  If `fight=` is present, use that fight. If absent or `fight=last`, use
  the last **kill** in the report. Error if there are no kills.
- `<player-name>` — case-insensitive match against the report's player
  actors. Error lists the players in the fight if not found.
- `--top N` — comparison set size, default 10, clamp to 5–25.
- `--ilvl-bracket` — compare against the player's item-level bracket
  instead of overall top (WCL `bracket` arg on `characterRankings`).
- `--no-llm` — stop after the numeric comparison; print the diff tables.
  Main tuning loop — no Anthropic spend.
- `--model <id>` — override `ANALYSIS_MODEL` for comparing models (see 2.6).
- `--refresh` — bypass reads from the local WCL cache (see 2.3a).

Output:
- Prints a short summary (top 3–5 causes) to stdout.
- Writes the full report to `tmp/parse-reports/<code>-<fight>-<player>.md`.

### Discord (5d-4, after CLI is tuned)

```
/zzparse report:<url> player:<name> [top:<5-25>] [ilvl_bracket:<bool>]
```

- `deferReply()` immediately (fetch + analysis will take well over 3s).
- Reply with the short summary (≤2000 chars), attach the full markdown
  report as a file.
- Not channel-scoped to a game — WoW only, works in any mapped channel.

## 2. Pipeline

```
parse URL ──► load target fight + player ──► resolve spec/boss/difficulty
          ──► fetch top-N rankings ──► load each top parse (same as target)
          ──► build ParseProfile × (1 + N)
          ──► compare(target, tops) → ComparisonResult
          ──► [--no-llm stops here, renders tables]
          ──► Claude analysis → markdown report
```

### 2.1 Input resolution

`parseReportUrl(url) → { code, fightId | 'last' }` — pure, tested.

One query against `reportData.report(code)`:
- `fights { id encounterID difficulty kill startTime endTime name }`
- `masterData { actors(type: "Player") { id name server subType } }`
- `playerDetails(fightIDs: [fight])` → spec per player

Resolve `SpecEntry` from `SPECS` (`src/sync/wcl/specs.ts`) via
className + spec. That supplies `metric` (dps/hps) for the rankings
query. Error clearly when:
- the fight is a trash fight (`encounterID === 0`),
- the fight is a wipe (allow it with a warning — the comparison is still
  useful but duration/phase differences dominate),
- the player wasn't in the fight.

### 2.2 Comparison set

Reuse `fetchEncounterRankings` + `topReports` from
`src/sync/wcl/rankings.ts`. Extend `FetchEncounterRankingsArgs` with
optional `bracket?: number` and `partition?: number` (default: current
partition). Each `CharacterRanking` gives `report.code`, `report.fightID`,
and `name`; resolve the ranked player's `sourceID` by name from that
report's `masterData.actors` (same query as 2.1).

### 2.3 Per-parse data fetch

One **batched GraphQL query per report** using aliases, all scoped to
`fightIDs: [fight]` + `sourceID: <player>`:

| alias       | field                                         | used for                         |
|-------------|-----------------------------------------------|----------------------------------|
| `damage`    | `table(dataType: DamageDone)` (or `Healing`)  | per-ability amount, % share      |
| `casts`     | `table(dataType: Casts)`                      | per-ability cast counts, CPM     |
| `buffs`     | `table(dataType: Buffs)`                      | buff/proc uptimes                |
| `deaths`    | `table(dataType: Deaths)`                     | deaths + time of death           |
| `castEvents`| `events(dataType: Casts)` (paginate `nextPageTimestamp`) | cooldown timing, downtime gaps |
| `combatant` | `events(dataType: CombatantInfo)`             | talents, gear, ilvl, stats       |

Points budget: ~11 reports × 1–3 requests ≈ 15–35 requests per run.
Well inside 3,600 pts/hr. If CombatantInfo comes back empty (the 5c sync
hit this for 12 specs — see `tmp/wcl-full-sync.log`), mark talents/gear
as "unavailable" for that parse; don't fail the run.

### 2.3a Local cache (all WCL reads go through it)

Requested 2026-12-10: every WCL pull is cached locally with a
configurable TTL so repeat comparisons don't hit the live API.

`src/parse/cache.ts` — a thin read-through layer used by `fetch.ts`:

```ts
cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T>
```

- Storage: one JSON file per entry under `data/wcl-cache/` (gitignored),
  `{ fetchedAt, value }`. Key → filename via a slugified key.
- Expired entry → refetch and overwrite. If the refetch fails (429,
  network), fall back to the stale entry with a warning rather than
  failing the run.
- `--refresh` skips reads (still writes).

Two cache classes with separate TTLs, because they go stale at very
different rates:

| entry                     | key                                                   | default TTL | env var                        |
|---------------------------|-------------------------------------------------------|-------------|--------------------------------|
| per-parse data (2.3)      | `parse:<code>:<fight>:<sourceID>`                     | 30 days     | `WCL_CACHE_TTL_PARSE_HOURS`    |
| report metadata (2.1)     | `report:<code>`                                       | 30 days     | `WCL_CACHE_TTL_PARSE_HOURS`    |
| rankings page (2.2, 2.5a) | `rankings:<encounter>:<diff>:<class>:<spec>:<metric>:<bracket>:talents:p<page>` | 24 hours | `WCL_CACHE_TTL_RANKINGS_HOURS` |

Rationale: an uploaded fight barely changes (only while a report is
still being live-logged), so parses can live long. Top-N rankings move
daily during progression, so a short TTL keeps the comparison set
current — but once a top parse is in the set, its fight data is a
cache hit for every later comparison on that boss.

Both env vars are optional, validated in `env.ts`; `0` disables caching
for that class. The CLI prints a hit/miss/stale summary at the end so we
can see how much API usage the cache is saving.

**Fly.io (5d-4):** the container filesystem is ephemeral, so the cache
resets on every deploy/restart. Acceptable to start; if hit rate matters
in Discord, mount a small Fly volume at `data/wcl-cache/`.

### 2.4 `ParseProfile` (pure: raw responses → profile)

```ts
interface ParseProfile {
  player: string;
  reportCode: string;
  fightId: number;
  durationMs: number;
  amount: number;              // total dps/hps for the fight
  activeTimePct: number;       // 1 - (sum of cast gaps > GCD threshold) / duration
  cpm: number;
  abilities: Array<{
    id: number; name: string;
    casts: number; cpm: number;
    amount: number; sharePct: number;
  }>;
  cooldowns: Array<{ id: number; name: string; useTimesMs: number[] }>;
  buffUptimes: Array<{ id: number; name: string; uptimePct: number }>;
  deaths: Array<{ atMs: number; killingAbility?: string }>;
  itemLevel?: number;
  stats?: { crit: number; haste: number; mastery: number; vers: number; primary: number };
  talents?: Array<{ id: number; name?: string; rank: number }>;
}
```

- **Cooldown detection is data-driven**, not a hand-maintained list: an
  ability is a cooldown if at least 3/4 of the tops that cast it have a
  **shortest** gap between uses ≥ 45s (fight length for a single use).
  Same set applied to the target. (Changed 5d-3: the original
  median-spacing rule read Vampiric Touch, a DoT that is rarely
  hard-cast because other spells spread it, as a 45s "cooldown" on a
  3-parse set: per-top medians of [87s, 13.5s]. A real cooldown is
  never re-pressed sooner than its cooldown; a DoT re-applied to a new
  target is.)
- **Charge cooldowns** (added after 5d-3, `chargeCooldown` in
  `profile.ts`): an ability that fails the 45s test gets a second look.
  The Blizzard ability sync has no charge data (frontmatter `cooldown`
  is the base tooltip text for ~330 talents, null for charge spells
  like Fiery Brand, Sigil of Spite and Mind Blast, and blind to talent
  reductions), so this is fitted from the tops' cast times:
  1. One charge, cooldown = median shortest gap. If the median top
     reaches ≥ 80% of the uses that allows, it is a short single-charge
     cooldown and stays out (Fel Devastation: ~41s, tops at 83–100%).
  2. Two charges, recharge = the longest recharge every top's uses
     allow (`rechargeBoundMs`: a window of k uses needs k − 2
     recharges). Counts when ≥ 45s, ≥ 3/4 of casting tops used it 3+
     times, and the median top reaches ≥ 80% of 2 + floor(duration /
     recharge).
  Possible uses = charges + floor(duration / recharge); drift is not
  reported for charge cooldowns (it depends on banked charges). Real
  Fiery Brand: tops stagger the charges (shortest gaps 18–36s), one
  charge would leave them at 60–75%; two charges at 48s (Down in
  Flames: 60s − 12s, +1 charge) puts 8/10 at 100%. Infynite: 7/8 uses,
  ~450 dps lost, replacing the ~760 CPM-based estimate. Capped at two
  charges, since Vengeance Metamorphosis (9–12 casts) would fit a
  three-charge model.
- **Talent names** via the existing talent index
  (`src/sync/wcl/talent-index.ts`).
- Everything per-minute normalized so fight length doesn't skew counts.

### 2.5 `compare(target, tops) → ComparisonResult` (pure)

For each numeric dimension compute top-set median, min/max, and the
target's delta (absolute + %). Dimensions:

1. **Output:** amount, fight duration, active time %.
2. **Abilities:** per-ability CPM + damage share. Flag abilities the
   target never cast but ≥ half the tops did, and vice versa.
3. **Cooldowns:** uses vs. possible uses, first-use time (pre-pull/opener),
   average drift between uses.
4. **Buff uptimes:** per buff, flag ≥ 10pp below median. Buffs others
   cast on the player (HoTs, absorbs, raid buffs) are listed, not
   scored: a documented list in `src/parse/buffs.ts` plus any buff named
   after another class's talent (unless the target cast it). The Buffs
   table has no aura source, so this is name-based.
5. **Talents:** nodes the target differs from the top-set majority on
   (≥ 60% of tops agree). Lists differences, doesn't judge them.
6. **Gear/stats:** ilvl delta, secondary-stat distribution vs. median.
7. **Deaths:** any target death; time lost from death to fight end.

Estimated impact (heuristic, so Claude has something to rank by):
- ability share × CPM delta → approximate damage lost per ability,
- (median active time − target active time) × target amount,
- missed cooldown uses × median per-use damage window.

These are rough on purpose. The LLM gets the raw deltas too.

### 2.5a Hero talent tree (first-class dimension)

Requested 2026-12-10. Hero tree is a build choice that changes the
ability set itself (e.g. Shadow: Archon has Halo, Voidweaver has
Void Blast / Entropic Rift). Comparing across trees without accounting
for it produces false "you never cast X" findings — the first Celna
run flagged missing Halo, but Celna is Voidweaver and the tops are
Archon.

- `ParseProfile.heroTree` — detected from `talentTree` nodeIDs via the
  talent index's `hero_tree` field (same approach as
  `summarizeHeroTrees` in `src/sync/wcl/aggregate.ts`; reuse it).
  `null` when CombatantInfo is missing.
- **Talent index prerequisite** (fixed 2026-12-10): Blizzard's
  talent-tree response repeats hero-tree nodes inside
  `class_talent_nodes`/`spec_talent_nodes` and lists every hero tree of
  the class. The sync now skips hero nodes in the class/spec walk, lets
  a hero sighting win in `registerTalent`, and walks only the spec's own
  hero trees (`playable-specialization.hero_talent_trees`). Every class
  has all its hero trees, each listing its two specs.
- **Comparison is split in two:**
  1. **Execution (same tree, like with like):** the comparison set is
     the best N parses *on the target's hero tree*, at whatever overall
     rank they appear. `characterRankings(includeCombatantInfo: true)`
     returns every row's `talents` (`{talentID, points}`, talent
     *entry* ids) in the same request as the page, so there is no
     per-candidate scan:
     - `src/parse/hero-tree.ts`: entry ids can't be looked up in the
       node-keyed index, so the target's own CombatantInfo (entry id +
       node id) gives its hero tree's entry ids. A row sharing any one
       of them is on the target's tree (hero talents are tree-exclusive).
       A row with talents but none of them is the spec's other tree
       (each spec has exactly two; flagged as inferred).
     - Walk rankings pages (100 rows, 1 request, ~1 WCL point each)
       until N same-tree parses are loaded or `--page-cap` (default 10
       pages = top 1000) is hit. Only kept parses get the full
       per-parse load; one that fails to load is skipped and the walk
       continues. Rankings pages are cached per page
       (`rankings:…:talents:p<N>`, gear dropped) with the rankings TTL.
     - Any same-tree parse found → same-tree set; fewer than N is
       labelled a small sample. Mixed fallback (overall top N, caveats
       below) only when none is found within the page cap, or the
       target's tree is unknown.
     - Report shows the overall rank range of the execution set.
     - Server-side filtering was tried: the `filter` arg accepts
       `abilities.<spellId>` (e.g. `abilities.263165`, Void Torrent,
       matches Voidweaver rows; other keys are size/ilvl/duration/date/
       role counts/items/`<classId>.<specId>.<count>`), but it filters
       each 100-row page after the fact (page 5 filtered still covers
       ranks 401–500), so it saves no requests. Not used.
  2. **Build choice (quick, tree-independent):** from the overall top N
     (page 1, same response), report the hero-tree split (e.g. "10/10
     Archon") and median amount per tree, so "your tree is behind on
     this boss by ~X%" is its own finding, separate from execution. No
     deeper cross-tree breakdown.
- **Tree-exclusive abilities** (ability's `hero_tree` set and ≠ target
  tree) are never reported as missed casts / missed cooldowns. They are
  listed under the build-choice section instead.
- The LLM prompt gets both sections explicitly labelled, and the
  system prompt says to attribute gaps to tree choice vs execution
  separately.

### 2.6 LLM analysis

Implemented in 5d-3 (2026-12-10).

`src/parse/prompt.ts` — `buildParseAnalysisPrompt(comparison, context)
→ { system, user }`, pure, tested. `context` is the `RenderContext`
plus `requestedTop` (the `--top` asked for).

- **User message:** a labelled `<context>` header (player, spec, boss,
  difficulty, kill/wipe, hero tree, execution-set label, gap to set
  median, kill time, tree-gap numbers) followed by the full rendered
  tables (`renderReport`) in `<comparison_report>`. The rendered
  markdown already splits build choice / execution / kill time into
  their own sections, which is clearer for the model than raw JSON.
- **Execution-set label** (`executionSetLabel`): `same-tree`,
  `small-sample` (same tree but fewer than `--top` found) or `mixed`.
- **System prompt** (fixed, identical across parses) asks for:
  - top 3–5 causes ranked by estimated impact, each with numbers (you
    vs median, delta, est. loss / share of gap), treating the impact
    heuristics as overlapping and checking them against raw rows;
  - every gap in exactly one bucket: **build choice** (hero tree,
    non-hero talents, gear/stats), **execution** (vs the same-tree set:
    CPM/share, active time, cooldowns, self-maintained buffs, own
    consumables, deaths), **kill time / fight factors** (duration, raid
    comp/externals, strategy) — never mixed;
  - "can't tell from logs" caveats (mechanic assignments, raid comp,
    target swaps, movement, different strategy), only where relevant;
  - tentative wording for a small-sample set, a tree-difference warning
    for a mixed set;
  - no generic rotation advice without a data delta, no invented
    mechanics; general spec knowledge flagged as such.
- **Output format:** a Discord summary (about 1,200 chars, never over
  1,500; shortened from a 1,500 target after 5d-3; no headings or
  tables; gap line, 3–5 bucket-tagged causes, one caveat line), then
  the line `SUMMARY_DELIMITER` (`<!-- full-breakdown -->`, invisible in
  rendered markdown), then `## Ranked causes`, `## Build choice`,
  `## Kill time and fight factors`, `## What the logs can't tell us`.
  `splitAnalysis(text)` splits at the delimiter (5d-4 reuses it).

**LLM layer:** `src/llm/anthropic.ts` — `complete(system, user,
{ model?, maxTokens? })`, plus `completeWithUsage` (adds model, stop
reason, token counts). `/zz` defaults unchanged (`claude-sonnet-4-6`,
1024). Text is joined from all text blocks (thinking blocks come first
on current models); a refusal throws. `ANALYSIS_MODEL =
'claude-opus-5-5'`, `ANALYSIS_MAX_TOKENS = 16_000` (thinking counts
against it; under the SDK's non-streaming cap). SDK bumped to
`@anthropic-ai/sdk` ^1.20. `ANTHROPIC_API_KEY` moved to
`src/config/anthropic-env.ts` and the client is built lazily, so the
CLI needs only that key plus WCL vars (and `--no-llm` needs no key).

**CLI:** without `--no-llm`, the report file gets the analysis on top
(summary, delimiter, breakdown) and the full tables beneath; stdout
gets only the summary; stderr gets token usage + approximate cost and
warnings (no delimiter, summary over 1,500 chars, max_tokens).
`--model <id>` overrides the model and writes
`<code>-<fight>-<player>-<model>.md` for side-by-side comparison.

**Model choice (Celna, Heroic Nek'zali, 3-parse Voidweaver set):**
both `claude-sonnet-5-5` (~$0.09, 6.3k in / 7.9k out) and
`claude-opus-5-5` (~$0.12–0.13, 6.3k in / 4.6–5.2k out) were specific,
numbers-backed and kept the buckets apart. Opus was picked: it read
the identical Shadow Word: Madness / Void Torrent damage shares as
kill-time dilution rather than execution, used the Mental Decay talent
difference to discount the Shadow Word: Pain hard-cast CPM, and
attributed Mark of the Wild at 0% to raid composition. Sonnet tagged
the Madness CPM gap as execution in its summary. Spec knowledge was
adequate: the few general-knowledge claims (consumables worth
"several percent", Mind Blast charges) were flagged or hedged, and
nothing was invented, so KB retrieval (`src/rag/query.ts`) stays off.
Both models took the missing Flask of the Shattered Sun / Well Fed at
face value. Fixed after 5d-3: Celna had Flask of the Blood Knights and
Hearty Well Fed at 100% (Freightrunner's Flask, which looked like the
flask, is an on-use trinket: its icon matches her trinket slot).
Consumables are now compared **by slot** (`src/parse/consumables.ts`:
flask, food, augment rune, vantus rune, combat potion, matched by name
pattern) in their own table, and left out of the buff, cast and
cooldown tables, so any flask covers the flask slot.

### 2.7 Second log: a tank (Ultrazord, Blood DK, same fight)

Added after 5d-3. Spec resolution, rankings, the target's
CombatantInfo and inline ranking talents all worked for
DeathKnight/Blood (San'layn; 10 same-tree parses on rankings page 1,
overall ranks 1 to 24; 7/10 of the overall top 10 are Deathbringer).
The 5c "no CombatantInfo samples" warnings for DK/DH/BM were not a
CombatantInfo problem: that sync ran while `SPECS` still had
"Death Knight" / "Demon Hunter" / "Beast Mastery" with spaces, so the
rankings came back empty and there was nothing to sample. Those files
were re-synced minutes later (see commit 445c59c); `per-spec.ts` now
says "no rankings returned" in that case.

Fixed in the tables (all generic, role-based, not DK-specific):
- **Role** (`SPECS.role`) goes into compare, render and prompt. For
  tanks only cooldowns that deal damage are scored (Dancing Rune
  Weapon); a no-damage self-buff pressed on pull may be a defensive,
  so it is listed instead.
- **Defensive and utility casts** table: every non-damaging cast the
  target or most tops used (Vampiric Blood, Anti-Magic Shell, taunts,
  grips), you vs median, listed, never scored. Replaces the old
  "non-damaging casts you never used" lines and the cooldown "Utility"
  line.
- **No double counting of cooldowns:** an offensive cooldown's CPM
  falls in a long kill even at full uses (DRW 4/4 read as 0.7 vs 0.9
  CPM, ~2.5k "lost"), so its loss comes only from the cooldown row.
- **Trinkets the target doesn't wear:** an ability whose icon matches
  the equipped trinket icon of most tops that used it, while the
  target wears no trinket with that icon, is a gear choice (Voracious
  Heart of Ula'tek, Perfected Guillotine), listed under Gear.
- Uncast "missed" rows read "no damage from it (proc, pet, talent or
  item)" instead of "never cast".
- System prompt: a tank section (WCL ranks tanks by DPS; caveat once;
  defensives are never lost DPS; hold-for-spike drift is tentative;
  heal-on-hit casts depend on incoming damage).

Summary length: with "about 1,200, never more than 1,500", Opus still
wrote 1,498 (Ultrazord, with an extra "tank note" bullet) and 1,431
(Celna) characters. Calling 1,500 a hard limit rather than a target,
asking for only the listed lines, and putting the tank caveat in the
caveat line brought Ultrazord to 1,297. Opus runs cost about
$0.11–0.13 each (7k in / 4–5k out).

### 2.8 Third and fourth logs: Vengeance DH and Demonology (same fight)

Infynite (Vengeance, Annihilator, tank; 10 same-tree parses, ranks
1 to 10, 98/100 of page 1 Annihilator) and Syphin (Demonology,
Diabolist; 10 same-tree, ranks 1 to 12 after two anonymized rows).
Spec, hero tree, role, rankings and pet damage (Wild Imps,
Dreadstalkers, Tyrant, Imp Lord, Gloomhound, Diabolic Ritual) all
worked. Midnight Vengeance Metamorphosis is a frequent self-buff
(8–12 casts per kill), so listing it as a non-damaging cast and
comparing its uptime is right. Fixed (all generic):
- **Potions by icon** (`consumables.ts`): Midnight combat potions often
  lack "Potion" in the name (Light's Potential, Liquid Luster). WCL
  gives the cast and buff the item icon, so an icon with "potion" that
  isn't a flask/phial icon (flask icons say `sindoreipotion`) fills the
  potion slot. Before this, a potion read as an offensive cooldown, a
  defensive cast and a "never active" buff, and Demonology tops showed
  1/10 with a potion. It also corrected Ultrazord (4/10 → 9/10 tops) and
  Celna (2/3 → 3/3).
- **Composite damage rows** (`profile.ts splitSubentries`): WCL folds
  Ruination into the Hand of Gul'dan row. A subentry is split out when
  the row is a spell family (a subentry has the row's own name) and the
  player cast a spell of that name. Pet rows never list their own name,
  so Dancing Rune Weapon's copied Death Strike and a Felguard's
  Felstorm stay on the pet.
- **Permanent pets** (`PERMANENT_PET_SUMMONS`): a permanent pet's row
  carries its random name (Neelkrill) with the summon spell id as guid,
  so it never lined up across parses. Warlock demons are renamed after
  the summon; hunter pets / Unholy ghoul not seen yet.
- Anonymized ranking rows (`a:` code) are skipped before any request.

### 2.9 Robustness fixes (before `/zzparse`)

Requested 2026-12-10, all generic and checked on the same four logs
(`--no-llm` tables diffed against the previous run).

- **Charge cooldowns:** see 2.4. Only Infynite's tables changed (Fiery
  Brand now a cooldown row, 7/8 uses, ~450 lost).
- **Procs and item effects** (`src/parse/sources.ts`). The Buffs table
  has no aura source, CombatantInfo `auras` only lists auras at the
  pull, and there is no item → spell data, so the source is inferred:
  - A buff is **maintained** (scored, as before) only when some parse
    in the set casts a spell of its name or id (Immolation Aura,
    Metamorphosis, Voidform, Death and Decay, Demonic Tyrant).
  - Otherwise it is a **talent proc** when the name is a talent of the
    target's class (`classTalentNames`, all specs and hero trees: Mind's
    Eyes is a Diabolist hero talent, not an item), an **item proc** when
    its icon is an equipped item's icon (`ParseProfile.gearIcons`, every
    slot but shirt/tabard: Devastating Power) or Blizzard item art
    (`inv_…profession|trinket|enchanting|inscription|jewelcrafting…`,
    `inv_elemental_primal_…` used by embellishments: Arcanoweave
    Insight), else **other** (enchants with spell icons, racials, class
    passives the talent index lacks: Rune of Critical Power, Visage,
    Soul Fragments, Demonic Core).
  - Procs are listed, never scored: talent/other procs below the median
    in a "Procs and passives" table under Buffs, item procs in Gear.
    The "never active" line now covers maintained buffs only.
  - Damage rows that no parse casts, aren't a class talent and carry
    item art or an equipped item's icon (Void Eruption, Omnium Folio,
    Acidbrood Scourge, Venomfang, Vexhul's Everflowing Gland) move from
    execution to Gear, like trinket abilities. Class passives with spell
    icons (Shadow Weaving, Blood Plague) and pets stay.
  - Prompt: only the scored Buffs table is execution; a proc's uptime
    is never a cause on its own, a talent proc may back up a cast gap.
  - Before/after: Infynite's flagged buffs 4 → 2 (Arcanoweave Insight
    and Fel Flame Fortification out; Immolation Aura, Metamorphosis
    stay); Celna 7 → 1 (Idol of Y'Shaarj, Mental Fortitude, Thing from
    Beyond, Voidheart, Screams of the Void, Entropic Rift are talent
    procs; Void Volley stays); Syphin 2 → 0 (Mind's Eyes talent proc,
    Demonic Core other); Ultrazord 4 → 1 (Death and Decay stays).
    Also fixed: a buff name with several aura ids (Voidfall ×3) was
    counted once per id, which put Holy Bulwark / Stampeding Roar into
    the "not scored" list on the strength of duplicate auras.
- **Secondary consumable buffs** (`consumableSlots` in
  `consumables.ts`). Liquid Luster also applies Lustrous Gleam (own id
  1295147, a spell icon, no "potion" in the name), which read as a buff
  Syphin "never had" (7/10 tops). Profiles now keep each buff's band
  start times (`ProfileBuff.bandStartsMs`). A buff joins a consumable's
  slot when no parse casts it, some parse applies it in combat, and in
  every parse that has it a consumable buff of one slot has the same
  uptime (±1pp) and starts with each in-combat application (≤ 1s).
  In-combat only, because flask/food/rune start at the pull with every
  other pre-pull aura; "every parse" and "never cast" keep out an
  on-use trinket pressed with the potion. Only Lustrous Gleam moved in
  the four sets; consumable rows are unchanged.
- **Frequent tank self-buffs.** The Infynite analysis read Vengeance
  Metamorphosis (10 casts, 41% vs 53% uptime) as "may be held for
  damage spikes". The "Defensive and utility casts" table now shows
  uptime you vs median for every self-buff, and for tanks marks a
  self-buff the median top presses at least once a minute as
  `maintained` (`MAINTAINED_PER_MIN`), others as `cooldown`. Real data
  splits cleanly: Metamorphosis 2.63/min, Demon Spikes 6.96, Death's
  Advance 1.31 vs Vampiric Blood / Anti-Magic Shell 0.30, Desperate
  Prayer 0.26. Tank-only because a dps spec's frequent self-buff is a
  defensive (Power Word: Shield on Shadow, 1.7/min). Prompt: a
  maintained tank self-buff is uptime to keep, its clear shortfall is an
  execution (maintenance) finding without an invented damage number,
  and only "cooldown" self-buffs may be held for spikes.
- **Personal pets, generic** (`isPetNamedRow` / `alignPetNames` in
  `profile.ts`; replaces the warlock-only `PERMANENT_PET_SUMMONS`).
  Checked live (≈5 WCL points: this report's pet actors, then BM hunter
  and Unholy top parses on Heroic Nek'zali, `3cdMXHYN2DP91rtz#1`,
  `W8qyTHrB3Qk7PnGw#4`, `JMkavq7H9Rzyf2FC#8`): a player's own pet gets a
  damage row named after the pet, whose only source is that pet, with
  the summon spell id as guid: Felguard "Neelkrill" (30146), BM pet
  "Nimb" (883, Call Pet 1), Unholy ghoul "지하돌격자" (52150). In
  `masterData.actors(type: "Pet")` such pets have per-pet gameIDs in the
  tens of millions (68942560, 56636756, 49828767) while summoned
  creatures have NPC ids (Risen Ghoul 26125, Dreadstalker 98035), but
  that costs a request per report; the row shape is already cached.
  - In `buildProfile`, a pet-named row takes the summon's name when the
    talent index knows its spell id (Summon Felguard); else it is marked
    `petNamed`.
  - `alignPetNames` (pipeline, before cooldown detection) renames a
    `petNamed` row whose name appears in no other parse of the set to
    `Permanent pet (spell <id>)`. Names shared across parses are
    creature names (Wild Imp, Voidwraith, Shadowfiend, Lesser Ghoul) and
    stay. Needs ≥ 2 parses.
  - Baseline warlock demons (Imp 688, Felhunter 691) are not in the
    talent index, so two Syphin tops' demons now read "Permanent pet
    (spell 688/691)" instead of "Summon Imp/Felhunter". No table row
    changed in the four sets (those were minority pets). Named again
    since 2.10 (`BASELINE_SUMMON_NAMES`).
  - BM hunters with several pets also get ability-named rows (Kill
    Command, Stomp, Bloodshed) that already line up; only the main
    pet's row is personal.

Verification (all four, `--no-llm`, all WCL reads cache hits): only the
intended rows changed; no cooldown, consumable, ability or talent row
regressed. Opus re-runs (Infynite, Syphin, Ultrazord, ~$0.11–0.13 each;
Celna's earlier summary didn't lean on any changed row): Infynite now
calls Metamorphosis "a maintenance shortfall, not … saving it for
spikes" and lists Fiery Brand as 7/8 uses; Syphin no longer cites
Demonic Core / Mind's Eyes as execution and tags the missing item procs
[build]; Ultrazord no longer cites Visceral Strength. Summaries 1,376 /
1,264 / 1,166 characters.

Known misses at the time, fixed in 2.9: Fiery Brand's two charges hid
it as a cooldown (CPM drop read as ~760 lost); proc/embellishment buff
uptimes (Arcanoweave Insight, Mind's Eyes) were flagged like
self-maintained buffs.

### 2.10 Seven more dps logs (same fight)

Batch-tested 2026-12-10 on the same Heroic Nek'zali kill: Razukó
(Assassination, Fatebound), Dahood and Morgannion (Retribution, Herald
of the Sun), Vaihalla (Fury, Mountain Thane: 10 same-tree parses at
overall ranks 12 to 122, the overall top 10 are all Slayer), Biqqi
(Outlaw, Trickster), Crescendo (Frost, Spellslinger), Ngorongoro
(Marksmanship, Sentinel). ~560 WCL points cold. Spec, hero tree,
same-tree sets, consumables, trinkets and item effects worked for all
seven. Fixed (all generic):

- **Accent-insensitive names** (`findPlayer`): "Razuko" now finds
  "Razukó". Exact case-insensitive match first; an accent fold only
  when exactly one player folds to the name.
- **Composite Casts rows** (`castEntries` in `profile.ts`): a Casts
  row's own `total` counts only its own spell, and WCL folds other
  spells in as subentries: Thunder Clap held 18 Thunder Blasts as
  "total 1" (Vaihalla's top "lost DPS" row was a false 16.9k on
  Thunder Clap), Mind Blast holds Void Blast, Shadow Bolt holds
  Infernal Bolt. A subentry counts as its own spell unless its name
  extends the row's (Odyn's Fury Off-Hand), it is also its own row, or
  most of its casts land within 20ms of another spell's cast (a proc
  logged as a cast: Fatebound Coin flips ride on the finisher).
- **Auto attacks logged as casts** (`AUTO_ATTACK_CAST_IDS`): Crusading
  Strikes (408385) swings were ~46 "casts" a minute, padding Ret CPM
  (84.8 vs 106.4, mostly swings) and covering every gap with a GCD.
  Left out of active time and total CPM; the ability row stays. Hunter
  Auto Shot isn't in the Casts table. Add ids only when seen in a log.
- **Maintained = most parses with the buff cast it** (`classifyBuffs`):
  "any parse casts it" scored Mountain Thane's Whirlwind buff (from
  Thunder Blast; 1/11 cast Whirlwind) and Outlaw Slice and Dice (~97%
  on tops, 1/8 cast it; Biqqi's 0% read "a button you never pressed").
- **Self-buff kinds** (`NonDamagingCastRow.offensive`, `compareBuffs`):
  - *offensive* (dps/healer): no fixed cooldown found, the median top
    first presses it within 20s and has it up ≥ 20% of the fight
    (`OFFENSIVE_SELF_BUFF_MIN_UPTIME_PCT`). Avatar / Recklessness
    (Anger Management) and Adrenaline Rush (Restless Blades) fail the
    45s cooldown test and had been listed as defensive cooldowns. Real
    medians 53–99% at 0–5s (Roll the Bones too); defensives and
    movement 3–29% starting at 20–65s (Divine Protection 11% at ~22s,
    Sprint, Shadowstep, Spell Reflection). Uptime scored in Buffs.
  - *cooldown* (defensive/movement, not maintained, not offensive):
    no longer a scored Buffs row (Sprint, Cloak of Shadows, Divine
    Protection "never active", Divine Steed, Unending Resolve,
    Anti-Magic Shell); its uptime is in the defensive and utility table.
  - an offensive cooldown's own buff (Avenging Wrath, Kingsbane,
    Moonlight Chakram, Voracious Heart) stays in Buffs, unflagged,
    "cooldown: scored in Cooldowns", so a missed use isn't counted twice.
- **Abilities from untaken talents** (`untalentedAbilities`): an
  ability most tops used, named after a class talent the target
  doesn't have and never used, moves to the Talents section (Odyn's
  Fury for Vaihalla, ~6.4k "never cast" before; also Celna's Mindbender
  and Ultrazord's Gorefiend's Grasp). Needs the target's CombatantInfo.
- **Bloodlust family** (`EXTERNAL_BUFFS`): Bloodlust, Heroism, Time
  Warp, Fury of the Aspects, Primal Rage read as "other" procs.
- **Baseline warlock demons** (`BASELINE_SUMMON_NAMES`): Imp 688,
  Felhunter 691, Voidwalker 697, Sayaad 366222 read "Summon Imp" etc.
  instead of "Permanent pet (spell 688)". 688/691/366222 checked in the
  cached Demonology tops; 697 not seen in these logs.

Regression check on the earlier four (`--no-llm`, all cache hits):
only intended rows changed. Celna gains a Void Blast row (3.8 vs 6.7
CPM, ~4.8k) and her Mind Blast row shrinks to Mind Blast alone; Syphin
gains Infernal Bolt and her Shadow Bolt estimate drops 5,111 → 2,001;
cooldown buffs are labelled; Unending Resolve / Anti-Magic Shell leave
Buffs; Mindbender and Gorefiend's Grasp move to Talents.

**Known limits** (documented, not fixed):
- **Very different kill times.** Razukó +74%, Biqqi +53%, Celna +54%
  vs the set median. Per-minute CPM is skewed by fixed per-fight casts
  (opener, pre-pull, execute windows, DoTs re-applied after Vanish), and
  an ability's loss cap (its own DPS gap) includes kill-time dilution.
  Razukó's Garrote (2.5 vs 3.4 CPM, ~7.4k) is likely overstated. No
  debuff uptimes are fetched, so DoT maintenance can't be checked
  directly.
- **A buff that mirrors a cooldown window** is still scored on its
  own: Ret's Hammer of Wrath buff has Avenging Wrath's exact uptime
  (36.4% vs 46.8%), so Morgannion's missed Avenging Wrath shows in
  Cooldowns and as a flagged Hammer of Wrath buff.
- **Item procs with spell icons or odd names** still read as "other"
  (Brittle Torga Totem, 50-Lb Midnight Salmon, Seriously Sharp
  Seashell, Light's Justice, Searing Lightwood, Fury of the Dead): listed,
  never scored, but mislabelled "enchant, racial, passive".
- **Energy and resource-capped specs**: active time measures GCD use,
  so resource starvation counts as idle. Comparable within a spec (the
  tops starve too), not across specs.
- **Channels whose aura id differs from the cast id** (Rapid Fire)
  only count their 1.5s GCD as active, for target and tops alike.
- **Buff cooldowns** (Avenging Wrath, Trueshot): missed uses get no DPS
  estimate; the impact table shows 0 for them.

Opus pass (7 new + Celna and Syphin re-run, since their tables changed
materially; $0.10–0.13 each, ~$1.05 total, 7.5–8.4k in / 3.4–4.9k out):
summaries 1,069–1,371 characters, all under 1,500, buckets kept apart.
Kill time led where it was large (Razukó, Biqqi, Celna); Avatar /
Recklessness and Adrenaline Rush uptime were read as execution; Odyn's
Fury as a talent pick; Morgannion's Hammer of Wrath buff was recognised
as the Avenging Wrath window. Slips: Crescendo's analysis calls Frozen
Orb "a fixed cooldown" (general knowledge, not in the tables, which
don't treat it as one); Celna's summary scores Shadow Word: Pain hard
casts as execution (~12.4k, hedged only in the breakdown) and reverses
its DPS pair; Ngorongoro's switches to third person.

## 3. Module layout

```
src/parse/
  url.ts            parseReportUrl
  cache.ts          read-through JSON file cache with TTL (2.3a)
  fetch.ts          report/fight/actor lookup + batched per-parse query + cache
  profile.ts        raw responses → ParseProfile        (pure)
  compare.ts        ParseProfile[] → ComparisonResult   (pure)
  render.ts         ComparisonResult → markdown tables  (pure)
  prompt.ts         buildParseAnalysisPrompt            (pure)
  __tests__/        url, profile, compare, render, prompt (fixtures from real cached responses)
scripts/
  parse.ts          CLI entrypoint (npm run parse)
src/commands/
  zzparse.ts        5d-4 only
```

**Env gotcha:** `src/config/env.ts` likely requires Discord vars at
import time (via `anthropic.ts`). The CLI must not need `BOT_TOKEN`.
Check in 5d-1; if so, split validation so scripts only require what
they use (`WCL_CLIENT_ID`, `WCL_CLIENT_SECRET`, `ANTHROPIC_API_KEY`).
Done: `wcl-env.ts` (5d-1) and `anthropic-env.ts` (5d-3).

## 4. Phases

- **5d-1 — fetch + profile.** URL parsing, target resolution, rankings,
  batched fetch, TTL cache (with tests for hit/expired/stale-fallback),
  `ParseProfile`. CLI prints one profile per parse.
  Done when: running on a real log prints sane numbers for the target
  and 10 top parses.
- **5d-2 — compare + render.** `compare()`, impact heuristics, markdown
  tables. `--no-llm` works end-to-end. Done when: the tables point at
  the real gap on 2–3 known logs (sanity-check against WCL's own
  compare page).
- **5d-3 — LLM analysis.** Prompt, model choice, full report file.
  Done when: output on 2–3 real logs is specific, numbers-backed, and
  agrees with what we'd conclude by hand.
- **5d-4 — Discord `/zzparse`.** Command + register + deferReply +
  file attachment + deploy. Separate PR after the CLI is tuned.

## 5. Branch

```
git checkout master && git pull
git checkout -b feat/parse-compare
```

Note: as of 2026-12-10 there's uncommitted ret-paladin talent-file
splitting on `master`'s working tree. Commit or stash it first.

## 6. Out of scope / later

- M+ runs (different rankings shape, keystone level matters).
- Phase-by-phase or per-target breakdowns (e.g. damage into adds vs boss).
- Comparing against a specific named player instead of top-N.
- Timeline visuals (cooldown timeline image attached to Discord reply).
