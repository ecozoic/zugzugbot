export interface PlayableClassIndexResponse {
  classes: Array<{ id: number; name: string; key: { href: string } }>;
}

export interface PlayableClassResponse {
  id: number;
  name: string;
  specializations: Array<{ id: number; name: string; key: { href: string } }>;
}

export interface SpellRef {
  id: number;
  name: string;
  key?: { href: string };
}

export interface SpellTooltipFull {
  spell: SpellRef;
  description?: string;
  cast_time?: string;
  range?: string;
  cooldown?: string;
  power_cost?: string;
}

export interface TalentTooltipEntry {
  talent: { id: number; name: string; key: { href: string } };
  spell_tooltip: SpellTooltipFull;
}

export interface TalentRank {
  rank: number;
  tooltip?: TalentTooltipEntry;
  choice_of_tooltips?: TalentTooltipEntry[];
}

export interface TalentNode {
  id: number;
  display_row?: number;
  display_col?: number;
  unlocks?: number[];
  locked_by?: number[];
  node_type?: { id: number; type: string };
  ranks?: TalentRank[];
}

export interface HeroTalentTree {
  id: number;
  name: string;
  hero_talent_nodes?: TalentNode[];
}

export interface PlayableSpecializationResponse {
  id: number;
  name: string;
  role?: { type: string; name: string };
  playable_class?: { id: number; name: string };
  spec_talent_tree?: { name: string; key: { href: string } };
  hero_talent_trees?: Array<{
    id: number;
    name: string;
    key: { href: string };
  }>;
}

export interface TalentTreeResponse {
  id: number;
  class_talent_nodes?: TalentNode[];
  spec_talent_nodes?: TalentNode[];
  hero_talent_trees?: HeroTalentTree[];
}

export interface SpellResponse {
  id: number;
  name: string;
  description?: string;
}

export interface ItemSetEffect {
  display_string: string;
  required_count: number;
}

/**
 * `/data/wow/item/{id}` (static namespace), the fields the parse
 * comparison reads. `level` is the base item level, not the upgraded
 * one a player wears (that comes from WCL's CombatantInfo).
 */
export interface ItemResponse {
  id: number;
  name: string;
  level?: number;
  quality?: { type: string; name: string };
  inventory_type?: { type: string; name: string };
  item_class?: { id: number; name: string };
  item_subclass?: { id: number; name: string };
  description?: string;
  preview_item?: {
    /** "Use:" / "Equip:" effects. */
    spells?: Array<{ spell: SpellRef; description?: string }>;
    set?: {
      item_set: { id: number; name: string };
      items?: Array<{ item: { id: number; name: string } }>;
      /** Absent on class tier pieces; the item-set endpoint has them. */
      effects?: ItemSetEffect[];
    };
  };
}

/** `/data/wow/item-set/{id}`. */
export interface ItemSetResponse {
  id: number;
  name: string;
  items?: Array<{ id: number; name: string }>;
  effects?: ItemSetEffect[];
}

export interface SpellMediaResponse {
  assets: Array<{ key: string; value: string }>;
}
