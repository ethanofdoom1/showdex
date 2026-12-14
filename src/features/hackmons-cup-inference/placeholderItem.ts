import { type ItemName } from '@smogon/calc';
import { type CalcdexPokemon } from '@showdex/interfaces/calc';
import { type HackmonsInferencePokemonSnapshot } from './types';

/**
 * What a mon with an unrevealed item is modelled as holding: a berry with no battle effect.
 *
 * * Every Hackmons Cup mon holds an item, so "no item" is the wrong neutral guess: it doubles Acrobatics,
 *   denies Knock Off its x1.5 and zeroes Poltergeist. Bluk Berry does nothing in battle, is removable, and the
 *   calc applies nothing for it.
 * * Everstone-like items are not in the calc's item table, and a name the calc does not know can't be relied on.
 */
export const HackmonsPlaceholderItem = 'Bluk Berry' as ItemName;

/**
 * Whether this mon's item is genuinely unknown: seen from the client (never our own server-known mon, whose
 * empty item really is none), nothing revealed, and nothing consumed or knocked off yet.
 */
export const isItemUnknown = (
  pokemon: Pick<CalcdexPokemon, 'source' | 'item' | 'prevItem'>,
): boolean => pokemon?.source === 'client' && !pokemon.item && !pokemon.prevItem;

/**
 * The item to model an event with when the mon's item is unknown, or null to leave it as is. The
 * snapshot's own item facts win: an item lost, swapped or consumed at that event is a known item state.
 */
export const placeholderItemAtEvent = (
  pokemon: Pick<CalcdexPokemon, 'source' | 'item' | 'prevItem'>,
  snapshot?: HackmonsInferencePokemonSnapshot,
): ItemName | null => (
  isItemUnknown(pokemon) && !snapshot?.itemLost && snapshot?.heldItem === undefined && !snapshot?.consumedItem
    ? HackmonsPlaceholderItem
    : null
);
