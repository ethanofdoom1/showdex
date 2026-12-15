import { createRequire } from 'node:module';
import path from 'node:path';
import {
 afterAll, beforeAll, describe, expect, it, vi,
} from 'vitest';
import { type CalcdexPokemon } from '@showdex/interfaces/calc';

// the real simulator's Dex (the client's is built from the same data), so no browser is needed:
// `../pokemon-showdown` is the sibling checkout the e2e harness runs against
const simDex = (() => {
  try {
    return createRequire(path.resolve(__dirname, '../../../../pokemon-showdown/package.json'))('./dist/sim').Dex;
  } catch {
    return null;
  }
})();

const format = 'gen9purehackmons';

describe.skipIf(!simDex)('their Mew, after our mon Transformed into it', () => {
  let applyPokemonMutation: typeof import('@showdex/utils/battle').applyPokemonMutation;
  let sanitizePokemon: typeof import('@showdex/utils/battle').sanitizePokemon;
  let syncPokemon: typeof import('./syncPokemon').syncPokemon;

  beforeAll(async () => {
    // the redux store (reached through these imports) reads `window` while loading; no host means no auth name
    vi.stubGlobal('window', {});
    vi.stubGlobal('Dex', simDex);
    ({ applyPokemonMutation, sanitizePokemon } = await import('@showdex/utils/battle'));
    ({ syncPokemon } = await import('./syncPokemon'));
  }, 90_000); // the first import of the store & dex is slow when other test files load alongside

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  // the client's view of Mew, which has only ever shown Recover
  const clientMew = {
    ident: 'p2: Mew',
    speciesForme: 'Mew',
    details: 'Mew',
    level: 100,
    hp: 100,
    maxhp: 100,
    moveTrack: [['Recover', 1]],
    volatiles: {},
  } as unknown as Showdown.Pokemon;
  const copied = ['Scald', 'Recover', 'Toxic', 'Ice Beam'];
  // what syncBattle hands their Mew while our Ditto is transformed into it
  const mutation = { ability: 'Magic Bounce', revealedMoves: copied } as unknown as Partial<CalcdexPokemon>;

  const sync = (previous: CalcdexPokemon, autoMoves: boolean) => syncPokemon(previous, { format, clientPokemon: clientMew, autoMoves });

  it.each([true, false])('lists all four copied moves and the ability (autoMoves %s)', { timeout: 60_000 }, (autoMoves) => {
    const synced = sync(sanitizePokemon(clientMew, format), autoMoves);

    applyPokemonMutation(synced, mutation);
    expect([...synced.moves].sort()).toEqual([...copied].sort());
    expect(synced.ability).toBe('Magic Bounce');
  });

  it.each([true, false])('keeps them on the next sync after our mon has left (autoMoves %s)', (autoMoves) => {
    const during = sync(sanitizePokemon(clientMew, format), autoMoves);

    applyPokemonMutation(during, mutation);

    // our Ditto switched out: nothing is handed over this time, and Mew's own tracker still says Recover only
    const after = sync(during, autoMoves);

    expect([...after.moves].sort()).toEqual([...copied].sort());
    expect(after.ability).toBe('Magic Bounce');
  });

  it('shows the control: a Mew nothing was handed has neither', () => {
    const untouched = sync(sanitizePokemon(clientMew, format), true);

    expect(untouched.moves).not.toEqual(expect.arrayContaining(copied));
    expect(untouched.ability).not.toBe('Magic Bounce');
  });
});
