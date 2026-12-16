/**
 * Re-runs the inference on a battle from the ledger: its log plus our recorded team, through the real parser
 * and search (bundled as the fixtures do), with no browser and no server.
 *
 * `node scripts/ledger-replay.mjs <part of a battle id> [species ...]`
 *
 * Prints each opponent mon's estimate, assumed modifiers, and every modelled hit with the range the model
 * gave it. Only what the log and the request say goes in: no presets and no Calcdex edits.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import webpack from 'webpack';
import { defaultDir, readJson } from './lib/ledger-files.mjs';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [wanted, ...species] = process.argv.slice(2);
const ledger = await readJson(path.join(process.env.LEDGER_DIR || defaultDir, 'ledger.json'));
const battles = Object.values(ledger?.battles || {}).filter((b) => wanted && b.battleId.includes(wanted));

if (battles.length !== 1) {
  console.error(wanted ? `${battles.length} battles match "${wanted}"` : 'usage: ledger-replay.mjs <part of a battle id> [species ...]');
  process.exit(1);
}

const [battle] = battles;

if (!battle.ownTeam?.length) {
  console.error('this battle has no ownTeam recorded (an older build): our side is unknown, so it cannot be replayed');
  process.exit(1);
}

const recorded = (key) => battle.ownTeam.filter((mon) => !!mon[key]).length;

if (recorded('ability') < battle.ownTeam.length || recorded('item') < battle.ownTeam.length - 1) {
  console.log(`WARNING: partial team record (${recorded('ability')} abilities, ${recorded('item')} items of ${battle.ownTeam.length}); outliers against our mons may be its fault`);
}

const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'showdex-ledger-replay-'));
const entryPath = path.join(tempDirectory, 'entry.mjs');
const battleShimPath = path.join(tempDirectory, 'battle-shim.mjs');
const calcShimPath = path.join(tempDirectory, 'calc-shim.mjs');
const inputPath = path.join(tempDirectory, 'battle.json');
const outputPath = path.join(tempDirectory, 'bundle.cjs');

const entrySource = String.raw`
import { readFileSync } from 'node:fs';
import { Generations } from '@smogon/calc';
import { calcPokemonSpreadStats } from '@showdex/utils/calc';
import { syncHackmonsInference } from '@showdex/features/hackmons-cup-inference/syncHackmonsInference';

const toId = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

// The client exposes both the current Dex tables and generation-specific tables.
const forGen = (gen) => {
  const generation = Generations.get(gen);
  const byId = (table) => ({ ...table, get: (id) => table.get(toId(id)) });

  return {
    ...generation,
    species: {
      ...generation.species,
      get: (id) => {
        const key = toId(id);

        // Gen 9 Hackmons Cup can roll Gmax formes, which calc only lists in Gen 8.
        return generation.species.get(key) || (key.endsWith('gmax') ? Generations.get(8).species.get(key) : undefined);
      },
    },
    abilities: byId(generation.abilities),
    items: byId(generation.items),
    moves: {
      get: (id) => {
        const move = generation.moves.get(toId(id));

        if (!move) {
          return move;
        }

        const {
          overrideOffensiveStat, overrideDefensiveStat, overrideOffensivePokemon, overrideDefensivePokemon, ...clientShaped
        } = move;
        const negativePriority = {
          trickroom: -7, roar: -6, whirlwind: -6, dragontail: -6, circlethrow: -6, teleport: -6, counter: -5,
          mirrorcoat: -5, avalanche: -4, revenge: -4, focuspunch: -3, beakblast: -3, shelltrap: -3, vitalthrow: -1,
        }[move.id];

        return { ...clientShaped, exists: true, ...(negativePriority ? { priority: negativePriority } : null) };
      },
      [Symbol.iterator]: () => generation.moves[Symbol.iterator](),
    },
  };
};

const battle = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const format = battle.format;
const gen = Number(/^gen(\d)/.exec(format)?.[1] || 9);
const dex = forGen(gen);
globalThis.Dex = { ...dex, forGen };
const own = new Map(battle.ownTeam.map((mon) => [mon.ident, mon]));
const sides = { p1: new Map(), p2: new Map() };

battle.stepQueue.forEach((line) => {
  const [, type, token, details] = line.split('|');
  const match = /^(p[12])[a-z]: (.+)$/.exec(token || '');

  if (['switch', 'drag', 'replace'].includes(type) && match && !sides[match[1]].has(match[2])) {
    const [speciesForme, ...rest] = details.split(', ');

    sides[match[1]].set(match[2], { speciesForme, level: Number(rest.find((part) => /^L\d+$/.test(part))?.slice(1) || 100), details });
  }
});

const ourKey = ['p1', 'p2'].find((key) => [...sides[key]].every(([name, mon]) => own.get('p1: ' + name)?.speciesForme === mon.speciesForme
  || own.get(key + ': ' + name)?.speciesForme === mon.speciesForme)) || 'p1';
const opponentKey = ourKey === 'p1' ? 'p2' : 'p1';
const name = (table, value) => table.get(value)?.name || value || '';
const zeroBoosts = { atk: 0, def: 0, spa: 0, spd: 0, spe: 0 };
const baseMon = (key, monName, speciesForme, level) => {
  const entry = dex.species.get(speciesForme);

  if (!entry) {
    throw new Error('unknown species ' + speciesForme);
  }

  return {
    calcdexId: key + ': ' + monName,
    ident: key + ': ' + monName,
    searchid: key + ': ' + monName + '|' + speciesForme,
    name: monName,
    speciesForme,
    level,
    playerKey: key,
    baseStats: { ...entry.baseStats },
    types: [...entry.types],
    status: '',
    boosts: { ...zeroBoosts },
    dirtyTypes: [],
    volatiles: {},
    moves: [],
  };
};

const ourMons = battle.ownTeam.map((mon) => {
  const monName = mon.ident.replace(/^p\d: /, '');
  const built = {
    ...baseMon(ourKey, monName, mon.speciesForme, mon.level),
    source: 'server',
    ability: name(dex.abilities, mon.ability),
    item: name(dex.items, mon.item),
    nature: mon.nature,
    ivs: mon.ivs,
    evs: mon.evs,
    serverStats: mon.stats,
    spreadStats: mon.stats,
    moves: mon.moves,
  };

  return { ...built, hp: mon.stats.hp, maxhp: mon.stats.hp };
});
const theirMons = [...sides[opponentKey]].map(([monName, mon]) => {
  const built = {
    ...baseMon(opponentKey, monName, mon.speciesForme, mon.level),
    source: 'client',
    ability: '',
    item: '',
    nature: 'Hardy',
    ivs: { hp: 31, atk: 31, def: 31, spa: 31, spd: 31, spe: 31 },
    evs: { hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 },
    hp: 100,
    maxhp: 100,
  };

  return { ...built, spreadStats: calcPokemonSpreadStats(format, built) };
});
const player = (pokemon) => ({ active: true, selectionIndex: 0, activeIndices: [0], pokemon, side: {} });
const state = {
  operatingMode: 'battle', battleId: battle.battleId, gen, format, legacy: false, gameType: 'Singles', playerCount: 2,
  playerKey: ourKey, authPlayerKey: ourKey, opponentKey, field: { isGravity: false }, sheetsNonce: '',
  [ourKey]: player(ourMons), [opponentKey]: player(theirMons),
};
const knownTeam = battle.ownTeam.map((mon) => ({
  ident: mon.ident.replace(/^p\d/, ourKey),
  details: mon.speciesForme + ', L' + mon.level + (mon.gender && mon.gender !== 'N' ? ', ' + mon.gender : ''),
  ability: mon.ability,
  item: mon.item,
  moves: mon.moves,
}));
const output = syncHackmonsInference(state, battle.stepQueue, knownTeam);
const wanted = (battle.species || []).map(toId);

theirMons.forEach((mon) => {
  const result = output[mon.calcdexId];

  if (!result?.estimate?.matches?.length || (wanted.length && !wanted.includes(toId(mon.speciesForme)))) {
    return;
  }

  const { estimate } = result;
  const matchLine = (m) => 't' + m.turn + ' ' + m.moveName + ' saw ' + m.observedDamage + ' model ' + JSON.stringify(m.rollRange || null)
    + (m.outlier ? '  <- ' + m.outlier : '') + (m.explainedBy ? '  (via ' + m.explainedBy + ')' : '') + (m.error ? '  ' + m.error : '');

  console.log('\n== ' + mon.speciesForme + ' L' + mon.level + ': ' + estimate.nature + ' ' + JSON.stringify(estimate.evs) + ' ivs ' + JSON.stringify(estimate.ivs) + ' (' + estimate.confidence + ')');
  estimate.matches.forEach((m) => console.log('   ' + matchLine(m)));
  (estimate.inferredModifiers || []).forEach((m) => {
    console.log('   ' + (m.adopted ? 'likely' : 'possible') + ' ' + m.modifier.id + ' (' + m.modifier.representative + ')');

    if (!m.adopted) {
      (m.candidateMatches || []).forEach((match) => console.log('     ' + matchLine(match)));
    }
  });
  console.log('   ' + (estimate.unexplainedOutliers || []).length + ' unexplained outliers');
});
`;

const compile = (config) => new Promise((resolve, reject) => {
  webpack(config, (error, stats) => {
    if (error || stats?.hasErrors()) {
      reject(error || new Error(stats.toString('errors-only')));
    } else {
      resolve();
    }
  });
});

try {
  const calc = (file) => path.join(repoRoot, 'src/utils/calc', file);

  await writeFile(inputPath, JSON.stringify({ ...battle, species }));
  await writeFile(entryPath, entrySource);
  await writeFile(calcShimPath, ['calcPokemonSpreadStats', 'createSmogonField', 'createSmogonMove', 'createSmogonPokemon']
    .map((file) => `export { ${file} } from '${calc(`${file}.ts`)}';`).join('\n'));
  await writeFile(battleShimPath, ['cloneBattleState:clonePlayerSide', 'countRuinAbilities:countRuinAbilities', 'ruinAbilitiesActive:ruinAbilitiesActive']
    .map((pair) => pair.split(':'))
    .map(([file, symbol]) => `export { ${symbol} } from '${path.join(repoRoot, 'src/utils/battle', `${file}.ts`)}';`).join('\n'));
  await compile({
    mode: 'production',
    target: 'node',
    entry: entryPath,
    output: { path: tempDirectory, filename: path.basename(outputPath) },
    resolve: {
      alias: {
        '@showdex/utils/battle$': battleShimPath,
        '@showdex/utils/calc$': calcShimPath,
        '@showdex': path.join(repoRoot, 'src'),
      },
      modules: [path.join(repoRoot, 'node_modules'), 'node_modules'],
      extensions: ['.ts', '.tsx', '.js', '.jsx', '.json'],
    },
    module: {
      rules: [{
        test: /\.(?:[cm]?[jt]sx?)$/i,
        exclude: /node_modules/,
        use: { loader: 'swc-loader', options: { jsc: { parser: { syntax: 'typescript', tsx: true } }, module: { type: 'es6' } } },
      }],
    },
    optimization: { minimize: false },
    performance: { hints: false },
    devtool: false,
    plugins: [new webpack.DefinePlugin({ __DEV__: 'false' })],
  });

  const { stdout } = await execFileAsync(process.execPath, [outputPath, inputPath], { maxBuffer: 64 * 1024 * 1024 });

  console.log(stdout.split('\n').filter((line) => /^(== | {3})/.test(line)).join('\n'));
} catch (error) {
  console.error(String(error?.stderr || error?.message || error).slice(-3000));
  process.exitCode = 1;
} finally {
  await rm(tempDirectory, { recursive: true, force: true });
}
