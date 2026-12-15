import { detectPokemonDetails } from '@showdex/utils/battle/detectPokemonDetails';
import { getDexForFormat } from '@showdex/utils/dex/getDexForFormat';
import { generatedLevelsOf, isGeneratedLevelTier } from './generatedLevel';

type RosterPokemon = Partial<Showdown.PokemonDetails> & { hp?: number; };

/**
 * Of the client's roster for a side that holds one Pokemon too many, finds the Illusion copy to drop.
 *
 * * An Illusion user appears under its disguise's species. Without the `Illusion Level Mod` rule (Hackmons Cup
 *   has none) it also carries the user's own level, so the copy and the real Pokemon differ in level.
 *   - The first pass, as before, pairs entries whose details match exactly.
 *   - The second, only for a full side, pairs entries of one species whatever their level. In a generated-level
 *     format the copy is the one whose level the generator could not have given that species; failing that, the
 *     same rule as the first pass chooses.
 * * Returns the entry itself rather than an id built from its details, which differ with the level.
 */
export const findIllusoryDuplicate = <TPokemon extends RosterPokemon>(
  roster: TPokemon[],
  config: {
    format: string;
    active: TPokemon[];
    incoming: RosterPokemon;
    full: boolean;
    speciesClause: boolean;
  },
): TPokemon | null => {
  const {
    format,
    active,
    incoming,
    full,
    speciesClause,
  } = config;

  if (!full && !speciesClause) {
    return null;
  }

  const idOf = (pokemon: RosterPokemon, ignoreLevel: boolean) => detectPokemonDetails(pokemon, {
    format,
    normalizeForme: true,
    ignoreLevel,
  });

  const incomingId = idOf(incoming, false);

  const firstPair = (ignoreLevel: boolean): [TPokemon, TPokemon] => {
    const seen = new Map<string, TPokemon>();

    for (const pokemon of roster) {
      const id = idOf(pokemon, ignoreLevel);

      if (!id) {
        continue;
      }

      if (!seen.has(id)) {
        seen.set(id, pokemon);

        continue;
      }

      return [seen.get(id), pokemon];
    }

    return null;
  };

  // the choice between the two as it has always been made: the earlier goes if the incoming Pokemon looks like
  // the later, the later is on the field, or the later fainted while the earlier did not
  const choose = ([earlier, later]: [TPokemon, TPokemon]): TPokemon => (
    incomingId === idOf(later, false) || active.includes(later) || (!later.hp && (earlier.hp || 0) > 0)
      ? earlier
      : later
  );

  const exact = firstPair(false);

  if (exact) {
    return choose(exact);
  }

  const loose = full ? firstPair(true) : null;

  if (!loose) {
    return null;
  }

  if (isGeneratedLevelTier(format)) {
    const dex = getDexForFormat(format);
    const fakes = loose.filter(({ speciesForme, level }) => {
      const possible = generatedLevelsOf(dex, speciesForme);

      return possible.length > 0 && !possible.includes(level || 100);
    });

    if (fakes.length === 1) {
      return fakes[0];
    }
  }

  return choose(loose);
};
