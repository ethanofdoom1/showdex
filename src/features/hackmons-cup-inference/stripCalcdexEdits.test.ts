import { describe, expect, it } from 'vitest';
import { type CalcdexBattleState, type CalcdexPokemon } from '@showdex/interfaces/calc';
import { withLoggedLevels, withoutCalcdexEdits } from './stripCalcdexEdits';

const state = (pokemon: Partial<CalcdexPokemon>): CalcdexBattleState => ({
  gameType: 'Singles',
  field: { dirtyWeather: 'Sun' },
  p1: { pokemon: [pokemon], side: { isFriendGuard: true, isReflect: true } },
} as unknown as CalcdexBattleState);

describe('withoutCalcdexEdits()', () => {
  const edited: Partial<CalcdexPokemon> = {
    ident: 'p1: Chien-Pao',
    criticalHit: true,
    useZ: true,
    useMax: true,
    dirtyItem: 'Choice Band' as CalcdexPokemon['dirtyItem'],
    dirtyBoosts: { atk: 6 } as CalcdexPokemon['dirtyBoosts'],
    dirtyHp: 1,
    serverStats: {
 hp: 235, atk: 187, def: 127, spa: 177, spd: 134, spe: 237,
},
    spreadStats: {
 hp: 300, atk: 300, def: 300, spa: 300, spd: 300, spe: 300,
},
    level: 100,
  };

  it('drops every what-if and takes our own stats from the server', () => {
    const live = state(edited);
    const output = withoutCalcdexEdits(live);

    expect(output.p1.pokemon[0]).toMatchObject({
      criticalHit: false,
      useZ: false,
      useMax: false,
      dirtyItem: null,
      dirtyBoosts: null,
      dirtyHp: null,
      spreadStats: edited.serverStats,
    });
    expect(output.field.dirtyWeather).toBeNull();
    expect(output.p1.side).toMatchObject({ isFriendGuard: false, isReflect: true });
    // the Calcdex's own state is left as the user set it
    expect(live.p1.pokemon[0].criticalHit).toBe(true);
  });

  it('keeps the calculated stats of a mon that can change forme', () => {
    const output = withoutCalcdexEdits(state({ ...edited, altFormes: ['Aegislash-Blade'] }));

    expect(output.p1.pokemon[0].spreadStats).toEqual(edited.spreadStats);
  });

  it('puts the level back to the one the log showed', () => {
    const output = withLoggedLevels(state(edited), ['|switch|p1a: Chien-Pao|Chien-Pao, L70, M|235/235']);

    expect(output.p1.pokemon[0].level).toBe(70);
  });
});
