import { describe, expect, it } from 'vitest';
import { type CalcdexPokemon } from '@showdex/interfaces/calc';
import { copyTransformTarget } from './copyTransformTarget';

const names = (table: Record<string, string>) => ({ get: (id: string) => (table[id] ? { name: table[id], exists: true } : { exists: false }) });
const dex = {
  moves: names({
    scald: 'Scald', recover: 'Recover', toxic: 'Toxic', icebeam: 'Ice Beam',
  }),
  abilities: names({ waterabsorb: 'Water Absorb', pressure: 'Pressure' }),
};
const target = {
  moves: ['scald', 'recover', 'toxic', 'icebeam'],
  ability: 'waterabsorb',
  baseAbility: 'pressure',
  stats: {
    atk: 150, def: 200, spa: 290, spd: 250, spe: 180,
  },
} as unknown as Showdown.ServerPokemon;
const copier = () => ({
  moves: ['Transform'],
  ability: 'Imposter',
  dirtyAbility: 'Huge Power',
  spreadStats: {
    hp: 301, atk: 1, def: 2, spa: 3, spd: 4, spe: 5,
  },
}) as unknown as CalcdexPokemon;

describe('copyTransformTarget()', () => {
  it('copies all of the target\'s moves and its current ability, clearing the guessed ability', () => {
    const mon = copier();

    copyTransformTarget(mon, target, dex, true);
    expect(mon.moves).toEqual(['Scald', 'Recover', 'Toxic', 'Ice Beam']);
    expect(mon.ability).toBe('Water Absorb');
    expect(mon.dirtyAbility).toBeNull();
  });

  it('takes the target\'s five non-HP stats exactly and keeps the copier\'s own HP', () => {
    const mon = copier();

    copyTransformTarget(mon, target, dex, true);
    expect(mon.spreadStats).toEqual({
      hp: 301, atk: 150, def: 200, spa: 290, spd: 250, spe: 180,
    });
  });

  it('leaves the stats alone when the target\'s stored stats are not what the request reports', () => {
    const mon = copier();

    copyTransformTarget(mon, target, dex, false);
    expect(mon.spreadStats).toEqual({
      hp: 301, atk: 1, def: 2, spa: 3, spd: 4, spe: 5,
    });
    expect(mon.moves).toEqual(['Scald', 'Recover', 'Toxic', 'Ice Beam']);
  });

  it('changes nothing it cannot name or read', () => {
    const mon = copier();

    copyTransformTarget(mon, { moves: ['nosuchmove'], stats: {} } as unknown as Showdown.ServerPokemon, dex, true);
    expect(mon.moves).toEqual(['Transform']);
    expect(mon.ability).toBe('Imposter');
    expect(mon.spreadStats.atk).toBe(1);
  });
});
