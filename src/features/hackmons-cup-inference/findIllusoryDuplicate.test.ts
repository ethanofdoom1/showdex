import { createRequire } from 'node:module';
import path from 'node:path';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

// the real simulator's Dex (see syncPokemon.transform.test.ts); the format below is its [Gen 9] Hackmons Cup,
// whose rules are only `HP Percentage Mod`: no Illusion Level Mod, no Species Clause
const simDex = (() => {
  try {
    return createRequire(path.resolve(__dirname, '../../../../pokemon-showdown/package.json'))('./dist/sim').Dex;
  } catch {
    return null;
  }
})();

const format = 'gen9hackmonscup';

type Mon = { calcdexId: string; speciesForme: string; level: number; hp: number; gender?: 'M' | 'F' | 'N'; };

describe.skipIf(!simDex)('findIllusoryDuplicate()', () => {
  let findIllusoryDuplicate: typeof import('./findIllusoryDuplicate').findIllusoryDuplicate;
  let generatedLevelsOf: typeof import('./generatedLevel').generatedLevelsOf;
  let levelOf: (species: string) => number;

  beforeAll(async () => {
    vi.stubGlobal('window', {});
    vi.stubGlobal('Dex', simDex);
    ({ findIllusoryDuplicate } = await import('./findIllusoryDuplicate'));
    ({ generatedLevelsOf } = await import('./generatedLevel'));
    levelOf = (species) => generatedLevelsOf(simDex.forGen(9), species)[0];
  }, 90_000);

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  const mon = (species: string, level = levelOf(species), hp = 100): Mon => ({
    calcdexId: `p2-${species}-${level}`,
    speciesForme: species,
    level,
    hp,
    gender: 'N',
  });

  // five others already seen, plus a sixth that is Zoroark under Mew's name at Zoroark's own level
  const others = () => ['Kingambit', 'Toxapex', 'Volcarona', 'Weavile', 'Dondozo'].map((species) => mon(species));

  it('has two generated levels to tell apart (the disguise carries Zoroark\'s, not Mew\'s)', () => {
    expect(levelOf('Zoroark')).not.toBe(levelOf('Mew'));
  });

  it('shows why the old dedupe never fired here: details differ by level, and its lookup was level-blind', async () => {
    const { detectPokemonDetails } = await import('@showdex/utils/battle/detectPokemonDetails');
    const copy = mon('Mew', levelOf('Zoroark'));
    const real = mon('Mew');
    const id = (pokemon: Mon, ignoreLevel = false) => detectPokemonDetails(pokemon, { format, normalizeForme: true, ignoreLevel });

    // pairing by id found no pair ...
    expect(id(copy)).not.toBe(id(real));
    // ... and even a pair's id (with its level) matched nothing when looked up level-blind
    expect(id(real)).toMatch(/, L\d+/);
    expect(id(real, true)).not.toBe(id(real));
  });

  it.each(['disguise seen first', 'real Mew seen first'])('drops the disguise, not the real Mew (%s)', (order) => {
    const copy = mon('Mew', levelOf('Zoroark'));
    const real = mon('Mew');
    const roster = order === 'disguise seen first' ? [...others(), copy, real] : [...others(), real, copy];

    // a 7th client entry arrives on a full side: the last one is what is being synced
    const dropped = findIllusoryDuplicate(roster, {
      format,
      active: [copy],
      incoming: roster[roster.length - 1],
      full: true,
      speciesClause: false,
    });

    expect(dropped).toBe(copy);
  });

  it('drops the disguise even when the real Mew is the one on the field', () => {
    const copy = mon('Mew', levelOf('Zoroark'));
    const real = mon('Mew');
    const roster = [...others(), copy, real];

    expect(findIllusoryDuplicate(roster, {
      format, active: [real], incoming: real, full: true, speciesClause: false,
    })).toBe(copy);
  });

  it('does nothing while the side still has room', () => {
    const roster = [...others().slice(0, 3), mon('Mew', levelOf('Zoroark')), mon('Mew')];

    expect(findIllusoryDuplicate(roster, {
      format, active: [], incoming: roster[4], full: false, speciesClause: false,
    })).toBeNull();
  });

  it('does nothing when no species repeats', () => {
    const roster = [...others(), mon('Mew')];

    expect(findIllusoryDuplicate(roster, {
      format, active: [], incoming: roster[5], full: true, speciesClause: false,
    })).toBeNull();
  });

  it('still pairs exact copies at level below 100, which the old id lookup could never remove', () => {
    const copy = mon('Mew');
    const real = { ...mon('Mew'), calcdexId: 'p2-Mew-again' };
    const roster = [...others(), copy, real];

    // identical details: the older entry goes when the incoming one looks like the later
    expect(findIllusoryDuplicate(roster, {
      format, active: [], incoming: real, full: true, speciesClause: false,
    })).toBe(copy);
  });
});
