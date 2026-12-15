import { type CalcdexPokemon } from '@showdex/interfaces/calc';
import { mergeRevealedMoves } from './mergeRevealedMoves';

/**
 * Writes what another Pokemon's Transform taught us (`ability`, `revealedMoves`) onto this one.
 *
 * * An ability we now know replaces any guessed one; revealed moves are merged into its `moves[]`.
 * * Mutates `pokemon`.
 */
export const applyPokemonMutation = (
  pokemon: CalcdexPokemon,
  mutation: Partial<CalcdexPokemon>,
): void => Object.entries(mutation).forEach(([key, value]) => {
  pokemon[key] = value;

  if (key === 'ability') {
    pokemon.dirtyAbility = null;
  }

  if (key === 'revealedMoves') {
    pokemon.moves = mergeRevealedMoves(pokemon);
  }
});
