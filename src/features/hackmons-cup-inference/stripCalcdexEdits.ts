import { type CalcdexBattleState, type CalcdexPlayerKey, type CalcdexPokemon } from '@showdex/interfaces/calc';

// The Calcdex keeps the user's what-ifs on the same objects the inference reads. None of them happened in the
// battle, so the inference takes every mon without them: left in, a CRIT toggle makes every past hit a crit,
// an edited EV rewrites our own mon's real stats, and the estimate bends to fit.
const stripPokemonEdits = (pokemon: CalcdexPokemon): CalcdexPokemon => {
  if (!pokemon) {
    return pokemon;
  }

  // the server's numbers for our own mon are exact, while spreadStats follow the Calcdex's nature/IV/EV
  // edits. they're recorded once, though, so a mon that can change forme (or has Transformed) keeps spreadStats
  const useServerStats = !!pokemon.serverStats?.atk && !pokemon.transformedForme && !pokemon.altFormes?.length;

  return {
    ...pokemon,
    criticalHit: false,
    useZ: false,
    useMax: !!pokemon.volatiles && 'dynamax' in pokemon.volatiles,
    dirtyAbility: null,
    dirtyItem: null,
    dirtyStatus: null,
    dirtyHp: null,
    dirtyBoosts: null,
    dirtyBoostedStat: null,
    dirtyBaseStats: null,
    dirtyTeraType: null,
    dirtyTypes: [],
    dirtyFaintCounter: null,
    moveOverrides: {},
    ...(useServerStats ? {
      spreadStats: {
        ...pokemon.serverStats,
        hp: pokemon.serverStats.hp || pokemon.spreadStats?.hp,
      },
    } : null),
  };
};

export const withoutCalcdexEdits = (
  state: CalcdexBattleState,
): CalcdexBattleState => {
  const output: CalcdexBattleState = {
    ...state,
    field: state.field && { ...state.field, dirtyWeather: null, dirtyTerrain: null },
  };

  (['p1', 'p2', 'p3', 'p4'] as CalcdexPlayerKey[]).forEach((key) => {
    const player = state[key];

    if (!player) {
      return;
    }

    output[key] = {
      ...player,
      pokemon: player.pokemon?.map(stripPokemonEdits),
      // ally effects a Singles battle has no ally to give
      side: player.side && state.gameType === 'Singles'
        ? {
          ...player.side,
          isFlowerGift: false,
          isFriendGuard: false,
          isBattery: false,
          isPowerSpot: false,
        }
        : player.side,
    };
  });

  return output;
};

/**
 * Puts each mon back at the level the battle log showed for it, since the Calcdex's level field is editable &
 * a battle sync doesn't overwrite it.
 */
export const withLoggedLevels = (
  state: CalcdexBattleState,
  stepQueue: string[],
): CalcdexBattleState => {
  const levels: Record<string, number> = {};

  (stepQueue || []).forEach((line) => {
    const [, type, ident, details] = line.split('|');

    if (!['switch', 'drag', 'replace', 'detailschange'].includes(type) || !ident || !details) {
      return;
    }

    // 'p2a: Chien-Pao' -> 'p2: Chien-Pao'
    levels[ident.replace(/^(p\d)[a-z]:/, '$1:')] = Number(/, L(\d+)/.exec(details)?.[1] || 100);
  });

  const output: CalcdexBattleState = { ...state };

  (['p1', 'p2', 'p3', 'p4'] as CalcdexPlayerKey[]).forEach((key) => {
    const player = state[key];

    if (player?.pokemon) {
      output[key] = {
        ...player,
        pokemon: player.pokemon.map((mon) => (levels[mon?.ident] ? { ...mon, level: levels[mon.ident] } : mon)),
      };
    }
  });

  return output;
};
