# Phase 5d — Parse comparison ("why is my parse lower than the top parses?")

**Status:** 5d-1 to 5d-3 done; 5d-4 built, not deployed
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
| filtered rankings (2.12) | `rankings:…:<bracket>:filter=heal.<n>:talents:p<page>` | 24 hours | `WCL_CACHE_TTL_RANKINGS_HOURS` |
| enemy debuffs (2.11)      | `debuffs:<code>:<fight>:<sourceID>`                   | 30 days     | `WCL_CACHE_TTL_PARSE_HOURS`    |
| raid context (2.12)       | `raid:<code>:<fight>`                                 | 30 days     | `WCL_CACHE_TTL_PARSE_HOURS`    |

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
- **Hard requirement (user rule, 2026-12-10): no general or
  training-data WoW knowledge.** LLM training data is never current
  enough to be reliable. Every claim must come from (a) the log data and
  tables we provide or (b) definitive game data we supply (tooltip text,
  to be added in a later round). The system prompt forbids mechanics,
  rotation or priority claims, ability behaviour (cooldowns, charges,
  procs, what spreads what) and "X is a fixed cooldown" statements the
  data doesn't support, and values the data doesn't give ("consumables
  are worth several percent"); an unexplained gap is reported as
  "unexplained from the logs" with what to check. The old "flag
  general-knowledge claims" allowance is gone. The post-check (2.13)
  warns on hedging phrases that signal general knowledge.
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
  DoTs are now checked by uptime instead (2.11): Razukó's Garrote is
  68.3% vs 75.6% boss uptime, ~3.2k instead of the CPM-based ~7.4k.
  Non-DoT casts are still per-minute.
- **A buff that mirrors a cooldown window** is still scored on its
  own: Ret's Hammer of Wrath buff has Avenging Wrath's exact uptime
  (36.4% vs 46.8%), so Morgannion's missed Avenging Wrath shows in
  Cooldowns and as a flagged Hammer of Wrath buff.
- **Item procs with spell icons or odd names** still read as "other"
  (Brittle Torga Totem, 50-Lb Midnight Salmon, Seriously Sharp
  Seashell, Light's Justice, Searing Lightwood, Fury of the Dead): listed,
  never scored, but mislabelled "enchant, racial, passive". Fixed in
  2.14 with Blizzard item data, except Fury of the Dead, which is a zone
  buff, not an item.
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

### 2.11 DoT and debuff uptime on enemies

Added 2026-12-10 (user-approved, all specs).

- **Query** (`loadDebuffs` in `fetch.ts`): one request per parse with
  two aliases, `table(dataType: Debuffs, hostilityType: Enemies,
  targetID: <player>)` and the same with `filterExpression: target.name
  = "<fight name>"`. On WCL's aura tables the player filter is
  `targetID`; `sourceID` picks the aura's bearer (`sourceID: <player>`
  came back empty, `sourceID: <boss actor>` gave every player's debuffs
  on the boss). The name filter equals `sourceID: <boss actor>` +
  `targetID: <player>` on Celna (Shadow Word: Pain 260,796 ms both) and
  needs no NPC-actor lookup. `viewBy: Target` returned unrelated auras.
- **Separate cache key** `debuffs:<code>:<fight>:<source>`, not part of
  the batched `parse:` query: adding an alias there would change the
  shape of ~150 cached parse entries and force refetching their much
  bigger cast-event and table payloads. The separate query cost ~2.5
  WCL points per parse cold (≈ 280 points for the 11 players' sets).
- **Profile** (`debuffUptimes`): per debuff name, any-enemy uptime and
  boss uptime (null when no enemy carries the fight's name, e.g. some
  council fights; then scoring falls back to any-enemy uptime). Several
  aura ids of one name (Mind Flay 15407/193473) keep the higher uptime.
- **Source** (`classifyDebuffs` in `sources.ts`), same majority rule as
  buffs: `maintained` (cast by name or id: Shadow Word: Pain, Garrote,
  Judgment), `applied` (no cast, but the player's own damage row of that
  name, not a class talent or item: Blood Plague from Blood Boil,
  Consecration), `channel` (a same-named self-buff with the same uptime
  ±3pp: Mind Flay, Void Torrent; left out), and talent/item/other procs
  (listed).
- **Scored rows** (`compareDebuffs`): most tops have it, not a
  non-damaging cast's debuff (taunts, grips), and ≥ 5% any-enemy uptime
  on the target or median (drops Heart Strike, Charge, Thunder Clap
  slows). Flagged ≥ 10pp below the median, on boss uptime; an offensive
  cooldown's debuff (Deathmark, Fiery Brand) is marked "cooldown: scored
  in Cooldowns". A healer's DoTs are listed, never flagged.
- **DoT loss from uptime** (`applyDotUptime`): for a scored debuff with
  median uptime ≥ 30% that is also an ability row, the CPM-based loss is
  replaced by (uptime shortfall / median uptime) × median DoT dps,
  capped at the ability's own dps gap. The execution table notes
  "debuff: loss from boss uptime you X% vs median Y%, not casts".
- Prompt: the debuff table is execution; a DoT whose boss uptime is in
  line means fewer hard casts aren't a loss.

Re-run of the 11 dps/tank tables (`--no-llm`, only the debuff queries
live), diffed against the previous tables: only the new section and
the DoT rows changed.

| Player | Notable debuff rows (boss uptime, you vs median) |
| --- | --- |
| Celna | SW:P 79.1% vs 76.7% (impact ~12.4k → 0), VT 77.6% vs 79.4%, SW: Madness 61.2% vs 66.1% (~11.1k → ~2.8k) |
| Razukó | Garrote 68.3% vs 75.6% (any enemy 85.1% vs 94.5%; ~7.4k → ~3.2k), Rupture 74.4% vs 75.8%, Deathmark (cooldown) 9.7% vs 16.9% |
| Ultrazord | Blood Plague 81.1% vs 81.7%: fine |
| Vaihalla | Bloodbath 39.1% vs 71.4% (flagged, now the top impact at ~16.6k), Gushing Wound 26.4% vs 48.2% (flagged) |
| Infynite | Sigil of Flame 43.2% vs 70.5% (flagged, new ~2.8k row), Fiery Brand (cooldown) 27.0% vs 36.9% |
| Dahood | Judgment 44.8% vs 57.9% (flagged), Consecration 35.2% vs 38.9% |
| Morgannion | Judgment 55.1% vs 57.9%, Consecration 35.2% vs 38.9%: fine |
| Ngorongoro | Explosive Shot 17.3% vs 20.2%, Rapid Fire 5.0% vs 8.6%, Hunter's Mark 100% vs 74.6% |
| Syphin, Biqqi, Crescendo | no maintained debuffs; procs listed (Soul Fang Venom, Necrotic Tear, Freezing) |

### 2.12 Healer mode

Added 2026-12-10 for healers (metric `hps` in `SPECS`). Framing (user):
healing parses are less diagnostic. There's only as much healing to do
as damage the raid takes, a better raid takes less, and top parses can
come from raids that take more damage or run fewer healers. So the
report separates **context** (reported, not blamed) from **healer
execution**, and the prompt never presents an HPS gap as the healer's
fault by default.

- **Healing tables everywhere:** the batched `parse:` query already used
  `Healing` for hps; each entry's `total` is effective healing and
  `overheal` comes alongside (checked on Jameswarren: Flash Heal 548,075
  / 119,266). Healers also get `damageTable: DamageDone` and cast events
  with `includeResources: true` (hps only, so no dps cache entry
  changes; there were no hps entries before). The resource payload adds
  HP, position and stats to every cast; `slimCastEvent` keeps only
  `classResources` before caching.
- **includeResources works** for every class: mana is type 0 (raw
  points, `cost` on spenders, 250,000 max on Jameswarren); a death
  knight gets runes (type 5) and Runic Power (type 6, ×10: 200/1250).
  Using RP for the DK question would mean refetching dps parse entries
  (or a separate resources query); not done.
- **Healer count filter:** `characterRankings(filter: "heal.<n>")`
  filters server-side (full 100-row pages; Concu, rank 4 overall, is #1
  under `heal.3` and her raid had 3 healers). `heal.2-3` returns no
  rankings; `heal.2.3` returns a different list whose meaning wasn't
  verified, so only the exact count is used. The count comes from the
  raid's `playerDetails` healers. Same-tree parses are walked with the
  filter first; under `MIN_HEALER_FILTERED_SET` (3) the walk falls back
  to all healer counts and the report says so. The raid context of each
  top shows its healer count, which double-checks the filter (all 3 for
  the three runs below).
- **Raid context** (`loadRaidContext`, `raid:<code>:<fight>`, one
  request per fight, only sums cached): raid effective healing (source-
  less Healing table), raid damage taken (DamageTaken, Friendlies,
  `total`), healer and player counts. Report: healers in raid, raid
  damage taken per second, raid healing per second, the healer's share
  of raid healing, kill time, and a rough scale check (the player's
  share × the median top raid's healing per second).
- **Healer execution:** effective and raw HPS, overheal (overall and per
  spell, new Execution-table columns), mana at the last cast / lowest /
  spent per minute as % of max, damage dealt and damage spells with CPM
  (listed). Healing cooldowns use the existing cooldown logic; a
  healer's self-buff cooldown (Apotheosis, Unity Within) counts without
  the opener test, because it is pressed for damage, not on pull.
  Cooldown timing against raid damage spikes is **not** done: it needs a
  damage-taken timeline (an events or graph query per parse); skipped
  and documented.
- Found while testing: Mistweaver's Ancient Teachings (class passive the
  talent index doesn't list) has `inv_jewelcrafting_jadeserpent` art and
  43% of Ee's healing, and read as item damage. Rows ≥ 10% of a parse
  with item art but no worn item's icon now stay in execution.

Runs (Heroic Nek'zali, 3-healer raid, `heal.3` applied for all three;
~62, ~143 and ~142 WCL points cold):

| Healer | Spec, tree | Set | HPS you vs median | Overheal | Raid dmg taken/s you vs median | Share of raid healing | Kill time |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Jameswarren | Holy Priest, Archon | 3 Archon, heal.3 ranks 402–832 (small sample) | 98,695 vs 306,674 (-67.8%) | 51.4% vs 44.6% | 642,856 vs 1,121,013 (-42.7%) | 15.4% vs 28.1% | 5:30 vs 5:10 |
| Ee | Mistweaver, Conduit of the Celestials | 10, heal.3 ranks 1–12 | 191,043 vs 389,233 (-50.9%) | 26.5% vs 32.7% | 642,856 vs 1,263,471 (-49.1%) | 29.8% vs 32.5% | 5:30 vs 4:26 |
| Hobohh | Restoration Shaman, Totemic | 10, heal.3 ranks 1–11 | 169,015 vs 425,726 (-60.3%) | 33.0% vs 20.8% | 642,856 vs 1,492,044 (-56.9%) | 26.4% vs 30.0% | 5:30 vs 4:40 |

The context explains most of Ee's and Hobohh's gaps (share at the
median raid's volume: 371k and 379k vs medians 389k and 426k), and about
a third of Jameswarren's (168k vs 307k: his share is the real gap). All
three ended with far more mana than the tops (100% / 42% / 52% vs
54% / 25% / 19% at the last cast), the clearest healer execution
signal. Overheal is mixed and only means something next to share.

### 2.13 Prompt fact-check hardening (Part C)

Celna's previous Opus run reversed "22k vs 9.9k" (her Shadow Word: Pain
DPS is 9,914 vs median 22,287), said she lacked Shadowfiend/Mindbender
(her log has Shadowfiend damage and buff; she lacks only the Mindbender
talent), and scored Shadow Word: Pain hard casts as execution.

- **Talent lists in the context** (`talentLines`): "Talents you run",
  "Talents you don't run" (≥ 60% of tops), "Talent nodes not taken, but
  shows in your log" and "Abilities from talents you don't have".
  `compareTalents` moves a majority talent whose ability or aura appears
  in the target's own log (Shadowfiend) out of `missing` into
  `missingButUsed`. System prompt: never say the player lacks a talent,
  ability or pet unless it is in those lists; items only from the Gear
  section.
- **Pairs** read "you X vs median Y" in impact labels, DoT notes and the
  kill-time lines, and the system prompt requires that order.
- **No general knowledge** (the hard rule in 2.6).
- **Post-check** (`src/parse/postcheck.ts`, warn only, stderr and a
  "Post-check" list at the end of the report): numbers in the summary
  that appear nowhere in the context or tables (`22k` matches 22,287 at
  its own precision; small counts skipped), "A vs B" pairs that every
  data line gives the other way round, and general-knowledge phrases
  ("typically", "generally", "usually", "in Midnight", "is known to",
  "on cooldown", "fixed cooldown"). On the old reports it flags Celna's
  "22k vs 9.9k" and Crescendo's "fixed cooldown" / "on cooldown"; on the
  new runs it flags only derived sums (Jameswarren 69k, Ee 18k, Hobohh
  210k / 82% / 47k), which check out arithmetically.

Celna before / after (Opus, ~$0.12): before, the summary ranked Shadow
Word: Pain 0.4 vs 1.3 CPM (~12.4k) as execution, wrote "22k vs 9.9k",
and said "the talents also lack Shadowfiend/Mindbender". After: no Shadow
Word: Pain cause (boss uptime 79.1% vs 76.7%, loss 0), every pair "you X
vs median Y", and "You don't run Mindbender (2/3 tops do)", which is
right. No post-check warnings.

Opus pass (Celna, the three healers, Razukó, Vaihalla, Infynite, plus a
Jameswarren re-run after requiring the "less diagnostic" caveat: 8 runs,
~$0.11–0.18 each, ~$1.03 total, 10.4–12.3k in / 3.3–6.7k out): summaries
1,082–1,327 characters. Razukó's Garrote is now "boss uptime you 68.3%
vs median 75.6%, est. 3,215"; Vaihalla leads with Bloodbath boss uptime
39.1% vs 71.4%; Infynite cites Sigil of Flame 43.2% vs 70.5%. Healer
summaries put context first and quantify it with the scale check.
Remaining judgement calls: Ee's summary tags "43% from Ancient Teachings"
and never casting Vivify as execution, though her talents differ from
every top (a fistweaving build); Infynite's first line drops "you".

**Known limits (healers, debuffs):**
- Healing cooldown timing against raid damage spikes is not checked.
- Healer CPM and "Est. HPS lost" assume the healing was needed; they are
  upper bounds, labelled as such.
- A healer build that differs wholesale from the tops (Ee) still reads
  as per-spell execution gaps; the talent table shows the difference.
  Fixed in 2.14 (build-choice-first framing).
- The boss is found by fight name; council fights fall back to
  any-enemy uptime.
- `includeResources` is fetched for healers only; Runic Power for DKs
  would need a dps refetch or its own query.

### 2.14 Game data: tooltips, items and set bonuses

Added 2026-12-10 to back the hard rule (2.6): the analysis may only use
log data and definitive game data we supply. This round supplies it.

**Tooltip re-sync.** `kb/wow/_abilities/*.md` were from 2026-04-27
(12.0.5). Re-synced to 12.1.7 with `npm run sync:blizz:abilities`: 134
Blizzard requests, because the sync now reuses each file's known icon
instead of one media request per file (~3,200). 3,180 files written:
617 with changed tooltip text (mostly re-scaled numbers; Ascendance's
Lava Burst 100% → 50% and Overload 75% → 30%, Pyroblast 2,095 → 2,705),
11 with a changed cooldown line (Ravager 1.5 min → 8 sec, Demolish 45 →
30 sec), 694 hero-talent spells retagged `hero_talent` from
class/spec talent with specs narrowed to the spec's own hero trees, 29
new spells, 24 stale files removed (a full run now deletes files no
longer in the catalog). The `hero_tree` values themselves were already
right; the talent index (re-synced the same day) was unchanged.

**Blizzard endpoints** (`src/apis/blizzard/game-data.ts`): `fetchItem`
(name, inventory slot, base item level, `preview_item.spells` "Use:" /
"Equip:" text, set), `fetchItemSet` (pieces, bonus text with required
count) and `fetchSpell` (tooltip). A 404 is null. Credentials moved to
`config/blizzard-env.ts` so the parse CLI doesn't need Discord vars.

**Cache** (`src/parse/blizzard-data.ts`): slimmed responses, one file
per id under `data/blizz/cache/` (`item:`, `item-set:`, `spell:` keys,
30-day TTL, 404s cached as null), committed like the rest of
`data/blizz/`. Cold, the 14 test players cost ~320 requests (item and
set lookups for every worn item of target and tops, plus spells for
unexplained auras); warm runs make none.

**What the API gives and what it doesn't:**
- Items: name, slot, base level, Use/Equip text with the effect's spell
  id, set membership. WCL's CombatantInfo has the worn item level.
- Sets: names, pieces, bonus text. Class tier sets list **one spec's**
  bonuses (Outlaw and Assassination get Subtlety's, Holy Priest gets
  Shadow's): a set whose text names nothing in the set's logs or
  talents is marked "may be another spec's bonus" and the prompt says
  not to apply it. Item previews of tier pieces carry no bonus text.
- Spells: many proc auras 404 (Venomcursed *, Blessing of the Capybara,
  Rune of *, Light's Justice). Fury of the Dead, Slice and Dice and
  baseline spells resolve.
- Not resolvable: enchant ids (`permanentEnchant`, no Game Data
  endpoint: Rune of Critical Power / Void-Tainted Shell stay "other"),
  bonus ids (no endpoint; embellishments such as Arcanoweave Insight and
  the Loa band's Rites stay icon-matched without an item name), worn
  item level per bonus (taken from WCL), gems beyond their item id.

**Item attribution** (`src/parse/items.ts`, `buildItemMatcher`). For a
buff, debuff or damage row no parse casts and no class talent explains,
the first match wins: the item's spell id; the item or its spell's
name; a worn set's bonus text or an item's text that **grants** it
("grants Divine Arbiter", "applying Venomfang", "calling forth an
Acidbrood Scourge", `GRANT_VERBS`; a bare mention isn't enough: the
Frost set's "Shatter damage increased" and the Vengeance set's
"generates 2 Soul Fragments" name class mechanics); the worn item's icon
(old heuristic); a spell id within 16 of a worn item's effect
(`NEAR_SPELL_ID`: Gebbo's Bottomless Bag 1292291 → Seriously Sharp
Seashell 1292299, Brittle Torga Totem 1292300; Sharpened Lightwood
Slasher 1296732 → Searing Lightwood 1296735); co-occurrence, i.e.
exactly the parses wearing one item have it, 2+ parses have it and 2+
don't, and its id is within 20,000 of the item's (the fish and scroll
buffs at 1306870–1308014; without the id rule a racial, Visage, matched
a ring worn by the same 8 tops). Damage rows skip icon and
co-occurrence. A set-bonus damage row the target has active (Divine
Arbiter, 4pc) stays in execution, labelled; otherwise item damage moves
to Gear as before. Labels name the item and basis: `item: Gebbo's
Bottomless Bag (spell id next to the item's)`.

**Set bonuses** in Gear (`compareSets`): sets the target or most tops
wear 2+ pieces of, pieces per parse counted from each item's set, each
bonus you vs tops. Every target has its 2pc/4pc tier; the difference is
the Bite of Zul'jan weapon set (Venomfang), 0–1 pieces for Morgannion,
Dahood, Biqqi, Infynite, Ultrazord and Vaihalla vs 2 for the tops.

**Game data section** (`src/parse/game-data.ts`, rendered at the end of
the report, so it reaches the prompt): tooltips (from the ability files,
`tooltips.ts`) for differing talents (8, or 16 when build-heavy) and
abilities from talents not taken; for the top 5 estimated-loss
abilities, missed cooldowns and flagged buffs/debuffs (8) with the base
tooltip cooldown marked "before talents"; for unexplained auras (other
source, ≥ 10pp from the median, 6) the Blizzard spell text or "no
tooltip", plus class talents whose tooltip names the aura and someone
runs; item text for items most tops wear and the target doesn't, and
items only the target wears (8); every set bonus text. Each text is cut
at 360 characters. The system prompt now requires citing this text for
any mechanical claim; anything else is "unexplained from the logs".

**Build-choice-first framing** (`buildFraming`): share of the target's
non-hero talents that differ from the tops' majority (missing + extra).
The 14 players split cleanly: 11 at 0–16%, then Ee 26%, Celna 28%,
Jameswarren 37%; `BUILD_HEAVY_SHARE_PCT` = 20. When heavy, the context
lists rows tied to differing talents (named after one, or named in its
tooltip: Ee's Vivify via Vital Clarity, Renewing Mist via Lotus
Infusion/Tear of Morning) and the prompt frames them as build first,
execution only for a shortfall the talents don't explain.

Data cost: the --no-llm reruns used only cached WCL data (the CLI's
rate-limit reads, ~1 point a run).

**Answers from the data:**
- *Fury of the Dead* (Ret, 0% you vs 100% tops) is not a tier bonus.
  Morgannion wears 5/5 tier (2pc and 4pc active), like the tops. Spell
  1296934's tooltip: "The spirits within the Venomous Abyss aid you in
  your struggle against Ula'tek and her allies, increasing your damage
  and healing done. This effect is further increased over time." It is
  on every cached parse of every class, and on the 13 other tested
  players in his raid; he is the only one without it. Why is unexplained from the
  logs.
- *Slice and Dice* (Biqqi 0% vs 97%): unexplained. Its tooltip is a
  finishing move; 1/8 tops with it cast it. The only class tooltips
  naming it (Recuperator, Swift Slasher, Thousand Cuts) don't apply it,
  and Biqqi runs the same two the tops do. Talents differ on one node
  (Sanguine Vial). Roll the Bones' spell text doesn't name it.
- Relabelled: Brittle Torga Totem, Seriously Sharp Seashell, 50-Lb
  Midnight Salmon, Rotting Voidfin, Slick and Slimy Gralstone, Tattered
  Tortollan Scroll (Gebbo's Bottomless Bag), Light's Justice (Lu'selama,
  Light's Justice), Searing Lightwood (Sharpened Lightwood Slasher),
  Devoured Strength (Voracious Heart of Ula'tek), Venomcursed * (the
  item of that spell name), Divine Power / Divine Arbiter (Ret set),
  Devastating Power, Tidal Insight, Necrotic Tear, Lightning Bolt
  (Variable Pulse Lightning Capacitor, was "no top used it" in Syphin's
  execution table).

**Verification:** `--no-llm` for all 14 (WCL all cache hits), diffed
against the same tables from the previous commit: only the intended
rows changed (relabels, item names, set table, build line, game data).
Prompt size (count_tokens): system +450 tokens; user +2.1k to +3.9k
(game data 1.5–3.3k, the rest Gear/talent lines), so +2.6k to +4.4k a
run, ~+$0.01–0.02.

Opus runs (6, $1.03 total, 13.2–16.7k in / 4.6–6.9k out): Morgannion
cites the Fury of the Dead tooltip and calls its absence unexplained;
Biqqi's Slice and Dice is unexplained with the tooltip quoted and the
naming talents ruled out; Ee leads with the build (16 of 62 talents,
Vivify and Renewing Mist never cast, Ancient Teachings) tagged [build]
before the cooldown and mana execution items; Crescendo no longer calls
Frozen Orb a fixed cooldown ("neither is in the Cooldowns table");
Jameswarren quotes Ultimate Serenity and Efficient Prayers and only
calls Flash Heal and Prayer of Healing execution after checking the
tooltips don't explain them; Celna's build gap comes second to the 54%
longer kill. Summaries 1,179–1,443 characters. Post-check: only derived
sums and totals (3,850; 49/46 casts; 180k/18k; 69k/139k; 6.2k), no
hedging or general-knowledge phrases.

**Known limits:**
- Set bonus text can be another spec's (flagged, not applied); the
  real bonus of those specs is unknown to us.
- Enchants, embellishments (bonus ids) and gems aren't resolvable:
  rune auras stay "other", embellishment procs keep icon matching.
- Co-occurrence and nearby-id matches are inference, labelled with
  their basis; a coincidence with the id rule is still possible.
- Many proc aura ids have no Blizzard spell tooltip; those are listed
  as "no tooltip" rather than explained.
- Tooltip numbers are base values at the current patch, before talents
  and gear; tooltip cooldowns ignore talent reductions.
- The build share counts talent names, not points; a wholesale
  different build in few nodes could stay under 20%.

### 2.15 Discord `/zzparse` (5d-4, built 2026-12-10, not deployed)

```
/zzparse report:<url> player:<name> [top:<5-25>] [ilvl_bracket:<bool>]
```

`ilvl_bracket` kept: the pipeline still supports it (`loadZoneBrackets`,
bracket in the rankings cache key).

- **One code path** (`src/parse/run.ts`, `runParseAnalysis`): the old
  body of `scripts/parse.ts`. The CLI keeps args, stdout/stderr, the
  report file and stats; the bot keeps Discord. `onProgress` stages:
  `fetching-log`, `finding-tops` (with loaded/wanted, repeated as parses
  load), `game-data`, `analyzing`. `analyze` is swappable (dry runs). The
  CLI's `--no-llm` Ultrazord report was byte-identical before and after.
- **Typed errors** (`src/parse/errors.ts`): `ParseInputError` with a kind
  (bad-url, report-not-found, fight-not-found, no-kills, trash-fight,
  player-not-found + player list, unknown-spec, no-rankings) and
  `AnalysisError` around the Anthropic call. Messages unchanged for the
  CLI. An empty top set is now `no-rankings` instead of a compare over
  nothing.
- **Command** (`src/commands/zzparse.ts`, pure parts in
  `zzparse-core.ts`, queue in `serial-queue.ts`): deferReply, then
  progress edits (same-stage edits throttled to one per 2s, serialized,
  dropped after the final reply). Final reply = header line (player,
  spec, hero tree, boss, difficulty, kill/wipe, set label: "vs top 10
  San'layn parses", "vs 3 Voidweaver parses (small sample)", "vs top 10
  parses (mixed hero trees)") + the summary cut at a bullet boundary to
  ≤ 2,000 chars + a `-#` note; the full report (analysis, tables,
  post-check) attached as `zzparse-<player>-<code>-<fight>.md`
  (ASCII-folded name).
- **Limits:** one run at a time per process (`SerialQueue`, max 5;
  position shown and updated). Before each run, WCL `rateLimitData`; under
  600 points left → refusal with the reset as `<t:…:R>`. Hard timeout 12
  min from the command (tokens last 15); a run that outlives it keeps its
  queue slot so WCL calls never overlap; a queued run past its deadline
  is skipped.
- **Errors:** fixed friendly text per error kind, WCL 429, other WCL
  errors, Anthropic failure, timeout; raw messages and stacks only in the
  server log. Player-not-found lists the fight's players (≤ 900 chars).
- **Mentions:** `allowedMentions: { parse: [] }` as the Client default
  and on every `/zzparse` editReply (`replyPayload`), since replies echo
  the player option, log names and the LLM summary (security review).
- **Env:** `src/config/bot-env.ts` (used by `env.ts`) requires
  WCL_CLIENT_ID/SECRET and BLIZZARD_CLIENT_ID/SECRET for the bot; CLI
  scripts unchanged.
- **Docker:** the final stage now copies `data/` (blizz indexes + item
  cache; `data/vectra/` when built) and `kb/wow/_abilities/`; creates
  `data/wcl-cache/`. `.dockerignore` skips `.git`, `.claude`, `dist`,
  `tmp`, `.env.*`, the local `data/wcl-cache/`. Image not built locally
  (Docker daemon not running).
- **Found on the way:** `node dist/index.js` crashed at import
  (`ERR_UNSUPPORTED_DIR_IMPORT` in voyageai 0.2.1's ESM build; tsx hides
  it). `embed.ts` now loads voyageai's CommonJS build via
  `createRequire`. Also: `data/vectra/` is not in git (README says it
  is), so `/zz` in a fresh image fails until `npm run build:kb` is run
  before deploying.

**Dry run** (`npm run zzparse:dry`, fake interactions, all WCL reads
cache hits): Ultrazord with Opus (~40s, 14,245 in / 4,724 out, ~$0.15;
summary 1,144 chars, final message 1,322 chars, attachment 26,856
bytes, no post-check warnings); Celna stubbed while queued behind it
(position 1, then progress, 3-parse small-sample header); a stub summary
over 2,000 chars cut to 1,954 at a bullet; "Nobody"/"@everyone" list the
14 players; `fight=2` → trash message; a wowhead URL → bad-link message.
`dist/` smoke: `commands/zz.js` and `zzparse.js` import, a `--no-llm`
run from `dist/parse/run.js` completes.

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
  postcheck.ts      warn-only checks of the summary vs the tables (pure, 2.13)
  items.ts          item/set data, set pieces, item attribution (pure, 2.14)
  blizzard-data.ts  item, item-set and spell lookups + data/blizz/cache (2.14)
  tooltips.ts       ability-file tooltips by class and name (2.14)
  game-data.ts      game data section + build framing (pure, 2.14)
  run.ts            runParseAnalysis: the shared CLI/bot code path (2.15)
  errors.ts         ParseInputError (kinds) + AnalysisError (2.15)
  __tests__/        url, profile, compare, render, prompt, items, game-data, tooltips (fixtures from real cached responses)
scripts/
  parse.ts          CLI entrypoint (npm run parse)
  zzparse-dry.ts    /zzparse handler against fake interactions (npm run zzparse:dry)
src/commands/
  zzparse.ts        /zzparse discord.js wrapper (5d-4)
  zzparse-core.ts   options, header/summary/progress formatting, error mapping (pure)
  serial-queue.ts   one-at-a-time run queue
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
  **Built and dry-run locally (2.15); not registered, not deployed.**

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
