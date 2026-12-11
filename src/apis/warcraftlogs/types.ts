/**
 * GraphQL response shapes for the Warcraft Logs v2 client API.
 *
 * Captured from real responses via `npm run debug:wcl`. Only the
 * fields we actually consume are typed; WCL returns much more on
 * each shape.
 */

export interface ZoneRef {
  id: number;
  name: string;
  frozen: boolean;
  expansion: { id: number; name: string };
  encounters?: Array<{ id: number; name: string }>;
  difficulties?: Array<{ id: number; name: string; sizes: number[] }>;
  partitions?: Array<{ id: number; name: string; default: boolean }>;
}

export interface WorldDataZonesResponse {
  worldData: {
    zones: ZoneRef[];
  };
}

export interface CharacterRanking {
  name: string;
  class: string;
  spec: string;
  amount: number;
  duration?: number;
  hardModeLevel?: number;
  guild?: { name: string; faction?: number } | null;
  server?: { name: string; region: string };
  faction?: number;
  report: { code: string; fightID: number; startTime: number };
  /** Item level for raid rankings (the value the ilvl bracket is cut on). */
  bracketData?: number;
  /** Only with `includeCombatantInfo: true`. Talent *entry* ids (CombatantInfo `talentTree[].id`), not node ids. */
  talents?: RankingTalent[];
}

export interface RankingTalent {
  talentID: number;
  points: number;
}

/** `zone.brackets` — item-level buckets for raid rankings. */
export interface ZoneBrackets {
  min: number;
  max: number;
  bucket: number;
  type: string;
}

/**
 * `report.fights[]`. Times are ms relative to the report start, the
 * same clock as event timestamps. Trash "fights" have encounterID 0
 * and null difficulty/kill.
 */
export interface ReportFight {
  id: number;
  encounterID: number;
  difficulty: number | null;
  kill: boolean | null;
  startTime: number;
  endTime: number;
  name: string;
  friendlyPlayers?: number[] | null;
}

/**
 * `masterData.actors(type: "Player")`. Report-wide, so it includes
 * players from every fight; `subType` is the class (`DeathKnight`,
 * `Unknown` for actors WCL never saw a CombatantInfo for). `server`
 * has spaces stripped (`WyrmrestAccord`).
 */
export interface ReportActor {
  id: number;
  name: string;
  server: string | null;
  subType: string;
}

/** One player inside `playerDetails.data.playerDetails.{tanks,healers,dps}`. */
export interface PlayerDetail {
  name: string;
  id: number;
  type: string;
  server?: string;
  specs: Array<{ spec: string; count: number }>;
  minItemLevel?: number;
  maxItemLevel?: number;
}

export interface PlayerDetailsBlob {
  data: {
    playerDetails: {
      tanks?: PlayerDetail[];
      healers?: PlayerDetail[];
      dps?: PlayerDetail[];
    };
  };
}

/**
 * An entry in a DamageDone / Healing / Casts table. For Casts, `total`
 * is the cast count; otherwise it's the amount. Pet abilities appear
 * as their own entries (sources[].type === 'Pet'). The same spell can
 * carry different ids in the Casts and DamageDone tables (e.g. Void
 * Volley cast 1242173 vs damage 1242189).
 */
export interface TableAbilityEntry {
  name: string;
  guid: number;
  type: number;
  total: number;
  /** e.g. `inv_121_trinket_raid_ulatek_heart.jpg`; matches the item's gear icon for item abilities. */
  abilityIcon?: string;
  uses?: number;
  /** Healing tables only: healing lost to overheal (not in `total`). */
  overheal?: number;
  sources?: Array<{ name: string; type: string }>;
  /**
   * DamageDone/Healing only: what WCL folded into this row. A spell
   * family lists itself plus related spells (Hand of Gul'dan holds Hand
   * of Gul'dan and Ruination); a pet row lists the pet's attacks.
   */
  subentries?: TableAbilityEntry[];
}

export interface AbilityTable {
  data: {
    entries: TableAbilityEntry[];
    totalTime: number;
  };
}

/** Buffs table aura. `bands` timestamps use the report clock. */
export interface BuffAura {
  name: string;
  guid: number;
  totalUptime: number;
  totalUses: number;
  abilityIcon?: string;
  bands?: Array<{ startTime: number; endTime: number }>;
}

export interface BuffsTable {
  data: {
    auras: BuffAura[];
    totalTime: number;
  };
}

export interface DeathEntry {
  name: string;
  id: number;
  timestamp: number;
  killingBlow?: { name: string; guid: number } | null;
}

export interface DeathsTable {
  data: {
    entries: DeathEntry[];
  };
}

/**
 * Cast-stream event. `begincast` marks the start of a cast-time spell;
 * `fake: true` events are WCL-synthesised (e.g. channel ticks) and
 * aren't real button presses.
 */
export interface CastEvent {
  timestamp: number;
  type: string;
  sourceID: number;
  abilityGameID: number;
  fight?: number;
  fake?: boolean;
  /**
   * Only with `includeResources: true`: the caster's resources at the
   * cast. Type 0 is mana (amount/max in raw points, `cost` on spells that
   * spend it); death knights get runes (type 5) and Runic Power (type 6,
   * scaled ×10: 200/1250 = 20/125).
   */
  classResources?: ClassResource[];
}

export interface ClassResource {
  amount: number;
  max: number;
  type: number;
  cost?: number;
}

/**
 * One entry of a raid-wide (no sourceID) Healing or DamageTaken table:
 * one row per player, `total` is that player's effective healing done
 * or damage taken.
 */
export interface RaidTableEntry {
  name: string;
  id: number;
  type: string;
  total: number;
  overheal?: number;
}

export interface RaidTable {
  data: { entries: RaidTableEntry[]; totalTime: number };
}

export interface EventsPage<T> {
  data: T[];
  nextPageTimestamp: number | null;
}

export interface CharacterRankingsBlob {
  page: number;
  hasMorePages: boolean;
  count: number;
  rankings?: CharacterRanking[];
}

export interface EncounterRankingsResponse {
  worldData: {
    encounter: {
      characterRankings: CharacterRankingsBlob | null;
    } | null;
  };
}

/**
 * Shape of a single CombatantInfo event payload (the `data` array
 * inside `events.data`). WCL returns this as a JSON blob — we type
 * only what we consume. `talents[]` and `customPowerSet[]` are
 * always-empty legacy fields and are intentionally omitted.
 */
export interface CombatantInfoGearItem {
  id: number;
  quality?: number;
  icon?: string;
  itemLevel?: number;
  permanentEnchant?: number;
  bonusIDs?: number[];
  gems?: Array<{ id: number; itemLevel?: number; icon?: string }>;
  setID?: number;
}

export interface CombatantInfoTalent {
  id: number;
  rank: number;
  nodeID?: number;
}

export interface CombatantInfoData {
  /** Set by WCL on each event when not filtering by sourceID. */
  sourceID?: number;
  /** Fight ID when bundled in a multi-fight events response. */
  fight?: number;
  specID?: number;
  strength?: number;
  agility?: number;
  stamina?: number;
  intellect?: number;
  armor?: number;
  critMelee?: number;
  critRanged?: number;
  critSpell?: number;
  hasteMelee?: number;
  hasteRanged?: number;
  hasteSpell?: number;
  mastery?: number;
  versatilityDamageDone?: number;
  versatilityHealingDone?: number;
  versatilityDamageReduction?: number;
  gear?: CombatantInfoGearItem[];
  talentTree?: CombatantInfoTalent[];
}
