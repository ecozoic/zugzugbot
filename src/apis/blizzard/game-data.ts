import { fetchStaticOrNull } from './client.js';
import type { ItemResponse, ItemSetResponse, SpellResponse } from './types.js';

/** Item name, slot, base level, "Use:"/"Equip:" text and set; null on 404. */
export function fetchItem(id: number): Promise<ItemResponse | null> {
  return fetchStaticOrNull<ItemResponse>(`/data/wow/item/${id}`);
}

/** Set name, pieces and bonus texts; null on 404. */
export function fetchItemSet(id: number): Promise<ItemSetResponse | null> {
  return fetchStaticOrNull<ItemSetResponse>(`/data/wow/item-set/${id}`);
}

/**
 * Spell name and tooltip. Many proc and aura ids 404 (the endpoint only
 * exposes some spells), hence null.
 */
export function fetchSpell(id: number): Promise<SpellResponse | null> {
  return fetchStaticOrNull<SpellResponse>(`/data/wow/spell/${id}`);
}
