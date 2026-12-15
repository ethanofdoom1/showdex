import { type AbilityName, type MoveName } from '@smogon/calc';
import { type CalcdexPokemon } from '@showdex/interfaces/calc';

type NamedLookup = { get: (id: string) => { name?: string; exists?: boolean; } | null | undefined; };

/**
 * Gives a Pokemon that transformed into one of OUR Pokemon everything the server tells us of that one.
 *
 * * Transform copies the target's moves & ability, and its stats except HP. The server's request for our
 *   own Pokemon lists those moves and that ability as they are now.
 * * `stats` in that request are the Pokemon's own stored stats, which are what Transform copies only if the
 *   target hadn't itself transformed or swapped Attack & Defense (Power Trick) -- `exactStats` says so.
 *   A target that did leaves the copier's stats as the spread guess; its moves & ability still copy exactly.
 * * The copier keeps its own HP.
 * * Mutates `copier`.
 */
export const copyTransformTarget = (
  copier: CalcdexPokemon,
  target: Pick<Showdown.ServerPokemon, 'moves' | 'ability' | 'baseAbility' | 'stats'>,
  dex: { moves: NamedLookup; abilities: NamedLookup; },
  exactStats: boolean,
): void => {
  const moves = (target.moves || [])
    .map((id) => dex.moves.get(id)?.name as MoveName)
    .filter(Boolean);

  if (moves.length) {
    copier.moves = moves;
  }

  const ability = dex.abilities.get(target.ability || target.baseAbility)?.name as AbilityName;

  if (ability) {
    copier.ability = ability;
    copier.dirtyAbility = null;
  }

  const {
    atk, def, spa, spd, spe,
  } = target.stats || {};

  if (exactStats && [atk, def, spa, spd, spe].every((stat) => typeof stat === 'number')) {
    copier.spreadStats = {
      ...copier.spreadStats, atk, def, spa, spd, spe,
    };
  }
};
