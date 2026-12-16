/**
 * Deterministic offline fixtures for the Hackmons spread-inference fit.
 *
 * Bundles the REAL `inferHackmonsSpread()` (same webpack + shim trick as
 * `l2-search-equivalence.mjs`) and runs it against fixed synthetic damage/speed events -- no
 * Showdown server, no browser, no random rolls. Every case is reproducible byte-for-byte, which is
 * what the live `e2e-custom-hackmons-debug.mjs` harness can't offer (its battles are unseeded).
 *
 * `MODE=fixtures` (default) runs the frozen fixture set; `MODE=sweep` runs the observation-pair
 * sweep used to construct them.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import webpack from 'webpack';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'showdex-fit-fixtures-'));
const entryPath = path.join(tempDirectory, 'entry.mjs');
const battleShimPath = path.join(tempDirectory, 'battle-shim.mjs');
const calcShimPath = path.join(tempDirectory, 'calc-shim.mjs');
const outputPath = path.join(tempDirectory, 'bundle.cjs');
const mode = process.env.MODE || 'fixtures';

const entrySource = String.raw`
import { Generations, calculate } from '@smogon/calc';
import { calcPokemonSpreadStats, createSmogonField, createSmogonMove, createSmogonPokemon } from '@showdex/utils/calc';
import { inferHackmonsSpread } from '@showdex/features/hackmons-cup-inference/inferHackmonsSpread';
import { buildModifierSelectionPayload } from '@showdex/features/hackmons-cup-inference/modifierSelection';

globalThis.Dex = {
  forGen: (gen) => {
    const generation = Generations.get(gen);

    return {
      ...generation,
      species: {
        ...generation.species,
        get: (id) => generation.species.get(String(id).toLowerCase().replace(/[^a-z0-9]+/g, '')),
      },
      // the live client Dex has no override* move fields (see determineMoveTargets.ts); a shim that
      // keeps them hides every live bug that reads them off the Dex
      moves: {
        get: (id) => {
          // the client's get() takes a name as readily as an id ('Triple Axel'); calc's only an id
          const move = generation.moves.get(String(id).toLowerCase().replace(/[^a-z0-9]+/g, ''));

          if (!move) {
            return move;
          }

          const {
            overrideOffensiveStat, overrideDefensiveStat, overrideOffensivePokemon, overrideDefensivePokemon, ...clientShaped
          } = move;

          // @smogon/calc's data has no negative priorities; the client's (the sim's) does
          const negativePriority = {
            trickroom: -7, roar: -6, whirlwind: -6, dragontail: -6, circlethrow: -6, teleport: -6, counter: -5,
            mirrorcoat: -5, avalanche: -4, revenge: -4, focuspunch: -3, beakblast: -3, shelltrap: -3, vitalthrow: -1,
          }[move.id];

          // ... and every real move's client entry exists, which calc's data has no field for -- every
          // util gated on it (getMoveOverrideDefaults: hit counts, per-hit powers; getDynamicMoveType,
          // getMaxMove, ...) silently returned nothing offline
          return { ...clientShaped, exists: true, ...(negativePriority ? { priority: negativePriority } : null) };
        },
        [Symbol.iterator]: () => generation.moves[Symbol.iterator](),
      },
    };
  },
};

const MODE = ${JSON.stringify(mode)};
const stats = (hp, atk, def, spa, spd, spe) => ({ hp, atk, def, spa, spd, spe });
const zeroStats = stats(0, 0, 0, 0, 0, 0);
const fullIvs = stats(31, 31, 31, 31, 31, 31);

const SPECIES = {
  // bulky physical wall -- Body Slam off it is a SMALL absolute number
  Vaporeon: { base: stats(130, 65, 60, 110, 95, 65), types: ['Water'], evs: stats(252, 0, 252, 0, 4, 0), nature: 'Bold', maxhp: 471 },
  // paper-thin -- the SAME move off it is a LARGE absolute number
  'Deoxys-Attack': { base: stats(50, 180, 20, 180, 20, 150), types: ['Psychic'], evs: stats(0, 0, 0, 0, 0, 0), nature: 'Serious', maxhp: 251 },
  Mew: { base: stats(100, 100, 100, 100, 100, 100), types: ['Psychic'], evs: stats(0, 0, 0, 0, 0, 0), nature: 'Serious', maxhp: 341 },
};

const pokemon = ({ side, name, calcdexId, moves }) => {
  const spec = SPECIES[name];

  return {
    calcdexId,
    ident: side + ': ' + name,
    searchid: side + ': ' + name,
    name,
    speciesForme: name,
    playerKey: side,
    source: 'server',
    level: 100,
    baseStats: spec.base,
    types: spec.types,
    ability: 'Pressure',
    item: 'Leftovers',
    hp: spec.maxhp,
    maxhp: spec.maxhp,
    status: '',
    nature: spec.nature,
    ivs: fullIvs,
    evs: spec.evs,
    boosts: zeroStats,
    dirtyTypes: [],
    moves,
    volatiles: {},
  };
};

const createState = (suffix) => {
  const vaporeon = pokemon({ side: 'p1', name: 'Vaporeon', calcdexId: 'p1-vaporeon-' + suffix, moves: ['Waterfall', 'Recover'] });
  const deoxys = pokemon({ side: 'p1', name: 'Deoxys-Attack', calcdexId: 'p1-deoxys-' + suffix, moves: ['Psycho Boost', 'Recover'] });
  const mew = pokemon({ side: 'p2', name: 'Mew', calcdexId: 'p2-mew-' + suffix, moves: ['Body Slam', 'Crunch', 'Thunderbolt', 'Bullet Seed'] });

  return {
    operatingMode: 'battle', battleId: 'fit-fixture-' + suffix, gen: 9, format: 'gen9hackmonscup',
    legacy: false, gameType: 'Singles', playerCount: 2, playerKey: 'p1', authPlayerKey: 'p1', opponentKey: 'p2',
    field: { isGravity: false }, sheetsNonce: '',
    p1: { active: true, selectionIndex: 0, activeIndices: [0], pokemon: [vaporeon, deoxys], side: {} },
    p2: { active: true, selectionIndex: 0, activeIndices: [0], pokemon: [mew], side: {} },
  };
};

// Mew (p2) attacks a p1 target. the target field picks which p1 mon takes the hit.
const damageEvent = ({ id, turn, moveName, damage, target = 'Vaporeon', crit = false, hits, ko = false, effectiveness = 'neutral' }) => {
  const maxHp = SPECIES[target].maxhp;

  return {
    eventType: 'damage', id, turn,
    attackerKey: 'p2', defenderKey: 'p1',
    attackerId: 'p2a: Mew', defenderId: 'p1a: ' + target,
    attackerName: 'p2: Mew', defenderName: 'p1: ' + target,
    moveName, damage,
    attackerStartHp: SPECIES.Mew.maxhp, attackerMaxHp: SPECIES.Mew.maxhp,
    startHp: maxHp, endHp: ko ? 0 : Math.max(1, maxHp - damage), maxHp,
    crit, hits, effectiveness, rawLine: '|-damage|',
  };
};

// PERCENT-HP path: Showdown reports the OPPONENT's HP as ceil(100*hp/maxhp) (sim/pokemon.ts:2077),
// clamped to 99 below full, while our own side is exact. So events where WE attack the opponent -- the
// ones that constrain their HP/Def/SpD -- carry a quantized observation. Vaporeon attacks Mew here.
const percentState = (suffix) => {
  const state = createState(suffix);

  return { ...state, rules: { hpPercentage: true } };
};

const percentDamageEvent = ({ id, turn, moveName, startPercent, endPercent }) => ({
  eventType: 'damage', id, turn,
  attackerKey: 'p1', defenderKey: 'p2',
  attackerId: 'p1a: Vaporeon', defenderId: 'p2a: Mew',
  attackerName: 'p1: Vaporeon', defenderName: 'p2: Mew',
  moveName, damage: startPercent - endPercent,
  attackerStartHp: SPECIES.Vaporeon.maxhp, attackerMaxHp: SPECIES.Vaporeon.maxhp,
  startHp: startPercent, endHp: endPercent, maxHp: 100,
  crit: false, effectiveness: 'neutral', rawLine: '|-damage|',
});

const speedEvent = ({ id, turn, moveName = 'Body Slam', slowerMoveName = 'Waterfall' }) => ({
  eventType: 'speed', id, turn,
  attackerKey: 'p2', defenderKey: 'p1',
  attackerId: 'p2a: Mew', defenderId: 'p1a: Vaporeon',
  attackerName: 'p2: Mew', defenderName: 'p1: Vaporeon',
  moveName, slowerMoveName, rawLine: '|move|',
});

const report = (name, events, makeState = createState) => {
  const state = makeState(name);
  const output = inferHackmonsSpread(state, events, 0);
  const mon = Object.values(output)[0] || {};
  const estimate = mon.estimate || {};
  const matches = estimate.matches || [];

  const natureMod = { Adamant: 1.1, Lonely: 1.1, Brave: 1.1, Naughty: 1.1, Bold: 0.9, Modest: 0.9, Calm: 0.9, Timid: 0.9 };
  const atkStat = estimate.ivs && estimate.evs
    ? Math.floor((Math.floor(((2 * 100 + estimate.ivs.atk + Math.floor(estimate.evs.atk / 4)) * 100) / 100) + 5) * (natureMod[estimate.nature] || 1))
    : null;

  return {
    name,
    atkStat,
    nature: estimate.nature || null,
    ivs: estimate.ivs || null,
    evs: estimate.evs || null,
    confidence: estimate.confidence || null,
    score: typeof estimate.score === 'number' ? Number(estimate.score.toFixed(6)) : null,
    ignoredEventCount: mon.ignoredEventCount ?? null,
    outliers: matches.filter((m) => !!m.outlier).length,
    events: matches.map((m) => ({
      move: m.moveName,
      observed: m.observedDamage,
      range: m.rollRange || null,
      outlier: m.outlier || null,
      logLikelihood: typeof m.logLikelihood === 'number' ? Number(m.logLikelihood.toFixed(6)) : null,
      error: m.error || null,
    })),
  };
};

// FORWARD ORACLE -- independent of the search: given an explicit Mew spread, what damage rolls does
// Body Slam actually produce against each target? Used to prove a fixture's observation pair is
// jointly FEASIBLE (some single spread covers both) before freezing anything about it.
const forwardRolls = (spread, target) => {
  const state = createState('forward');
  const mew = { ...state.p2.pokemon[0], nature: spread.nature, ivs: spread.ivs, evs: spread.evs };
  const defender = state.p1.pokemon.find((p) => p.speciesForme === target);
  const field = createSmogonField(state.format, state.gameType, state.field, state.p2, state.p1, [state.p1, state.p2]);
  const attacker = createSmogonPokemon(state.format, state.gameType, mew, 'Body Slam', defender);
  const smogonDefender = createSmogonPokemon(state.format, state.gameType, defender, null, mew);
  const [move] = createSmogonMove(state.format, mew, 'Body Slam', defender, field) || [];
  const result = calculate(Dex.forGen(9), attacker, smogonDefender, move, field, { hitBasePowers: null, excludeHazardsDamage: true, excludeEotDamage: true });
  const damage = result?.damage;

  return Array.isArray(damage) ? damage.filter((v) => typeof v === 'number') : [damage];
};

// FORWARD ORACLE for any move at an explicit base power (independent of the search): the rolls the
// given Mew spread produces. The calc doubles Payback (moving last) and Bolt Beak/Fishious Rend
// (moving first) on its own from Speed, so the oracle pins the ORDER that doesn't double -- via raw
// Speed, which nothing else in those moves reads -- and the asked-for power is exactly what it uses.
const forwardMoveRolls = (spread, moveName, basePower, target, patches = {}) => {
  const state = createState('forward-move');
  const mew = { ...state.p2.pokemon[0], ...spread, ...patches.attacker };
  const defender = { ...state.p1.pokemon.find((p) => p.speciesForme === target), ...patches.defender };
  const field = createSmogonField(state.format, state.gameType, state.field, state.p2, state.p1, [state.p1, state.p2]);
  const attacker = createSmogonPokemon(state.format, state.gameType, mew, moveName, defender);
  const smogonDefender = createSmogonPokemon(state.format, state.gameType, defender, null, mew);
  const neutralOrder = { Payback: 'first', 'Bolt Beak': 'last', 'Fishious Rend': 'last' }[moveName];

  if (neutralOrder) {
    attacker.rawStats.spe = neutralOrder === 'first' ? 9999 : 1;
    smogonDefender.rawStats.spe = neutralOrder === 'first' ? 1 : 9999;
  }

  const withBp = { ...mew, moveOverrides: { [moveName]: { basePower } } };
  const [move] = createSmogonMove(state.format, withBp, moveName, defender, field) || [];
  const result = calculate(Dex.forGen(9), attacker, smogonDefender, move, field, { hitBasePowers: null, excludeHazardsDamage: true, excludeEotDamage: true });

  return result.damage.filter((v) => typeof v === 'number');
};

const results = [];
let FAILED = false;

if (MODE === 'forward') {
  const natures = ['Adamant', 'Serious', 'Modest'];
  const natureMod = { Adamant: 1.1, Serious: 1, Modest: 0.9 };
  const atkStat = (iv, ev, nature) => Math.floor((Math.floor(((2 * 100 + iv + Math.floor(ev / 4)) * 100) / 100) + 5) * natureMod[nature]);
  const ivList = Array.from({ length: 32 }, (_, i) => i);
  const evList = Array.from({ length: 64 }, (_, i) => i * 4);
  const seenStats = new Set();

  for (const nature of natures) {
    for (const iv of ivList) {
      for (const ev of evList) {
        const stat = atkStat(iv, ev, nature);

        if (seenStats.has(stat)) {
          continue;
        }

        seenStats.add(stat);
        const spread = { nature, ivs: { ...fullIvs, atk: iv }, evs: { ...stats(0, 0, 0, 0, 0, 0), atk: ev } };
        const vap = forwardRolls(spread, 'Vaporeon');
        const deo = forwardRolls(spread, 'Deoxys-Attack');
        results.push({
          nature, atkIv: iv, atkEv: ev, atkStat: stat,
          vaporeon: [Math.min(...vap), Math.max(...vap)],
          deoxys: [Math.min(...deo), Math.max(...deo)],
          vaporeonRolls: vap,
          deoxysRolls: deo,
        });
      }
    }
  }
} else if (MODE === 'window') {
  // TRUNCATION FIXTURE. All four hits are Body Slam, so all four land in the same 'def' scoring
  // category and selectScoringEvents()'s .slice(-MaxScoredEventsPerCategory) keeps only the last
  // three. Forward oracle (MODE=forward): the Deoxys hit at 268 is consistent with only 14 Atk
  // stats (>= 284), while the three Vaporeon hits 79/80/81 are jointly consistent with 46 stats
  // (266..312); ten stats satisfy all four. A fit that ignores the turn-1 hit is therefore free to
  // land in the loose band and strand it outside its own roll range.
  results.push(report('stale-window', [
    damageEvent({ id: 'w1', turn: 1, moveName: 'Body Slam', damage: 195, target: 'Deoxys-Attack' }),
    damageEvent({ id: 'w2', turn: 2, moveName: 'Body Slam', damage: 57, target: 'Vaporeon' }),
    damageEvent({ id: 'w3', turn: 3, moveName: 'Body Slam', damage: 57, target: 'Vaporeon' }),
    damageEvent({ id: 'w4', turn: 4, moveName: 'Body Slam', damage: 57, target: 'Vaporeon' }),
  ]));
  // REPEAT WEIGHTING. Three identical Vaporeon hits at 59 plus one Deoxys hit at 202. The exact
  // collapse weights the repeated group x3, whose likelihood argmax is Atk stat 213; counting the
  // group once instead (i.e. dropping the count multiplier) moves it to 225. Derived from the
  // MODE=forward oracle over all 143 reachable Atk stats, independent of the search.
  results.push(report('repeat-weighting', [
    damageEvent({ id: 'r1', turn: 1, moveName: 'Body Slam', damage: 59, target: 'Vaporeon' }),
    damageEvent({ id: 'r2', turn: 2, moveName: 'Body Slam', damage: 59, target: 'Vaporeon' }),
    damageEvent({ id: 'r3', turn: 3, moveName: 'Body Slam', damage: 59, target: 'Vaporeon' }),
    damageEvent({ id: 'r4', turn: 4, moveName: 'Body Slam', damage: 202, target: 'Deoxys-Attack' }),
  ]));
  // control: identical observations, the odd one out moved LAST so it sits inside the window
  results.push(report('stale-window-control', [
    damageEvent({ id: 'c1', turn: 1, moveName: 'Body Slam', damage: 57, target: 'Vaporeon' }),
    damageEvent({ id: 'c2', turn: 2, moveName: 'Body Slam', damage: 57, target: 'Vaporeon' }),
    damageEvent({ id: 'c3', turn: 3, moveName: 'Body Slam', damage: 57, target: 'Vaporeon' }),
    damageEvent({ id: 'c4', turn: 4, moveName: 'Body Slam', damage: 195, target: 'Deoxys-Attack' }),
  ]));
} else if (MODE === 'percent') {
  // Vaporeon Waterfall into Mew, three hits down the HP bar. Same move, same attacker, same target --
  // so a single Mew HP/SpD-consistent spread must explain all three. The observed percent for a given
  // raw damage depends on WHERE in the bar the hit landed, which the current single-Math.round model
  // cannot represent.
  results.push(report('percent-hp-defender', [
    percentDamageEvent({ id: 'p1', turn: 1, moveName: 'Waterfall', startPercent: 100, endPercent: 89 }),
    percentDamageEvent({ id: 'p2', turn: 2, moveName: 'Waterfall', startPercent: 89, endPercent: 79 }),
    percentDamageEvent({ id: 'p3', turn: 3, moveName: 'Waterfall', startPercent: 79, endPercent: 68 }),
  ], percentState));
} else if (MODE === 'latency') {
  // cost curve: repeated hits with IDENTICAL damage context (same move, same target, same snapshot)
  // differ only by event id, so every one of them currently pays its own calculate() per candidate
  const build = (n) => Array.from({ length: n }, (_, i) => damageEvent({
    id: 'l' + i, turn: i + 1, moveName: 'Body Slam', damage: 70, target: 'Vaporeon',
  }));

  // (a) identical context AND identical observed damage -- an exact likelihood collapse can merge them
  // MIN OF 5. Wall-clock timing is not deterministic even though the OUTPUT is: repeated runs of
  // identical code measured 62 ms and 84 ms for the same case. The minimum is the standard robust
  // estimator for a microbenchmark -- it filters scheduler noise, which can only ever add time.
  const timeIt = (label, events, makeState) => {
    let best = Infinity;
    let out = null;

    for (let i = 0; i < 5; i++) {
      const started = Date.now();
      out = report(label + '-' + i, events, makeState);
      best = Math.min(best, Date.now() - started);
    }

    return { ms: best, out };
  };

  for (const n of [1, 3, 6, 12, 24, 48]) {
    const { ms, out } = timeIt('latency-' + n, build(n));
    results.push({ kind: 'identical', events: n, ms, outliers: out.outliers, nature: out.nature, evs: out.evs.atk, ivs: out.ivs.atk });
  }

  // (b) identical context, DISTINCT observed damage -- the likelihood terms cannot merge, but every
  // event shares one damage context, so a context-keyed roll cache still collapses the calculate()s.
  // This is the case the rollKey re-key targets; observations cycle within a real roll range.
  const spread = [66, 67, 68, 69, 70, 71, 72, 73];
  const buildDistinct = (n) => Array.from({ length: n }, (_, i) => damageEvent({
    id: 'd' + i, turn: i + 1, moveName: 'Body Slam', damage: spread[i % spread.length], target: 'Vaporeon',
  }));

  for (const n of [1, 3, 6, 12, 24, 48]) {
    const { ms, out } = timeIt('latency-distinct-' + n, buildDistinct(n));
    results.push({ kind: 'distinct', events: n, ms, outliers: out.outliers, nature: out.nature, evs: out.evs.atk, ivs: out.ivs.atk });
  }
} else if (MODE === 'modifiers') {
  // MULTI-HYPOTHESIS FIXTURE (architect-owned; slice 8). ONE Body Slam whose observed 115 is
  // unreachable by ANY of Mew's 143 reachable Atk stats at x1 (MODE=forward oracle, re-derived
  // 2026-08-23: 0 stats cover 115 at x1, 34 at x1.3, 47 at x1.5, 37 at x2). A single supporting
  // event can never be ADOPTED (adoption needs >= 2), so every surviving class lands in possible
  // -- the exact multi-chip situation the UI must let the user switch between, and the one live
  // unseeded battles cannot be made to produce on demand.
  const modifierEvents = [
    damageEvent({ id: 'mod1', turn: 1, moveName: 'Body Slam', damage: 115, target: 'Vaporeon' }),
  ];

  // the candidate's item must be UNKNOWN for item-slot classes to be proposed at all
  // (candidateItemPinned(): a known item pins the slot), which is the state a Hackmons opponent is
  // actually in before it reveals one
  const modifierBaseState = createState('modifiers');
  const modifierState = {
    ...modifierBaseState,
    p2: {
      ...modifierBaseState.p2,
      pokemon: modifierBaseState.p2.pokemon.map((mon) => ({ ...mon, item: '', dirtyItem: null })),
    },
  };
  const modifierOutput = inferHackmonsSpread(modifierState, modifierEvents, 0);
  const modifierMon = Object.values(modifierOutput)[0] || {};
  const modifierEstimate = modifierMon.estimate || {};
  const mods = modifierEstimate.inferredModifiers || [];

  const clauses = [];
  const clause = (id, ok, detail) => clauses.push({ id, ok: !!ok, detail });

  const fullSpread = (spread) => !!spread
    && typeof spread.nature === 'string'
    && ['hp', 'atk', 'def', 'spa', 'spd', 'spe'].every((s) => (
      typeof spread.ivs?.[s] === 'number' && typeof spread.evs?.[s] === 'number'
    ));

  const inRange = (match) => Array.isArray(match?.rollRange)
    && match.rollRange.length === 2
    && match.observedDamage >= match.rollRange[0]
    && match.observedDamage <= match.rollRange[1];

  // M1 -- the fixture actually reaches the multi-hypothesis branch (guards every "for all" below)
  clause('M1-two-unadopted-hypotheses', mods.length >= 2 && mods.every((m) => m.adopted === false), {
    count: mods.length,
    ids: mods.map((m) => m.modifier?.id),
    adopted: mods.map((m) => m.adopted),
  });

  // M2 -- both slots are represented, so "clicking the ability one must clear the item one" is a
  // situation this fixture can actually distinguish
  const slots = [...new Set(mods.map((m) => m.modifier?.slot))].sort();
  clause('M2-both-slots-proposed', slots.includes('item') && slots.includes('ability'), { slots });

  // M3 -- every hypothesis publishes a COMPLETE spread (the UI overrides the whole set from it)
  clause('M3-complete-candidate-spreads', mods.length >= 2 && mods.every((m) => fullSpread(m.candidateSpread)), {
    spreads: mods.map((m) => ({ id: m.modifier?.id, nature: m.candidateSpread?.nature, atkEv: m.candidateSpread?.evs?.atk, atkIv: m.candidateSpread?.ivs?.atk })),
  });

  // M4 -- every hypothesis publishes its OWN per-event matches, one per input event
  clause('M4-candidate-matches-per-event', mods.length >= 2 && mods.every((m) => (
    Array.isArray(m.candidateMatches)
      && m.candidateMatches.length === modifierEvents.length
      && m.candidateMatches.every((match, i) => (
        match?.eventId === modifierEvents[i].id
          && Number.isFinite(match?.logLikelihood)
          && Array.isArray(match?.rollRange)
          && match.rollRange.length === 2
          && match.observedDamage === modifierEvents[i].damage
      ))
  )), {
    lengths: mods.map((m) => (Array.isArray(m.candidateMatches) ? m.candidateMatches.length : null)),
    eventCount: modifierEvents.length,
  });

  // M5 -- under its OWN hypothesis, each suggestion's supporting event is IN RANGE and carries no
  // outlier: the debug row a user sees after clicking that chip shows a consistent damage fit
  clause('M5-supporting-events-consistent', mods.length >= 2 && mods.every((m) => (
    (m.supportingEventIds || []).length > 0
      && (m.supportingEventIds || []).every((eventId) => {
        const match = (m.candidateMatches || []).find((candidate) => candidate?.eventId === eventId);

        return inRange(match) && !match?.outlier;
      })
  )), {
    rows: mods.map((m) => ({
      id: m.modifier?.id,
      supporting: m.supportingEventIds,
      matches: (m.candidateMatches || []).map((match) => ({ eventId: match?.eventId, observed: match?.observedDamage, range: match?.rollRange, outlier: match?.outlier || null })),
    })),
  });

  // M6 -- DISCRIMINATION (clause CORRECTED 2026-08-24, see below). Each hypothesis must have been
  // fitted independently: its spread must differ from another hypothesis's, and its modelled range
  // for the event must differ from the PUBLISHED (neutral) estimate's range for that same event.
  //
  // The clause originally frozen here also demanded that two hypotheses with different multipliers
  // report DIFFERENT roll ranges from EACH OTHER. That premise is arithmetically wrong and no
  // correct implementation can satisfy it: modelled damage depends on the EFFECTIVE attack stat
  // (raw x multiplier), so two hypotheses explaining one observation converge on the same effective
  // value from different raw spreads -- measured here, Huge Power fits Bold/1 IV/96 EV = raw 207,
  // x2 = 414, while Choice Band and Gorilla Tactics fit Bashful/8 IV/252 EV = raw 276, x1.5 = 414.
  // Identical effective Atk, therefore identical [106,125]. Differing SPREADS at an identical range
  // is exactly the user-visible property this slice is for, not a failure of it.
  // The corrected comparison is the copy-detection the clause was always meant to be, and it rests
  // on an oracle that predates the implementation: M7 froze the published neutral range at [75,89]
  // and M5 requires the observation (115) to be IN RANGE under each hypothesis, so a hypothesis
  // that merely echoed the published matches is caught with certainty.
  const rangeKey = (m) => JSON.stringify((m.candidateMatches || []).map((match) => match?.rollRange));
  const spreadKey = (m) => JSON.stringify([m.candidateSpread?.nature, m.candidateSpread?.ivs?.atk, m.candidateSpread?.evs?.atk]);
  const publishedRangeKey = JSON.stringify((modifierEstimate.matches || []).map((match) => match?.rollRange));
  const distinctMultipliers = [...new Set(mods.map((m) => m.modifier?.multiplier))];
  const distinctSpreads = [...new Set(mods.map(spreadKey))];
  const echoesPublished = mods.filter((m) => rangeKey(m) === publishedRangeKey);
  clause('M6-hypotheses-fitted-independently', distinctMultipliers.length >= 2
    && distinctSpreads.length >= 2
    && mods.length >= 2
    && !echoesPublished.length, {
    distinctMultipliers,
    distinctSpreads: distinctSpreads.length,
    publishedRange: publishedRangeKey,
    echoesPublished: echoesPublished.map((m) => m.modifier?.id),
    perHypothesis: mods.map((m) => ({ id: m.modifier?.id, multiplier: m.modifier?.multiplier, range: (m.candidateMatches || [])[0]?.rollRange || null, atkIv: m.candidateSpread?.ivs?.atk, atkEv: m.candidateSpread?.evs?.atk, nature: m.candidateSpread?.nature })),
  });

  // M8 -- every hypothesis publishes the COMPLETE slot state its spread was fitted under, not just
  // its own slot. Nothing is adopted in this fixture, so each hypothesis was fitted alone and its
  // selection must name its own slot and NULL the other -- which is what makes clicking one chip
  // able to undo another chip's slot. (The composite case -- a damage and a speed modifier adopted
  // together, whose shared spread was fitted under BOTH -- is why this is published by the search
  // rather than derived in the UI from modifier.slot.)
  clause('M8-selection-names-both-slots', mods.length >= 2 && mods.every((m) => {
    const keys = Object.keys(m.selection || {}).sort();
    const ownSlot = m.modifier?.slot === 'ability' ? 'dirtyAbility' : 'dirtyItem';
    const otherSlot = m.modifier?.slot === 'ability' ? 'dirtyItem' : 'dirtyAbility';

    return keys.length === 2
      && keys[0] === 'dirtyAbility'
      && keys[1] === 'dirtyItem'
      && m.selection[ownSlot] === m.modifier?.representative
      && m.selection[otherSlot] === null;
  }), {
    selections: mods.map((m) => ({ id: m.modifier?.id, slot: m.modifier?.slot, representative: m.modifier?.representative, selection: m.selection || null })),
  });

  // M9 -- the PUBLISHED estimate carries the same slot state, so pressing Apply can be exactly as
  // coherent as clicking a chip. Nothing is adopted here, so both slots must be null.
  clause('M9-estimate-selection', !!modifierEstimate.selection
    && Object.keys(modifierEstimate.selection).sort().join(',') === 'dirtyAbility,dirtyItem'
    && modifierEstimate.selection.dirtyAbility === null
    && modifierEstimate.selection.dirtyItem === null, {
    selection: modifierEstimate.selection || null,
    adoptedCount: mods.filter((m) => m.adopted).length,
  });

  // M7 -- REGRESSION ANCHOR. The published (neutral, no-modifier) estimate still tags the event as a
  // too-high outlier and still reports its own matches; the per-hypothesis field must be additive.
  const published = modifierEstimate.matches || [];
  clause('M7-published-estimate-unchanged', published.length === modifierEvents.length
    && published[0]?.outlier === 'too-high'
    && published[0]?.observedDamage === 115, {
    matches: published.map((match) => ({ eventId: match?.eventId, observed: match?.observedDamage, range: match?.rollRange, outlier: match?.outlier || null })),
  });

  results.push({
    mode: 'modifiers',
    passed: clauses.every((c) => c.ok),
    clauses,
  });

  if (!clauses.every((c) => c.ok)) {
    FAILED = true;
  }
} else if (MODE === 'typeevidence') {
  // the effectiveness line is evidence for a type-change ability (Pixilate/Normalize/...) ONLY once
  // every other reason the line can differ from the dex chart is accounted for: an event-time move
  // type (Tera Blast, Weather Ball), per-move rules (Freeze-Dry, Thousand Arrows), grounding
  // (Gravity, Roost) and the defender's tera type. Each event observes its OWN modelled median
  // (pass 1 runs with no effectiveness evidence), so only the mechanic under test can move anything.
  SPECIES.Tornadus = { base: stats(79, 115, 70, 125, 80, 111), types: ['Flying'], evs: stats(0, 0, 0, 0, 0, 0), nature: 'Serious', maxhp: 299 };
  SPECIES.Gengar = { base: stats(60, 65, 60, 130, 75, 110), types: ['Ghost', 'Poison'], evs: stats(0, 0, 0, 0, 0, 0), nature: 'Serious', maxhp: 261 };

  const evidenceState = (suffix) => {
    const state = createState(suffix);
    const tornadus = pokemon({ side: 'p1', name: 'Tornadus', calcdexId: 'p1-tornadus-' + suffix, moves: ['Recover'] });
    const gengar = pokemon({ side: 'p1', name: 'Gengar', calcdexId: 'p1-gengar-' + suffix, moves: ['Recover'] });

    return {
      ...state,
      p1: { ...state.p1, pokemon: [...state.p1.pokemon, tornadus, gengar] },
      p2: {
        ...state.p2,
        pokemon: state.p2.pokemon.map((mon) => ({ ...mon, ability: '', dirtyAbility: null, item: '', dirtyItem: null })),
      },
    };
  };

  const infer = (name, events) => {
    const output = inferHackmonsSpread(evidenceState(name), events, 0);
    const estimate = (Object.values(output)[0] || {}).estimate || {};

    return { estimate, matches: estimate.matches || [] };
  };

  const scenario = (name, specs, scale = 1) => {
    const draft = specs.map((spec, i) => ({ ...damageEvent({ id: name + i, turn: i + 1, damage: 1, ...spec.base }), ...spec.extra, effectiveness: undefined }));
    const pass1 = infer(name + '-pass1', draft);
    // a 0-damage model of the true scenario means the mechanic isn't modelled at all -- observing 0
    // would make every clause below pass vacuously
    const unmodelled = specs.some((spec, i) => !(pass1.matches.find((m) => m.eventId === name + i)?.rollRange?.[1] > 0));
    const events = specs.map((spec, i) => {
      const range = pass1.matches.find((m) => m.eventId === name + i)?.rollRange || [1, 1];
      const observed = Math.round(((range[0] + range[1]) / 2) * scale);
      const maxHp = SPECIES[spec.base.target || 'Vaporeon'].maxhp;

      return { ...damageEvent({ id: name + i, turn: i + 1, ...spec.base, damage: observed }), ...spec.extra, endHp: Math.max(1, maxHp - observed) };
    });
    const { estimate, matches } = infer(name, events);

    return {
      name,
      unmodelled,
      modifiers: (estimate.inferredModifiers || []).map((m) => m.modifier?.id + (m.adopted ? ' (adopted)' : '')),
      outliers: matches.filter((m) => !!m.outlier).map((m) => m.moveName + ' ' + m.observedDamage + ' ' + JSON.stringify(m.rollRange)),
    };
  };

  const tera = (teraType) => ({ teraType, terastallized: true });
  const twice = (spec) => [spec, spec];
  const negatives = [
    scenario('tera-blast', twice({ base: { moveName: 'Tera Blast', effectiveness: 'resisted' }, extra: { attackerSnapshot: tera('Water') } })),
    scenario('weather-ball-rain', twice({ base: { moveName: 'Weather Ball', effectiveness: 'resisted' }, extra: { field: { weather: 'Rain' } } })),
    scenario('freeze-dry-plus-normal', [
      ...twice({ base: { moveName: 'Freeze-Dry', effectiveness: 'super' } }),
      { base: { moveName: 'Body Slam' } },
    ]),
    scenario('thousand-arrows', twice({ base: { moveName: 'Thousand Arrows', target: 'Tornadus' } })),
    scenario('gravity-earthquake', twice({ base: { moveName: 'Earthquake', target: 'Tornadus' }, extra: { field: { isGravity: true } } })),
    scenario('roost-earthquake', twice({ base: { moveName: 'Earthquake', target: 'Tornadus' }, extra: { defenderSnapshot: { roosted: true } } })),
    // Smack Down (or Thousand Arrows' Smack Down, or Ingrain) grounded Tornadus: Earthquake lands neutral
    scenario('smackdown-earthquake', twice({ base: { moveName: 'Earthquake', target: 'Tornadus' }, extra: { defenderSnapshot: { grounded: true } } })),
    // Tera Shell forced this Body Slam "not very effective" into Water Vaporeon (neutral by type).
    // Regression guard only: the damage fit already rejected the -ate classes here before the fix
    scenario('tera-shell', twice({ base: { moveName: 'Body Slam', effectiveness: 'resisted' }, extra: { defenderSnapshot: { teraShell: true } } })),
    // a Normal move that LANDED on a Ghost had its immunity lifted (Scrappy, Mind's Eye, Foresight)
    scenario('landed-on-ghost', twice({ base: { moveName: 'Body Slam', target: 'Gengar' } })),
    scenario('tera-defender', twice({ base: { moveName: 'Body Slam', effectiveness: 'resisted' }, extra: { defenderSnapshot: tera('Rock') } })),
    scenario('control-body-slam', twice({ base: { moveName: 'Body Slam' } })),
  ];

  // positive control: a real Galvanize Body Slam into Water Vaporeon is logged super-effective and
  // lands at ~x2.4 the neutral roll (x2 type, x1.2 -ate). Electric is the only -ate type that's
  // super-effective on Water, so the class is unique -- it must still be found and adopted
  const galvanize = scenario('galvanize', twice({ base: { moveName: 'Body Slam', effectiveness: 'super' } }), 2.4);

  negatives.forEach((result) => results.push({
    ...result,
    ok: !result.unmodelled && !result.modifiers.length && !result.outliers.length,
  }));
  results.push({ ...galvanize, ok: !galvanize.unmodelled && galvanize.modifiers.includes('ability-ate-electric (adopted)') });

  FAILED = results.some((result) => !result.ok);
} else if (MODE === 'transformtera') {
  // a terastallized mon keeps its tera type through Transform (sim Pokemon.getTypes()). Observations
  // come from the SAME hits on an untransformed tera-Poison Vaporeon (Spark neutral), then are read
  // with Vaporeon transformed into Decidueye-Hisui (Grass/Fighting: Spark resisted if tera is lost)
  const decidueye = { transformedForme: 'Decidueye-Hisui', transformedBaseStats: stats(88, 112, 80, 95, 95, 60), types: ['Grass', 'Fighting'] };
  const teraState = (suffix, transformed) => {
    const state = createState(suffix);

    return {
      ...state,
      p1: { ...state.p1, pokemon: state.p1.pokemon.map((mon) => (mon.speciesForme === 'Vaporeon'
        ? { ...mon, teraType: 'Poison', terastallized: true, ...(transformed ? decidueye : null) }
        : mon)) },
      p2: { ...state.p2, pokemon: state.p2.pokemon.map((mon) => ({ ...mon, ability: '', dirtyAbility: null, item: '', dirtyItem: null })) },
    };
  };
  const spark = (id, damage) => ({
    ...damageEvent({ id, turn: Number(id.slice(-1)) + 1, moveName: 'Spark', damage }),
    defenderSnapshot: { teraType: 'Poison', terastallized: true },
  });
  const summarize = (name, transformed, damages) => {
    const events = damages.map((damage, i) => ({ ...spark(name + i, damage), endHp: Math.max(1, SPECIES.Vaporeon.maxhp - damage) }));
    const estimate = (Object.values(inferHackmonsSpread(teraState(name, transformed), events, 0))[0] || {}).estimate || {};
    const matches = estimate.matches || [];

    return {
      name,
      ranges: matches.map((m) => JSON.stringify(m.rollRange)),
      modifiers: (estimate.inferredModifiers || []).map((m) => m.modifier?.id + (m.adopted ? ' (adopted)' : '')),
      outliers: matches.filter((m) => !!m.outlier).length,
    };
  };

  const truth = summarize('tera-untransformed', false, [1, 1]);
  const median = (range) => { const [lo, hi] = JSON.parse(range); return Math.round((lo + hi) / 2); };
  const observed = truth.ranges.map(median);
  const control = summarize('control-tera-untransformed', false, observed);
  const transformed = summarize('tera-then-transform', true, observed);

  results.push({ ...control, ok: observed.every((d) => d > 0) && !control.modifiers.length && !control.outliers });
  results.push({ ...transformed, ok: !transformed.modifiers.length && !transformed.outliers });

  // a hit taken by an untransformed mon is modelled as that mon -- even when it has transformed SINCE. Vaporeon (Water: Spark super-effective) took these hits
  // before transforming into Decidueye-Hisui; read with the live transform, Spark looked resisted and
  // the hits mis-sized
  const noTeraState = (suffix, transformed) => {
    const state = createState(suffix);

    return {
      ...state,
      p1: { ...state.p1, pokemon: state.p1.pokemon.map((mon) => (mon.speciesForme === 'Vaporeon' && transformed ? { ...mon, ...decidueye } : mon)) },
      p2: { ...state.p2, pokemon: state.p2.pokemon.map((mon) => ({ ...mon, ability: '', dirtyAbility: null, item: '', dirtyItem: null })) },
    };
  };
  const inferSince = (name, transformed, damages) => {
    const events = damages.map((damage, i) => ({
      ...damageEvent({ id: name + i, turn: i + 1, moveName: 'Spark', damage, effectiveness: 'super' }),
      defenderSnapshot: {},
    }));
    const estimate = (Object.values(inferHackmonsSpread(noTeraState(name, transformed), events, 0))[0] || {}).estimate || {};

    return {
      ranges: (estimate.matches || []).map((m) => JSON.stringify(m.rollRange)),
      modifiers: (estimate.inferredModifiers || []).map((m) => m.modifier?.id + (m.adopted ? ' (adopted)' : '')),
      outliers: (estimate.matches || []).filter((m) => !!m.outlier).length,
    };
  };
  const sinceObserved = inferSince('since-truth', false, [1, 1]).ranges.map(median);
  const since = { name: 'transformed-since-the-hits', observed: sinceObserved, ...inferSince('since', true, sinceObserved) };

  results.push({ ...since, ok: sinceObserved.every((d) => d > 0) && !since.modifiers.length && !since.outliers });

  FAILED = results.some((result) => !result.ok);
} else if (MODE === 'copier') {
  // our Vaporeon transformed into the inferred Mew: Transform copies Mew's non-HP stats, species and
  // ability, so a hit between the two reads Mew's spread on BOTH sides (its Atk over its own Def). Mew's
  // Body Slams into Deoxys pin its Atk; only the copier hits can pin its Def. The oracle builds the
  // transformed Vaporeon by hand: a Mew with the true spread and Vaporeon's own HP, level and item
  const truthSpread = { nature: 'Impish', ivs: fullIvs, evs: stats(0, 252, 252, 0, 4, 0) };
  const copierState = (suffix) => {
    const state = createState(suffix);

    state.p2.pokemon = state.p2.pokemon.map((mon) => ({ ...mon, ability: '', dirtyAbility: null, item: '', dirtyItem: null }));

    return state;
  };
  const state = copierState('copier-oracle');
  const truthMew = { ...state.p2.pokemon[0], ...truthSpread };
  const truthStats = calcPokemonSpreadStats(state.format, truthMew);
  const withStats = (mon) => ({ ...mon, spreadStats: calcPokemonSpreadStats(state.format, mon) });
  const vaporeon = state.p1.pokemon[0];
  const transformedVaporeon = {
    ...truthMew,
    calcdexId: vaporeon.calcdexId,
    playerKey: 'p1',
    level: vaporeon.level,
    item: vaporeon.item,
    hp: vaporeon.maxhp,
    maxhp: vaporeon.maxhp,
    spreadStats: { ...truthStats, hp: vaporeon.maxhp },
  };
  const deoxys = withStats(state.p1.pokemon[1]);
  const oracleRolls = (attackerMon, defenderMon, attackerSide, defenderSide) => {
    const field = createSmogonField(state.format, state.gameType, state.field, attackerSide, defenderSide, [state.p1, state.p2]);
    const attacker = createSmogonPokemon(state.format, state.gameType, attackerMon, 'Body Slam', defenderMon);
    const defender = createSmogonPokemon(state.format, state.gameType, defenderMon, null, attackerMon);
    const [move] = createSmogonMove(state.format, attackerMon, 'Body Slam', defenderMon, field) || [];

    return calculate(Dex.forGen(9), attacker, defender, move, field, { hitBasePowers: null, excludeHazardsDamage: true, excludeEotDamage: true })
      .damage.filter((v) => typeof v === 'number');
  };
  const intoDeoxys = oracleRolls(withStats(truthMew), deoxys, state.p2, state.p1);
  const copierIntoMew = oracleRolls(transformedVaporeon, withStats(truthMew), state.p1, state.p2);
  const mewIntoCopier = oracleRolls(withStats(truthMew), transformedVaporeon, state.p2, state.p1);
  const copied = { transformedInto: 'p2a: Mew' };
  const copierHit = (id, turn, damage) => ({
    eventType: 'damage', id, turn,
    attackerKey: 'p1', defenderKey: 'p2',
    attackerId: 'p1a: Vaporeon', defenderId: 'p2a: Mew',
    attackerName: 'p1: Vaporeon', defenderName: 'p2: Mew',
    moveName: 'Body Slam', damage,
    attackerStartHp: SPECIES.Vaporeon.maxhp, attackerMaxHp: SPECIES.Vaporeon.maxhp,
    startHp: SPECIES.Mew.maxhp, endHp: SPECIES.Mew.maxhp - damage, maxHp: SPECIES.Mew.maxhp,
    crit: false, effectiveness: 'neutral', rawLine: '|-damage|',
    attackerSnapshot: copied, defenderSnapshot: {},
  });
  const atkEvents = [
    { ...damageEvent({ id: 'deoxys1', turn: 1, moveName: 'Body Slam', damage: intoDeoxys[2], target: 'Deoxys-Attack' }), attackerSnapshot: {}, defenderSnapshot: {} },
    { ...damageEvent({ id: 'deoxys2', turn: 2, moveName: 'Body Slam', damage: intoDeoxys[13], target: 'Deoxys-Attack' }), attackerSnapshot: {}, defenderSnapshot: {} },
  ];
  const copierEvents = [
    copierHit('copier1', 3, copierIntoMew[1]),
    copierHit('copier2', 4, copierIntoMew[14]),
    { ...damageEvent({ id: 'intocopier', turn: 5, moveName: 'Body Slam', damage: mewIntoCopier[8] }), attackerSnapshot: {}, defenderSnapshot: copied },
  ];
  const infer = (name, events) => {
    const estimate = (Object.values(inferHackmonsSpread(copierState(name), events, 0))[0] || {}).estimate || {};
    const matches = estimate.matches || [];
    const estimateStats = estimate.evs
      ? calcPokemonSpreadStats(state.format, { ...truthMew, nature: estimate.nature, ivs: estimate.ivs, evs: estimate.evs })
      : {};

    return {
      name,
      atk: [estimateStats.atk, truthStats.atk],
      def: [estimateStats.def, truthStats.def],
      events: matches.map((m) => ({ id: m.eventId, observed: m.observedDamage, range: m.rollRange, outlier: m.outlier || null })),
      modifiers: (estimate.inferredModifiers || []).map((m) => m.modifier?.id + (m.adopted ? ' (adopted)' : '')),
      inRange: matches.length === events.length
        && matches.every((m) => !m.outlier && m.rollRange?.[0] <= m.observedDamage && m.observedDamage <= m.rollRange?.[1]),
    };
  };
  const near = ([estimate, truth]) => typeof estimate === 'number' && Math.abs(estimate - truth) <= truth * 0.1;
  // control: without the copier hits nothing constrains Def, so it stays at the prior (diagnostic only)
  const control = infer('atk-hits-only', atkEvents);
  const both = infer('with-copier-hits', [...atkEvents, ...copierEvents]);

  // a copier of ANOTHER mon (the copied mon switched out, a disguised Zoroark revealed since): its stats
  // were that mon's, so the hit is left out rather than read with Mew's spread or Vaporeon's own
  const thirdMon = { ...copierHit('third-mon', 6, 150), attackerSnapshot: { transformedInto: 'p2a: Zoroark' } };
  const withThird = infer('copier-of-a-third-mon', [...atkEvents, ...copierEvents, thirdMon]);

  results.push({ ...control, defNear: near(control.def), ok: control.inRange && near(control.atk) });
  results.push({ ...both, ok: both.inRange && !both.modifiers.length && near(both.atk) && near(both.def) });
  results.push({
    name: withThird.name,
    ids: withThird.events.map((e) => e.id),
    def: withThird.def,
    ok: !withThird.events.some((e) => e.id === 'third-mon') && JSON.stringify(withThird.def) === JSON.stringify(both.def),
  });

  FAILED = results.some((result) => !result.ok);
} else if (MODE === 'applycoherence') {
  // what Apply writes must make the Calcdex show the rolls the estimate promised. Medicham's first
  // ability is Pure Power (x2 Atk): left empty, @smogon/calc fills it in, so an "unknown" ability has
  // to be applied as the no-ability the search modelled. The Calcdex side is computed the way the UI
  // does it -- createSmogonPokemon() on the mon AS APPLIED, none of the inference's assumptions
  SPECIES.Medicham = { base: stats(60, 60, 75, 60, 75, 80), types: ['Fighting', 'Psychic'], evs: zeroStats, nature: 'Serious', maxhp: 261 };

  const medichamState = (suffix, ability) => {
    const state = createState(suffix);
    const medicham = pokemon({ side: 'p2', name: 'Medicham', calcdexId: 'p2-medicham-' + suffix, moves: ['Zen Headbutt'] });

    return {
      ...state,
      // the known side's Speed is read from its server stats, as for a real battle's own team
      p1: { ...state.p1, pokemon: state.p1.pokemon.map((mon) => ({ ...mon, serverStats: calcPokemonSpreadStats(state.format, mon) })) },
      p2: { ...state.p2, pokemon: [{ ...medicham, ability, dirtyAbility: null, item: '', dirtyItem: null }] },
    };
  };
  const hit = (id, turn, damage, abilityConfirmed) => ({
    eventType: 'damage', id, turn,
    attackerKey: 'p2', defenderKey: 'p1',
    attackerId: 'p2a: Medicham', defenderId: 'p1a: Vaporeon',
    attackerName: 'p2: Medicham', defenderName: 'p1: Vaporeon',
    moveName: 'Zen Headbutt', damage,
    attackerStartHp: SPECIES.Medicham.maxhp, attackerMaxHp: SPECIES.Medicham.maxhp,
    startHp: SPECIES.Vaporeon.maxhp, endHp: Math.max(1, SPECIES.Vaporeon.maxhp - damage), maxHp: SPECIES.Vaporeon.maxhp,
    crit: false, effectiveness: 'neutral', rawLine: '|-damage|',
    attackerSnapshot: { abilityConfirmed },
  });
  // Medicham (max 284 Spe) moving before the 336-Spe Deoxys-Attack takes a Speed class (Choice Scarf, ...)
  const outsped = (id) => ({
    eventType: 'speed', id, turn: 9,
    attackerKey: 'p2', defenderKey: 'p1', attackerId: 'p2a: Medicham', defenderId: 'p1a: Deoxys-Attack',
    attackerName: 'p2: Medicham', defenderName: 'p1: Deoxys-Attack',
    moveName: 'Zen Headbutt', slowerMoveName: 'Psycho Boost', rawLine: '|move|',
  });
  const estimateFor = (name, ability, damages, extra = []) => {
    const state = medichamState(name, ability);
    const events = [...damages.map((damage, i) => hit(name + i, i + 1, damage, !!ability)), ...extra];

    return { state, estimate: (Object.values(inferHackmonsSpread(state, events, 0))[0] || {}).estimate || {} };
  };
  // the Calcdex's own rolls for one Zen Headbutt off the mon as Apply left it
  const calcdexRange = (state, payload) => {
    const applied = { ...state.p2.pokemon[0], ...payload };
    const mon = { ...applied, spreadStats: calcPokemonSpreadStats(state.format, applied) };
    const vaporeon = state.p1.pokemon.find((p) => p.speciesForme === 'Vaporeon');
    const field = createSmogonField(state.format, state.gameType, state.field, state.p2, state.p1, [state.p1, state.p2]);
    const attacker = createSmogonPokemon(state.format, state.gameType, mon, 'Zen Headbutt', vaporeon);
    const defender = createSmogonPokemon(state.format, state.gameType, vaporeon, null, mon);
    const [move] = createSmogonMove(state.format, mon, 'Zen Headbutt', vaporeon, field) || [];
    const rolls = calculate(Dex.forGen(9), attacker, defender, move, field, { hitBasePowers: null, excludeHazardsDamage: true, excludeEotDamage: true })
      .damage.filter((v) => typeof v === 'number');

    return { ability: attacker.ability, item: attacker.item || null, range: [Math.min(...rolls), Math.max(...rolls)] };
  };
  const median = ([lo, hi]) => Math.round((lo + hi) / 2);
  const coherent = (name, state, payload, matches) => {
    const shown = calcdexRange(state, payload);
    const promised = matches.map((m) => m.rollRange);

    return {
      name,
      applied: { dirtyAbility: payload.dirtyAbility, dirtyItem: payload.dirtyItem },
      calcdex: shown,
      promised,
      ok: promised.length > 0 && promised.every((range) => range?.[0] === shown.range[0] && range?.[1] === shown.range[1]),
    };
  };

  // the estimate itself, ability never revealed
  const truth = estimateFor('unrevealed-truth', '', [1, 1]).estimate.matches.map((m) => median(m.rollRange));
  const unrevealed = estimateFor('unrevealed', '', truth);
  results.push(coherent('estimate-unrevealed-ability', unrevealed.state,
    buildModifierSelectionPayload({ selection: unrevealed.estimate.selection, candidateSpread: unrevealed.estimate }), unrevealed.estimate.matches || []));

  // an item class applied from the hypothesis list (the outlier path): its set must still have no ability
  const scarfed = estimateFor('scarfed', '', truth, [outsped('scarfed-speed')]);
  const itemClass = (scarfed.estimate.inferredModifiers || []).find((m) => m.modifier?.slot === 'item');
  results.push(itemClass
    ? { ...coherent('hypothesis-item-unrevealed-ability', scarfed.state, buildModifierSelectionPayload(itemClass), itemClass.candidateMatches || []), modifier: itemClass.modifier.id }
    : { name: 'hypothesis-item-unrevealed-ability', ok: false, error: 'no item class proposed', proposed: (scarfed.estimate.inferredModifiers || []).map((m) => m.modifier?.id) });

  // control: a revealed Pure Power is the set, and stays applied
  const revealedTruth = estimateFor('revealed-truth', 'Pure Power', [1, 1]).estimate.matches.map((m) => median(m.rollRange));
  const revealed = estimateFor('revealed', 'Pure Power', revealedTruth);
  const revealedResult = coherent('revealed-ability-kept', revealed.state,
    buildModifierSelectionPayload({ selection: revealed.estimate.selection, candidateSpread: revealed.estimate }), revealed.estimate.matches || []);
  results.push({ ...revealedResult, ok: revealedResult.ok && revealedResult.calcdex.ability === 'Pure Power' });

  FAILED = results.some((result) => !result.ok);
} else if (MODE === 'movestats') {
  // moves whose calc stat isn't the category's: Body Press (attacker's Def), Foul Play (target's Atk),
  // Psyshock (special vs Def). The truth Mew is extreme in exactly that stat, so modelling the
  // category's stat instead leaves it at the prior and the hits land outside the modelled range
  const truths = {
    'body-press': { nature: 'Bold', evs: stats(0, 0, 252, 0, 0, 0) },
    'foul-play': { nature: 'Adamant', evs: stats(0, 252, 0, 0, 0, 0) },
    psyshock: { nature: 'Bold', evs: stats(0, 0, 252, 0, 0, 0) },
  };
  const cases = [
    { name: 'body-press', moveName: 'Body Press', mewAttacks: true, stat: 'def' },
    { name: 'foul-play', moveName: 'Foul Play', mewAttacks: false, stat: 'atk' },
    { name: 'psyshock', moveName: 'Psyshock', mewAttacks: false, stat: 'def' },
  ];

  cases.forEach(({ name, moveName, mewAttacks, stat }) => {
    const state = createState('movestats-' + name);
    state.p2.pokemon = state.p2.pokemon.map((mon) => ({ ...mon, ability: '', dirtyAbility: null, item: '', dirtyItem: null }));
    const vaporeon = { ...state.p1.pokemon[0], ability: '', item: '' };
    state.p1.pokemon = [vaporeon, ...state.p1.pokemon.slice(1)];
    const truthMew = { ...state.p2.pokemon[0], nature: truths[name].nature, ivs: fullIvs, evs: truths[name].evs };
    const [attackerMon, defenderMon] = mewAttacks ? [truthMew, vaporeon] : [vaporeon, truthMew];
    const field = createSmogonField(state.format, state.gameType, state.field, mewAttacks ? state.p2 : state.p1, mewAttacks ? state.p1 : state.p2, [state.p1, state.p2]);
    const attacker = createSmogonPokemon(state.format, state.gameType, attackerMon, moveName, defenderMon);
    const defender = createSmogonPokemon(state.format, state.gameType, defenderMon, null, attackerMon);
    const [move] = createSmogonMove(state.format, attackerMon, moveName, defenderMon, field) || [];
    const rolls = calculate(Dex.forGen(9), attacker, defender, move, field, { hitBasePowers: null, excludeHazardsDamage: true, excludeEotDamage: true })
      .damage.filter((v) => typeof v === 'number');
    const a = mewAttacks ? 'p2' : 'p1';
    const d = mewAttacks ? 'p1' : 'p2';
    const aName = mewAttacks ? 'Mew' : 'Vaporeon';
    const dName = mewAttacks ? 'Vaporeon' : 'Mew';
    const hit = (id, turn, damage) => ({
      eventType: 'damage', id, turn,
      attackerKey: a, defenderKey: d,
      attackerId: a + 'a: ' + aName, defenderId: d + 'a: ' + dName,
      attackerName: a + ': ' + aName, defenderName: d + ': ' + dName,
      moveName, damage,
      attackerStartHp: SPECIES[aName].maxhp, attackerMaxHp: SPECIES[aName].maxhp,
      startHp: SPECIES[dName].maxhp, endHp: SPECIES[dName].maxhp - damage, maxHp: SPECIES[dName].maxhp,
      crit: false, effectiveness: 'neutral', rawLine: '|-damage|',
    });
    const events = [hit(name + '1', 1, rolls[2]), hit(name + '2', 2, rolls[13])];
    const estimate = (Object.values(inferHackmonsSpread(state, events, 0))[0] || {}).estimate || {};
    const matches = estimate.matches || [];
    const truthStat = calcPokemonSpreadStats(state.format, truthMew)[stat];
    const estimateStat = estimate.evs ? calcPokemonSpreadStats(state.format, { ...truthMew, nature: estimate.nature, ivs: estimate.ivs, evs: estimate.evs })[stat] : null;

    results.push({
      name,
      stat,
      truthStat,
      estimateStat,
      events: matches.map((m) => ({ observed: m.observedDamage, range: m.rollRange, outlier: m.outlier || null })),
      modifiers: (estimate.inferredModifiers || []).map((m) => m.modifier?.id + (m.adopted ? ' (adopted)' : '')),
      ok: matches.length === events.length
        && matches.every((m) => !m.outlier && m.rollRange?.[0] <= m.observedDamage && m.observedDamage <= m.rollRange?.[1])
        && !(estimate.inferredModifiers || []).length
        && Math.abs(estimateStat - truthStat) <= truthStat * 0.1,
    });
  });

  FAILED = results.some((result) => !result.ok);
} else if (MODE === 'coverage') {
  // an outlier is never left with nothing explaining it: a class supports it, or the fallback names
  // what it needed. Each case is one the old code showed bare. Observations: forward calcs of the truth
  const forward = (state, attackerMon, defenderMon, moveName, sides, crit = false) => {
    const field = createSmogonField(state.format, state.gameType, state.field, sides[0], sides[1], [state.p1, state.p2]);
    const attacker = createSmogonPokemon(state.format, state.gameType, attackerMon, moveName, defenderMon);
    const defender = createSmogonPokemon(state.format, state.gameType, defenderMon, null, attackerMon);
    const withCrit = crit ? { ...attackerMon, moveOverrides: { [moveName]: { alwaysCriticalHits: true } } } : attackerMon;
    const [move] = createSmogonMove(state.format, withCrit, moveName, defenderMon, field) || [];

    return calculate(Dex.forGen(9), attacker, defender, move, field, { hitBasePowers: null, excludeHazardsDamage: true, excludeEotDamage: true })
      .damage.filter((v) => typeof v === 'number');
  };
  const mewHit = (id, turn, moveName, damage, extra = {}) => ({
    ...damageEvent({ id, turn, moveName, damage, target: 'Vaporeon' }),
    attackerSnapshot: {}, defenderSnapshot: {}, ...extra,
  });
  const summarize = (name, state, events) => {
    const estimate = (Object.values(inferHackmonsSpread(state, events, 0))[0] || {}).estimate || {};
    const covered = new Set((estimate.inferredModifiers || []).flatMap((m) => m.supportingEventIds));
    const unexplained = estimate.unexplainedOutliers || [];

    return {
      name,
      outliers: (estimate.matches || []).filter((m) => m.outlier).map((m) => [m.moveName, m.outlier, m.observedDamage, m.rollRange]),
      modifiers: (estimate.inferredModifiers || []).map((m) => m.modifier.id + (m.adopted ? '*' : '') + ':' + m.supportingEventIds.length),
      unexplained: unexplained.map((u) => [u.moveName, u.neededMultiplier, u.suspects]),
      bare: (estimate.matches || []).filter((m) => m.outlier && !covered.has(m.eventId) && !unexplained.some((u) => u.eventId === m.eventId)).length,
    };
  };
  const unknownMew = (suffix) => {
    const state = createState(suffix);
    state.p2.pokemon = state.p2.pokemon.map((mon) => ({ ...mon, ability: '', dirtyAbility: null, item: '', dirtyItem: null }));

    return state;
  };

  // Silk Scarf: Body Slam boosted, Earthquake not -- the type-scoped class must still be adopted (a
  // regression check: this fit leaves the Slams too high, which the old trigger read too; the mirror,
  // the Slams fitting and the Earthquake too LOW, is checked on the replay's Kangaskhan)
  {
    const state = unknownMew('silkscarf');
    const truth = { ...state.p2.pokemon[0], item: 'Silk Scarf', nature: 'Adamant', ivs: fullIvs, evs: stats(0, 252, 0, 0, 0, 0) };
    const vap = state.p1.pokemon[0];
    const slam = forward(state, truth, vap, 'Body Slam', [state.p2, state.p1]);
    const quake = forward(state, truth, vap, 'Earthquake', [state.p2, state.p1]);
    const result = summarize('silk-scarf-type-scoped', state, [
      ...[2, 6, 10, 14].map((roll, i) => mewHit('s' + i, i + 1, 'Body Slam', slam[roll])),
      mewHit('s9', 9, 'Earthquake', quake[1]),
    ]);
    results.push({ ...result, ok: !result.bare && result.modifiers.some((m) => m.startsWith('item-type-normal')) });
  }

  // Expert Belt: two super-effective Thunderbolts beyond any Mew's SpA (had no class at all)
  {
    const state = unknownMew('expertbelt');
    const truth = { ...state.p2.pokemon[0], item: 'Expert Belt', nature: 'Modest', ivs: fullIvs, evs: stats(0, 0, 0, 252, 0, 0) };
    const bolt = forward(state, truth, state.p1.pokemon[0], 'Thunderbolt', [state.p2, state.p1]);
    const result = summarize('expert-belt', state, [
      mewHit('e1', 1, 'Thunderbolt', bolt[13], { effectiveness: 'super' }), mewHit('e2', 2, 'Thunderbolt', bolt[15], { effectiveness: 'super' }),
    ]);
    results.push({ ...result, ok: !result.bare && result.modifiers.some((m) => m.startsWith('item-superdealt-1.2')) });
  }

  // two hidden effects at once: Huge Power (every hit x2) AND a Silk Scarf (Normal hits x1.2). Huge
  // Power alone leaves the Slams high, the Scarf alone can't reach anything -- only the pair fits
  {
    const state = unknownMew('pair');
    const truth = { ...state.p2.pokemon[0], ability: 'Huge Power', item: 'Silk Scarf', nature: 'Serious', ivs: fullIvs, evs: zeroStats };
    const vap = state.p1.pokemon[0];
    const slam = forward(state, truth, vap, 'Body Slam', [state.p2, state.p1]);
    const quake = forward(state, truth, vap, 'Earthquake', [state.p2, state.p1]);
    const result = summarize('huge-power-plus-silk-scarf', state, [
      mewHit('p1', 1, 'Body Slam', slam[3]), mewHit('p2', 2, 'Body Slam', slam[12]),
      mewHit('p3', 3, 'Earthquake', quake[5]), mewHit('p4', 4, 'Earthquake', quake[14]),
    ]);
    results.push({
      ...result,
      ok: !result.bare && result.modifiers.some((m) => m.startsWith('ability-atk-2*')) && result.modifiers.some((m) => m.startsWith('item-type-normal-1.2*')),
    });
  }

  // A uniform boost cannot fit the same move before and after the target has acted.
  {
    const state = unknownMew('analytic');
    const truth = { ...state.p2.pokemon[0], ability: 'Analytic', nature: 'Modest', evs: stats(0, 0, 0, 252, 0, 252) };
    const vap = state.p1.pokemon[0];
    const first = forward(state, truth, vap, 'Thunderbolt', [state.p2, state.p1]);
    const last = forward(state, { ...truth, abilityToggled: true }, vap, 'Thunderbolt', [state.p2, state.p1]);
    const events = [
      mewHit('a1', 1, 'Thunderbolt', first[5], { attackerMovedLast: false, effectiveness: 'super' }),
      mewHit('a2', 2, 'Thunderbolt', last[13], { attackerMovedLast: true, effectiveness: 'super' }),
      mewHit('a3', 3, 'Thunderbolt', last[15], { attackerMovedLast: true, effectiveness: 'super' }),
    ];
    const single = summarize('analytic-single-boosted-hit', state, events.slice(0, 2));
    const repeated = summarize('analytic-two-boosted-hits', state, events);
    results.push(
      { ...single, ok: !single.unexplained.length && single.modifiers.includes('ability-analytic:1') },
      { ...repeated, ok: !repeated.outliers.length && repeated.modifiers.includes('ability-analytic*:2') },
    );
  }

  // a single critting Huge Power hit: crits were skipped by the trigger outright
  {
    const state = unknownMew('crit');
    const truth = { ...state.p2.pokemon[0], ability: 'Huge Power', nature: 'Adamant', ivs: fullIvs, evs: stats(0, 252, 0, 0, 0, 0) };
    const rolls = forward(state, truth, state.p1.pokemon[0], 'Body Slam', [state.p2, state.p1], true);
    const result = summarize('crit-outlier', state, [mewHit('c1', 1, 'Body Slam', rolls[8], { crit: true, critHits: [true] })]);
    results.push({ ...result, ok: !result.bare && result.modifiers.some((m) => m.startsWith('ability-atk-2')) });
  }

  // Body Press off a Fur Coat Mew: the calc doesn't run Fur Coat for an attacker's Def (the sim does),
  // so no class can fit -- the fallback must still name it. Truth: Def doubled, as +2 stages
  {
    const state = unknownMew('bodypress');
    const truth = { ...state.p2.pokemon[0], nature: 'Bold', ivs: fullIvs, evs: stats(0, 0, 252, 0, 0, 0), boosts: { ...zeroStats, def: 2 } };
    const rolls = forward(state, truth, state.p1.pokemon[0], 'Body Press', [state.p2, state.p1]);
    const result = summarize('body-press-fur-coat', state, [
      mewHit('b1', 1, 'Body Press', rolls[5]), mewHit('b2', 2, 'Body Press', rolls[12]),
    ]);
    results.push({
      ...result,
      ok: !result.bare && (result.modifiers.length > 0 || result.unexplained.some(([, , suspects]) => suspects.includes('Fur Coat (Body Press)'))),
    });
  }

  FAILED = results.some((result) => !result.ok);
} else if (MODE === 'liveleaks') {
  // state that is true NOW (or only in the Calcdex) must not rewrite past hits: a burn the user set by
  // hand on our Vaporeon, a move power they edited, and Power Trick that Mew only used after its hits.
  // Observations come from a forward calc of the truth WITHOUT any of it
  const forward = (state, attackerMon, defenderMon, moveName, sides) => {
    const field = createSmogonField(state.format, state.gameType, state.field, sides[0], sides[1], [state.p1, state.p2]);
    const attacker = createSmogonPokemon(state.format, state.gameType, attackerMon, moveName, defenderMon);
    const defender = createSmogonPokemon(state.format, state.gameType, defenderMon, null, attackerMon);
    const [move] = createSmogonMove(state.format, attackerMon, moveName, defenderMon, field) || [];

    return calculate(Dex.forGen(9), attacker, defender, move, field, { hitBasePowers: null, excludeHazardsDamage: true, excludeEotDamage: true })
      .damage.filter((v) => typeof v === 'number');
  };
  const hit = (name, index, a, d, moveName, damage) => ({
    eventType: 'damage', id: name + index, turn: index + 1,
    attackerKey: a === 'Mew' ? 'p2' : 'p1', defenderKey: d === 'Mew' ? 'p2' : 'p1',
    attackerId: (a === 'Mew' ? 'p2a: ' : 'p1a: ') + a, defenderId: (d === 'Mew' ? 'p2a: ' : 'p1a: ') + d,
    attackerName: (a === 'Mew' ? 'p2: ' : 'p1: ') + a, defenderName: (d === 'Mew' ? 'p2: ' : 'p1: ') + d,
    moveName, damage,
    attackerStartHp: SPECIES[a].maxhp, attackerMaxHp: SPECIES[a].maxhp,
    startHp: SPECIES[d].maxhp, endHp: SPECIES[d].maxhp - damage, maxHp: SPECIES[d].maxhp,
    crit: false, effectiveness: 'neutral', rawLine: '|-damage|',
    attackerStatus: '', defenderStatus: '', attackerSnapshot: {}, defenderSnapshot: {},
  });
  const summarize = (name, state, events, truthMew, stat) => {
    const estimate = (Object.values(inferHackmonsSpread(state, events, 0))[0] || {}).estimate || {};
    const matches = estimate.matches || [];
    const truthStat = calcPokemonSpreadStats(state.format, truthMew)[stat];
    const estimateStat = estimate.evs ? calcPokemonSpreadStats(state.format, { ...truthMew, nature: estimate.nature, ivs: estimate.ivs, evs: estimate.evs })[stat] : null;

    return {
      name,
      stat,
      truthStat,
      estimateStat,
      events: matches.map((m) => ({ observed: m.observedDamage, range: m.rollRange, outlier: m.outlier || null })),
      modifiers: (estimate.inferredModifiers || []).map((m) => m.modifier?.id + (m.adopted ? ' (adopted)' : '')),
      ok: matches.length === events.length
        && matches.every((m) => !m.outlier)
        && !(estimate.inferredModifiers || []).length
        && Math.abs(estimateStat - truthStat) <= truthStat * 0.1,
    };
  };
  const leakState = (name, vaporeonPatch = {}, mewPatch = {}) => {
    const state = createState('leak-' + name);
    state.p1.pokemon = state.p1.pokemon.map((mon) => (mon.speciesForme === 'Vaporeon' ? { ...mon, ability: '', item: '', ...vaporeonPatch } : mon));
    state.p2.pokemon = state.p2.pokemon.map((mon) => ({ ...mon, ability: '', dirtyAbility: null, item: '', dirtyItem: null, ...mewPatch }));

    return state;
  };
  const vaporeonHits = (name, vaporeonPatch) => {
    const truthMew = { ...createState('t').p2.pokemon[0], ability: '', item: '', nature: 'Bold', ivs: fullIvs, evs: stats(0, 0, 252, 0, 0, 0) };
    const state = leakState(name, vaporeonPatch);
    const cleanVaporeon = { ...state.p1.pokemon[0], ...Object.fromEntries(Object.keys(vaporeonPatch).map((k) => [k, k === 'moveOverrides' ? {} : null])) };
    const rolls = forward(state, cleanVaporeon, truthMew, 'Waterfall', [state.p1, state.p2]);

    return summarize(name, state, [hit(name, 0, 'Vaporeon', 'Mew', 'Waterfall', rolls[3]), hit(name, 1, 'Vaporeon', 'Mew', 'Waterfall', rolls[12])], truthMew, 'def');
  };

  // Mew's Huge Power was revealed (its epoch's ability, resolved onto every hit in it) but Mew holds
  // Insomnia NOW (a later Worry Seed): its hits read Huge Power, before and after the reveal alike
  const hpTruth = { ...createState('t').p2.pokemon[0], ability: 'Huge Power', item: '', nature: 'Serious', ivs: fullIvs, evs: zeroStats };
  const hpState = leakState('revealed-ability', {}, { ability: 'Insomnia' });
  const hpRolls = forward(hpState, hpTruth, hpState.p1.pokemon[0], 'Body Slam', [hpState.p2, hpState.p1]);
  const hpHit = (index, damage) => ({
    ...hit('hp', index, 'Mew', 'Vaporeon', 'Body Slam', damage),
    attackerSnapshot: { abilityConfirmed: true, revealedAbility: 'Huge Power' },
  });
  results.push(summarize('revealed-ability-not-live', hpState, [hpHit(0, hpRolls[3]), hpHit(1, hpRolls[12])], hpTruth, 'atk'));

  // Mew's side is protected and Helping Handed RIGHT NOW (this turn's live volatiles): its earlier Body
  // Slams were neither -- read with the live side they calc'd as blocked/boosted
  {
    const sideTruth = { ...createState('t').p2.pokemon[0], ability: '', item: '', nature: 'Adamant', ivs: fullIvs, evs: stats(0, 252, 0, 0, 0, 0) };
    const sideState = leakState('live-side');
    const sideRolls = forward(sideState, sideTruth, sideState.p1.pokemon[0], 'Body Slam', [sideState.p2, sideState.p1]);
    sideState.p2 = { ...sideState.p2, side: { ...sideState.p2.side, isHelpingHand: true } };
    sideState.p1 = { ...sideState.p1, side: { ...sideState.p1.side, isProtected: true } };
    results.push(summarize('live-side-helping-hand-protect', sideState, [
      hit('ls', 0, 'Mew', 'Vaporeon', 'Body Slam', sideRolls[3]),
      hit('ls', 1, 'Mew', 'Vaporeon', 'Body Slam', sideRolls[12]),
    ], sideTruth, 'atk'));
  }

  results.push(vaporeonHits('calcdex-burn-on-our-attacker', { dirtyStatus: 'brn' }));
  results.push(vaporeonHits('calcdex-move-power-edit', { moveOverrides: { Waterfall: { basePower: 150 } } }));

  // Power Trick is up on Mew NOW, but its Body Slams landed before it: they read its real Atk
  const truthMew = { ...createState('t').p2.pokemon[0], ability: '', item: '', nature: 'Adamant', ivs: fullIvs, evs: stats(0, 252, 0, 0, 0, 0) };
  const ptState = leakState('power-trick-now', {}, { volatiles: { powertrick: ['powertrick'] } });
  const vaporeon = ptState.p1.pokemon[0];
  const rolls = forward(ptState, truthMew, vaporeon, 'Body Slam', [ptState.p2, ptState.p1]);
  results.push(summarize('power-trick-only-now', ptState, [
    hit('pt', 0, 'Mew', 'Vaporeon', 'Body Slam', rolls[3]),
    hit('pt', 1, 'Mew', 'Vaporeon', 'Body Slam', rolls[12]),
  ], truthMew, 'atk'));

  FAILED = results.some((result) => !result.ok);
} else if (MODE === 'unaware') {
  // Mew's (never logged) Unaware ignores our Vaporeon's stat stages: hits at +2 land at +0 damage.
  // Against +2 alone Unaware is indistinguishable from doubled Def (Fur Coat class), so one hit is at
  // +0 -- doubled Def would halve that one too. Observations from a forward calc of the truth Mew
  const truthMew = { nature: 'Serious', ivs: fullIvs, evs: zeroStats, ability: 'Unaware' };
  const unawareCase = (name, boostsPerHit) => {
    const state = createState('unaware-' + name);
    state.p2.pokemon = state.p2.pokemon.map((mon) => ({ ...mon, ability: '', dirtyAbility: null, item: '', dirtyItem: null }));
    const mew = { ...state.p2.pokemon[0], ...truthMew };
    const field = createSmogonField(state.format, state.gameType, state.field, state.p1, state.p2, [state.p1, state.p2]);
    const hit = (index, atkBoost) => {
      const vaporeon = { ...state.p1.pokemon[0], ability: '', item: '', boosts: { ...zeroStats, atk: atkBoost } };
      const attacker = createSmogonPokemon(state.format, state.gameType, vaporeon, 'Waterfall', mew);
      const defender = createSmogonPokemon(state.format, state.gameType, mew, null, vaporeon);
      const [move] = createSmogonMove(state.format, vaporeon, 'Waterfall', mew, field) || [];
      const rolls = calculate(Dex.forGen(9), attacker, defender, move, field, { hitBasePowers: null, excludeHazardsDamage: true, excludeEotDamage: true })
        .damage.filter((v) => typeof v === 'number');
      const damage = rolls[(index * 5 + 3) % 16];

      return {
        eventType: 'damage', id: name + index, turn: index + 1,
        attackerKey: 'p1', defenderKey: 'p2', attackerId: 'p1a: Vaporeon', defenderId: 'p2a: Mew',
        attackerName: 'p1: Vaporeon', defenderName: 'p2: Mew', moveName: 'Waterfall', damage,
        attackerStartHp: SPECIES.Vaporeon.maxhp, attackerMaxHp: SPECIES.Vaporeon.maxhp,
        startHp: SPECIES.Mew.maxhp, endHp: SPECIES.Mew.maxhp - damage, maxHp: SPECIES.Mew.maxhp,
        crit: false, effectiveness: 'neutral', rawLine: '|-damage|',
        attackerBoosts: { ...zeroStats, atk: atkBoost }, defenderBoosts: { ...zeroStats },
      };
    };
    const estimate = (Object.values(inferHackmonsSpread(state, boostsPerHit.map((boost, index) => hit(index, boost)), 0))[0] || {}).estimate || {};

    return {
      name,
      modifiers: (estimate.inferredModifiers || []).map((m) => m.modifier?.id + (m.adopted ? ' (adopted)' : '')),
      outliers: (estimate.matches || []).filter((m) => m.outlier).length,
    };
  };

  const boosted = unawareCase('boosted-and-plain', [2, 2, 0]);
  results.push({ ...boosted, ok: boosted.modifiers.includes('ability-unaware (adopted)') && !boosted.outliers });

  // control: no stages to ignore -- the same Unaware is invisible and nothing may be proposed
  const plain = unawareCase('no-stages', [0, 0, 0]);
  results.push({ ...plain, ok: !plain.modifiers.length && !plain.outliers });

  FAILED = results.some((result) => !result.ok);
} else if (MODE === 'knownparentalbond') {
  // OUR Vaporeon has a known Parental Bond and hits the inferred Mew with single-hit Waterfall: the
  // log shows 2 hits (100% + 25%). The calc only splits them that way at move.hits === 1, so the
  // observed count must not be forced onto the move -- as 2 equal hits the prediction runs ~60% high
  // and the real damage reads as a too-low outlier that proposes a defensive class for Mew
  const truthMew = { nature: 'Serious', ivs: fullIvs, evs: zeroStats };
  const pbState = (suffix) => {
    const state = createState(suffix);

    return {
      ...state,
      p1: { ...state.p1, pokemon: state.p1.pokemon.map((mon) => (mon.speciesForme === 'Vaporeon' ? { ...mon, ability: 'Parental Bond' } : mon)) },
      p2: { ...state.p2, pokemon: state.p2.pokemon.map((mon) => ({ ...mon, ability: '', dirtyAbility: null, item: '', dirtyItem: null })) },
    };
  };
  // forward oracle, independent of the search: the parent and child hits for the truth Mew
  const oracleState = pbState('oracle');
  const vaporeon = oracleState.p1.pokemon.find((p) => p.speciesForme === 'Vaporeon');
  const mew = { ...oracleState.p2.pokemon[0], ...truthMew };
  const oracleField = createSmogonField(oracleState.format, oracleState.gameType, oracleState.field, oracleState.p1, oracleState.p2, [oracleState.p1, oracleState.p2]);
  const oracleAttacker = createSmogonPokemon(oracleState.format, oracleState.gameType, vaporeon, 'Waterfall', mew);
  const oracleDefender = createSmogonPokemon(oracleState.format, oracleState.gameType, mew, null, vaporeon);
  const [oracleMove] = createSmogonMove(oracleState.format, vaporeon, 'Waterfall', mew, oracleField) || [];
  const [parent, child] = calculate(Dex.forGen(9), oracleAttacker, oracleDefender, oracleMove, oracleField, { hitBasePowers: null, excludeHazardsDamage: true, excludeEotDamage: true }).damage;
  const pbHit = (id, turn, roll) => {
    const hitDamages = [parent[roll], child[roll]];
    const damage = hitDamages[0] + hitDamages[1];

    return {
      eventType: 'damage', id, turn,
      attackerKey: 'p1', defenderKey: 'p2',
      attackerId: 'p1a: Vaporeon', defenderId: 'p2a: Mew',
      attackerName: 'p1: Vaporeon', defenderName: 'p2: Mew',
      moveName: 'Waterfall', damage, hits: 2, hitDamages,
      attackerStartHp: SPECIES.Vaporeon.maxhp, attackerMaxHp: SPECIES.Vaporeon.maxhp,
      startHp: SPECIES.Mew.maxhp, endHp: SPECIES.Mew.maxhp - damage, maxHp: SPECIES.Mew.maxhp,
      crit: false, effectiveness: 'neutral', rawLine: '|-damage|',
    };
  };
  const events = [pbHit('pb1', 1, 4), pbHit('pb2', 2, 11)];
  // the parent hit KO'd: one hit landed (-hitcount 1), Mew at 0 -- only the parent's rolls happened
  const koHit = (id, turn, roll) => ({
    ...pbHit(id, turn, roll), hits: 1, hitDamages: [parent[roll]], damage: parent[roll], startHp: parent[roll], endHp: 0,
  });
  const state = pbState('known-pb');
  const estimate = (Object.values(inferHackmonsSpread(state, events, 0))[0] || {}).estimate || {};
  const matches = estimate.matches || [];
  const modifiers = (estimate.inferredModifiers || []).map((m) => m.modifier?.id + (m.adopted ? ' (adopted)' : ''));

  results.push({
    name: 'known-attacker-parental-bond',
    oracle: { parent: [parent[0], parent[15]], child: [child[0], child[15]] },
    events: matches.map((m) => ({ observed: m.observedDamage, range: m.rollRange, outlier: m.outlier || null })),
    modifiers,
    ok: matches.length === events.length
      && matches.every((m) => !m.outlier && m.rollRange?.[0] <= m.observedDamage && m.observedDamage <= m.rollRange?.[1])
      && modifiers.length === 0,
  });

  const koMatch = ((Object.values(inferHackmonsSpread(pbState('known-pb-ko'), [...events, koHit('pb3', 3, 8)], 0))[0] || {}).estimate?.matches || [])
    .find((m) => m.eventId === 'pb3');
  results.push({
    name: 'known-attacker-parental-bond-parent-ko',
    range: koMatch?.rollRange,
    oracleParent: [parent[0], parent[15]],
    // the KO'd hit's modelled range is the parent's alone (parent + child would run ~25% higher)
    ok: !!koMatch && koMatch.rollRange?.[1] <= parent[15] + 2,
  });

  FAILED = results.some((result) => !result.ok);
} else if (MODE === 'speedevidence') {
  // turn order is Speed evidence only once priority is known and the known mon's own Speed is
  // modelled. Deoxys-Attack/Vaporeon are p1 = authPlayerKey (known side); Mew's ability is unknown.
  const orderEvent = ({ id, faster, fasterMove, slower, slowerMove, field }) => ({
    eventType: 'speed', id, turn: 1,
    attackerKey: faster === 'Mew' ? 'p2' : 'p1', defenderKey: slower === 'Mew' ? 'p2' : 'p1',
    attackerId: (faster === 'Mew' ? 'p2a: ' : 'p1a: ') + faster, defenderId: (slower === 'Mew' ? 'p2a: ' : 'p1a: ') + slower,
    attackerName: (faster === 'Mew' ? 'p2: ' : 'p1: ') + faster, defenderName: (slower === 'Mew' ? 'p2: ' : 'p1: ') + slower,
    moveName: fasterMove, slowerMoveName: slowerMove, field, rawLine: '|move|',
  });
  const speState = (suffix, vaporeonAbility, deoxysItem) => {
    const state = createState(suffix);

    return {
      ...state,
      // the known side's Speed is read from its server stats, as for a real battle's own team
      p1: {
        ...state.p1,
        pokemon: state.p1.pokemon.map((mon) => ({
          ...mon,
          ability: mon.speciesForme === 'Vaporeon' && vaporeonAbility ? vaporeonAbility : mon.ability,
          item: mon.speciesForme === 'Deoxys-Attack' && deoxysItem ? deoxysItem : mon.item,
          serverStats: calcPokemonSpreadStats(state.format, mon),
        })),
      },
      p2: { ...state.p2, pokemon: state.p2.pokemon.map((mon) => ({ ...mon, ability: '', dirtyAbility: null, item: '', dirtyItem: null })) },
    };
  };
  const speNature = { Timid: 1.1, Hasty: 1.1, Jolly: 1.1, Naive: 1.1, Brave: 0.9, Relaxed: 0.9, Quiet: 0.9, Sassy: 0.9 };
  const summarize = (name, state, events) => {
    const estimate = (Object.values(inferHackmonsSpread(state, events, 0))[0] || {}).estimate || {};
    const speStat = estimate.ivs && estimate.evs
      ? Math.floor((Math.floor(((2 * 100 + estimate.ivs.spe + Math.floor(estimate.evs.spe / 4)) * 100) / 100) + 5) * (speNature[estimate.nature] || 1))
      : null;

    return { name, speStat, modifiers: (estimate.inferredModifiers || []).map((m) => m.modifier?.id + (m.adopted ? ' (adopted)' : '')) };
  };
  const bodySlam = damageEvent({ id: 'bs', turn: 1, moveName: 'Body Slam', damage: 70, target: 'Vaporeon' });

  // Thunder Wave is a Status move: an unrevealed Prankster makes Mew's first move pure priority,
  // so outspeeding 336-Spe Deoxys-Attack (unreachable for ANY Mew spread, max 328) proves nothing
  const prankster = summarize('prankster-status-first', speState('prankster'), [
    bodySlam,
    orderEvent({ id: 'p1', faster: 'Mew', fasterMove: 'Thunder Wave', slower: 'Deoxys-Attack', slowerMove: 'Psycho Boost' }),
  ]);
  results.push({ ...prankster, ok: !prankster.modifiers.length });

  // but moving SECOND with Recover is still Speed evidence: Prankster/Triage only raise priority, so a
  // raised Recover would have beaten Vaporeon's Waterfall. Mew (min 184 Spe) behind the 166-Spe
  // Vaporeon is infeasible, so a Speed-lowering class must be proposed (read as priority-unknowable,
  // the order was dropped and nothing was)
  const statusSecond = summarize('status-move-second', speState('statussecond'), [
    bodySlam,
    orderEvent({ id: 'r1', faster: 'Vaporeon', fasterMove: 'Waterfall', slower: 'Mew', slowerMove: 'Recover' }),
  ]);
  results.push({ ...statusSecond, ok: statusSecond.modifiers.length > 0 });

  // the log showed Mew's Quark Drive boosting Speed (x1.5): outspeeding the 336-Spe Deoxys-Attack is
  // then reachable (Mew's max 328 x1.5 = 492) and needs no Choice Scarf to explain it
  const quarkDrive = summarize('observed-quark-drive-speed', speState('quarkdrive'), [
    bodySlam,
    { ...orderEvent({ id: 'q1', faster: 'Mew', fasterMove: 'Body Slam', slower: 'Deoxys-Attack', slowerMove: 'Psycho Boost' }), attackerSnapshot: { boostedStat: 'spe' } },
  ]);
  results.push({ ...quarkDrive, ok: !quarkDrive.modifiers.length && quarkDrive.speStat > 224 });

  // our Deoxys-Attack (336 Spe) holds Lagging Tail, so it moved after Mew whatever the Speeds: the order
  // proves nothing (read as Speed, Mew outsped 336 -- unreachable -- and Choice Scarf was proposed)
  const laggingTail = summarize('our-lagging-tail', speState('laggingtail', null, 'Lagging Tail'), [
    bodySlam,
    orderEvent({ id: 'l1', faster: 'Mew', fasterMove: 'Body Slam', slower: 'Deoxys-Attack', slowerMove: 'Psycho Boost' }),
  ]);
  results.push({ ...laggingTail, ok: !laggingTail.modifiers.length });

  // our Swift Swim Vaporeon (166 Spe) is 332 in rain: moving first caps Mew at <= 331, not <= 165
  const swiftSwim = summarize('our-swift-swim-in-rain', speState('swiftswim', 'Swift Swim'), [
    bodySlam,
    orderEvent({ id: 'w1', faster: 'Vaporeon', fasterMove: 'Waterfall', slower: 'Mew', slowerMove: 'Body Slam', field: { weather: 'Rain' } }),
  ]);
  results.push({ ...swiftSwim, ok: swiftSwim.speStat > 166 && !swiftSwim.modifiers.length });

  // control: with no rain the 166-Spe Vaporeon moving first is infeasible for EVERY Mew spread (its
  // minimum is 184: 0 IV/0 EV/-Spe), so a Speed-lowering class must be proposed -- proving the rain,
  // and not a dead speed event, is what clears the case above
  const noRain = summarize('control-no-rain', speState('norain', 'Swift Swim'), [
    bodySlam,
    orderEvent({ id: 'n1', faster: 'Vaporeon', fasterMove: 'Waterfall', slower: 'Mew', slowerMove: 'Body Slam' }),
  ]);
  results.push({ ...noRain, ok: noRain.modifiers.length > 0 });

  FAILED = results.some((result) => !result.ok);
} else if (MODE === 'speedcontext') {
  // the known mon's Speed AS OF the order: its side's Tailwind, the item it held then, its real (server)
  // stats; and a Trick Room pair (already swapped by the parser) whose first mover may have been a
  // silent priority raise. Vaporeon (166 Spe) / Deoxys-Attack (336) are ours; Mew spans 184..328.
  const order = ({ id, faster, fasterMove, slower, slowerMove, ...rest }) => ({
    eventType: 'speed', id, turn: 1,
    attackerKey: faster === 'Mew' ? 'p2' : 'p1', defenderKey: slower === 'Mew' ? 'p2' : 'p1',
    attackerId: (faster === 'Mew' ? 'p2a: ' : 'p1a: ') + faster, defenderId: (slower === 'Mew' ? 'p2a: ' : 'p1a: ') + slower,
    attackerName: (faster === 'Mew' ? 'p2: ' : 'p1: ') + faster, defenderName: (slower === 'Mew' ? 'p2: ' : 'p1: ') + slower,
    moveName: fasterMove, slowerMoveName: slowerMove, rawLine: '|move|', ...rest,
  });
  const speState = (suffix, vaporeonPatch = {}) => {
    const state = createState(suffix);

    return {
      ...state,
      p1: {
        ...state.p1,
        pokemon: state.p1.pokemon.map((mon) => {
          const serverStats = calcPokemonSpreadStats(state.format, mon);
          const patched = mon.speciesForme === 'Vaporeon' ? { ...mon, ...vaporeonPatch } : mon;

          return { ...patched, serverStats, spreadStats: calcPokemonSpreadStats(state.format, patched) };
        }),
      },
      p2: { ...state.p2, pokemon: state.p2.pokemon.map((mon) => ({ ...mon, ability: '', dirtyAbility: null, item: '', dirtyItem: null })) },
    };
  };
  const speNature = { Timid: 1.1, Hasty: 1.1, Jolly: 1.1, Naive: 1.1, Brave: 0.9, Relaxed: 0.9, Quiet: 0.9, Sassy: 0.9 };
  const summarize = (name, state, events) => {
    const mon = Object.values(inferHackmonsSpread(state, events, 0))[0] || {};
    const estimate = mon.estimate || {};
    const speStat = estimate.ivs && estimate.evs
      ? Math.floor((Math.floor(((2 * 100 + estimate.ivs.spe + Math.floor(estimate.evs.spe / 4)) * 100) / 100) + 5) * (speNature[estimate.nature] || 1))
      : null;

    return { name, speStat, modifiers: (estimate.inferredModifiers || []).map((m) => m.modifier?.id + (m.adopted ? ' (adopted)' : '')), speedNotes: mon.speedNotes || [] };
  };
  const bodySlam = damageEvent({ id: 'bs', turn: 1, moveName: 'Body Slam', damage: 70, target: 'Vaporeon' });
  const vaporeonFirst = (id, extra = {}) => order({ id, faster: 'Vaporeon', fasterMove: 'Waterfall', slower: 'Mew', slowerMove: 'Body Slam', ...extra });

  // our Tailwind doubles Vaporeon to 332: moving first caps Mew at <= 332, reachable
  const tailwind = summarize('our-tailwind', speState('tailwind'), [bodySlam, vaporeonFirst('t1', { attackerSide: { isTailwind: true } })]);
  results.push({ ...tailwind, ok: !tailwind.modifiers.length });

  // Trick Room, swapped by the parser: Mew moved FIRST with a Status move, which an unrevealed
  // Prankster may have raised -- unreadable, not "Mew <= 166"
  const trickRoom = summarize('trick-room-prankster-first', speState('trickroom'), [
    bodySlam,
    order({ id: 'tr1', faster: 'Vaporeon', fasterMove: 'Waterfall', slower: 'Mew', slowerMove: 'Thunder Wave', trickRoom: true }),
  ]);
  results.push({ ...trickRoom, ok: !trickRoom.modifiers.length });

  // our Vaporeon held a Choice Scarf then (249), Knocked Off since: the order caps Mew at <= 249
  const lostScarf = summarize('our-scarf-lost-later', speState('lostscarf', { item: '', prevItem: 'Choice Scarf' }), [
    bodySlam,
    vaporeonFirst('s1', { attackerSnapshot: { itemLost: false } }),
  ]);
  results.push({ ...lostScarf, ok: !lostScarf.modifiers.length });

  // a Calcdex edit of our Vaporeon's spread (Timid 252 Spe) is not its real 166 Spe: moving first
  // is still infeasible for every Mew, so a Speed-lowering class must be proposed
  const edited = summarize('our-spread-edited-in-calcdex', speState('edited', { nature: 'Timid', evs: stats(0, 0, 0, 0, 0, 252) }), [
    bodySlam,
    vaporeonFirst('e1'),
  ]);
  results.push({ ...edited, ok: edited.modifiers.length > 0 });

  // Mew's Choice Scarf was revealed (Frisk/Trick/Knock Off) -- which pins its item slot, so no Scarf
  // hypothesis can stand in. Outspeeding our 336 Deoxys-Attack then needs only 224 raw, not an
  // unreachable 336 (Mew's max is 328)
  const scarfState = (suffix, mewPatch) => {
    const state = speState(suffix);

    return { ...state, p2: { ...state.p2, pokemon: state.p2.pokemon.map((mon) => ({ ...mon, ...mewPatch })) } };
  };
  const deoxysOutsped = (id, snapshot) => order({
    id, faster: 'Mew', fasterMove: 'Body Slam', slower: 'Deoxys-Attack', slowerMove: 'Psycho Boost', attackerSnapshot: snapshot,
  });
  // (four of them: read without the Scarf, every Mew violates them and the estimate is pulled to its max)
  const revealedScarf = summarize('their-revealed-scarf', scarfState('scarf', { item: 'Choice Scarf' }), [
    bodySlam,
    ...[1, 2, 3, 4].map((i) => deoxysOutsped('rs' + i, { itemConfirmed: true, revealedItem: 'choicescarf' })),
  ]);
  results.push({ ...revealedScarf, ok: revealedScarf.speStat <= 300 && revealedScarf.speStat >= 224 });

  // ... and one Knocked Off since: held at the time, so it still applied
  const knockedScarf = summarize('their-scarf-knocked-off-later', scarfState('knocked', { item: '', prevItem: 'Choice Scarf' }), [
    bodySlam,
    ...[1, 2, 3, 4].map((i) => deoxysOutsped('ks' + i, { itemLost: false })),
  ]);
  results.push({ ...knockedScarf, ok: knockedScarf.speStat <= 300 && knockedScarf.speStat >= 224 });

  // Mew's (never logged) Swift Swim: in rain it outsped our 336 Deoxys-Attack, out of it our Tailwind
  // Vaporeon (332) outsped it. A flat Scarf can't do both (raw >= 224 and raw <= 221); x2 in rain only can
  const swiftSwim = summarize('their-swift-swim', speState('swiftswim'), [
    bodySlam,
    ...[1, 2].map((i) => order({
      id: 'ss' + i, faster: 'Mew', fasterMove: 'Body Slam', slower: 'Deoxys-Attack', slowerMove: 'Psycho Boost', field: { weather: 'Rain' },
    })),
    ...[1, 2].map((i) => vaporeonFirst('sd' + i, { attackerSide: { isTailwind: true } })),
  ]);
  results.push({ ...swiftSwim, ok: swiftSwim.modifiers.includes('ability-spe-2-rain (adopted)') && swiftSwim.speStat >= 184 && swiftSwim.speStat <= 332 });

  // many one-sided orders, Mew between 166 and 336: no evidence favours any Speed inside the window,
  // so the estimate must not be dragged onto either bound
  const window = summarize('no-bound-hugging', speState('window'), [
    bodySlam,
    ...Array.from({ length: 8 }, (_, i) => order({ id: 'lo' + i, faster: 'Mew', fasterMove: 'Body Slam', slower: 'Vaporeon', slowerMove: 'Waterfall' })),
    ...Array.from({ length: 8 }, (_, i) => order({ id: 'hi' + i, faster: 'Deoxys-Attack', fasterMove: 'Psycho Boost', slower: 'Mew', slowerMove: 'Body Slam' })),
  ]);
  results.push({ ...window, ok: window.speStat >= 176 && window.speStat <= 326 && !window.modifiers.length });

  FAILED = results.some((result) => !result.ok);
} else if (MODE === 'powerhistory') {
  // moves whose power doubles on something earlier in the turn. Observations come from a FORWARD
  // oracle at one fixed Mew spread with an explicit base power (independent of the code under test),
  // anchored by a Body Slam at that same spread -- so a correctly modelled event is in range with no
  // modifier, and an unmodelled one is off by exactly x2.
  const mewSpread = { nature: 'Adamant', ivs: fullIvs, evs: stats(0, 252, 0, 0, 4, 252) };
  const forward = (moveName, basePower, target = 'Vaporeon') => {
    const rolls = forwardMoveRolls(mewSpread, moveName, basePower, target);

    return rolls[Math.floor(rolls.length / 2)];
  };

  const powerState = (suffix, item = '') => {
    const state = createState(suffix);

    return {
      ...state,
      p2: { ...state.p2, pokemon: state.p2.pokemon.map((mon) => ({ ...mon, ability: '', dirtyAbility: null, item, dirtyItem: null })) },
    };
  };
  const scenario = (name, moveName, basePower, powerDoubled, effectiveness, item = '') => {
    const itemRolls = (move, bp) => forwardMoveRolls(mewSpread, move, bp, 'Vaporeon', { attacker: { item } });
    const median = (rolls) => rolls[Math.floor(rolls.length / 2)];
    const events = [
      damageEvent({ id: name + '0', turn: 1, moveName: 'Body Slam', damage: median(itemRolls('Body Slam', 85)) }),
      ...[1, 2].map((turn) => ({
        ...damageEvent({ id: name + turn, turn: turn + 1, moveName, damage: median(itemRolls(moveName, basePower)), effectiveness }),
        powerDoubled,
      })),
    ];
    const estimate = (Object.values(inferHackmonsSpread(powerState(name, item), events, 0))[0] || {}).estimate || {};
    const matches = estimate.matches || [];
    const modifiers = (estimate.inferredModifiers || []).map((m) => m.modifier?.id + (m.adopted ? ' (adopted)' : ''));
    const outliers = matches.filter((m) => !!m.outlier).map((m) => m.moveName + ' ' + m.observedDamage + ' ' + JSON.stringify(m.rollRange));

    results.push({ name, modifiers, outliers, ok: !modifiers.length && !outliers.length });
  };

  scenario('avalanche-doubled', 'Avalanche', 120, true, 'resisted');
  scenario('payback-doubled', 'Payback', 100, true, 'neutral');
  scenario('bolt-beak-plain', 'Bolt Beak', 85, false, 'super');
  // Mew's known Black Glasses (x1.2 on Dark moves) must stay applied on top of the doubling
  scenario('payback-doubled-black-glasses', 'Payback', 100, true, 'neutral', 'Black Glasses');
  // control: an undoubled Avalanche is what the calc already modelled, before and after
  scenario('control-avalanche-plain', 'Avalanche', 60, false, 'resisted');

  FAILED = results.some((result) => !result.ok);
} else if (MODE === 'survivals') {
  // Focus Sash/Sturdy/Endure (and False Swipe) cap a hit at the defender's HP - 1: the real roll was
  // AT LEAST the observation, exactly like a KO. So a capped hit (251 -> 1 HP, observed 250) must score
  // exactly like a KO with the SAME observation (250 -> 0 HP) -- identical estimate, no outlier.
  const spread = { nature: 'Adamant', ivs: fullIvs, evs: stats(0, 252, 0, 0, 4, 252) };
  const edgeRolls = forwardMoveRolls(spread, 'Double-Edge', 120, 'Deoxys-Attack');
  const anchorRolls = forwardMoveRolls(spread, 'Body Slam', 85, 'Vaporeon');
  const anchor = damageEvent({ id: 'a0', turn: 1, moveName: 'Body Slam', damage: anchorRolls[Math.floor(anchorRolls.length / 2)] });
  const capState = (suffix) => {
    const state = createState(suffix);

    return { ...state, p2: { ...state.p2, pokemon: state.p2.pokemon.map((mon) => ({ ...mon, ability: '', dirtyAbility: null, item: '', dirtyItem: null })) } };
  };
  const estimateOf = (name, event) => {
    const estimate = (Object.values(inferHackmonsSpread(capState(name), [anchor, event], 0))[0] || {}).estimate || {};

    return {
      spread: JSON.stringify([estimate.nature, estimate.ivs, estimate.evs]),
      outliers: (estimate.matches || []).filter((m) => !!m.outlier).map((m) => m.moveName + ' ' + m.observedDamage + ' ' + JSON.stringify(m.rollRange)),
    };
  };
  const capped = estimateOf('capped', {
    ...damageEvent({ id: 'c1', turn: 2, moveName: 'Double-Edge', damage: 250, target: 'Deoxys-Attack' }),
    startHp: 251, endHp: 1, survivalCapped: true,
  });
  const ko = estimateOf('ko', {
    ...damageEvent({ id: 'k1', turn: 2, moveName: 'Double-Edge', damage: 250, target: 'Deoxys-Attack' }),
    startHp: 250, endHp: 0,
  });

  results.push({
    name: 'sash-capped-equals-ko',
    edgeMinRoll: Math.min(...edgeRolls),
    capped,
    ko,
    // the oracle must actually overkill (else the cap never engaged), and the two must agree
    ok: Math.min(...edgeRolls) > 250 && capped.spread === ko.spread && !capped.outliers.length,
  });

  FAILED = results.some((result) => !result.ok);
} else if (MODE === 'eventitems') {
  // the item a mon held AT THE TIME of each hit: one consumed by that very hit (a resist berry, a Gem)
  // or one it only lost later (Knock Off) still applied. Observations come from the forward oracle
  // with the real item at one fixed Mew spread, so a correctly modelled event is in range with no
  // modifier; an unmodelled one is off by the item's multiplier.
  const spread = { nature: 'Adamant', ivs: fullIvs, evs: stats(0, 252, 0, 0, 4, 252) };
  const median = (rolls) => rolls[Math.floor(rolls.length / 2)];
  const itemState = (suffix, mewPatch, vaporeonPatch) => {
    const state = createState(suffix);

    return {
      ...state,
      p1: { ...state.p1, pokemon: state.p1.pokemon.map((mon) => (mon.speciesForme === 'Vaporeon' ? { ...mon, ...vaporeonPatch } : mon)) },
      p2: { ...state.p2, pokemon: state.p2.pokemon.map((mon) => ({ ...mon, ability: '', dirtyAbility: null, item: '', dirtyItem: null, ...mewPatch })) },
    };
  };
  const scenario = (name, state, events) => {
    const estimate = (Object.values(inferHackmonsSpread(state, events, 0))[0] || {}).estimate || {};
    const modifiers = (estimate.inferredModifiers || []).map((m) => m.modifier?.id + (m.adopted ? ' (adopted)' : ''));
    const outliers = (estimate.matches || []).filter((m) => !!m.outlier).map((m) => m.moveName + ' ' + m.observedDamage + ' ' + JSON.stringify(m.rollRange));

    results.push({ name, modifiers, outliers, ok: !modifiers.length && !outliers.length });
  };
  const crunch = (id, turn) => damageEvent({ id, turn, moveName: 'Crunch', damage: median(forwardMoveRolls(spread, 'Crunch', 80, 'Vaporeon')) });

  // our Vaporeon ate a Chilan Berry (halves one Normal hit) right before Mew's Body Slam; the Crunch
  // before it is unaffected either way. Vaporeon's live item is gone; Showdown keeps it as prevItem.
  const berryRoll = median(forwardMoveRolls(spread, 'Body Slam', 85, 'Vaporeon', { defender: { item: 'Chilan Berry' } }));
  scenario('resist-berry-eaten', itemState('berry', {}, { item: '', prevItem: 'Chilan Berry' }), [
    crunch('b0', 1),
    { ...damageEvent({ id: 'b1', turn: 2, moveName: 'Body Slam', damage: berryRoll }), defenderSnapshot: { consumedItem: 'Chilan Berry', itemLost: true } },
    { ...damageEvent({ id: 'b2', turn: 3, moveName: 'Body Slam', damage: median(forwardMoveRolls(spread, 'Body Slam', 85, 'Vaporeon')) }), defenderSnapshot: { itemLost: true } },
  ]);

  // Mew's Normal Gem (x1.3) was spent on its Body Slam
  const gemRoll = median(forwardMoveRolls(spread, 'Body Slam', 85, 'Vaporeon', { attacker: { item: 'Normal Gem' } }));
  scenario('gem-spent', itemState('gem', { prevItem: 'Normal Gem' }), [
    crunch('g0', 1),
    { ...damageEvent({ id: 'g1', turn: 2, moveName: 'Body Slam', damage: gemRoll }), attackerSnapshot: { consumedItem: 'Normal Gem', itemLost: true } },
  ]);

  // Mew's Choice Band was knocked off on turn 3: both earlier hits used it
  const bandRoll = median(forwardMoveRolls(spread, 'Body Slam', 85, 'Vaporeon', { attacker: { item: 'Choice Band' } }));
  scenario('band-knocked-off-later', itemState('band', { prevItem: 'Choice Band' }), [
    damageEvent({ id: 'k1', turn: 1, moveName: 'Body Slam', damage: bandRoll }),
    damageEvent({ id: 'k2', turn: 2, moveName: 'Body Slam', damage: bandRoll }),
  ]);

  // Mew's Choice Band was Tricked away later (its live item is now the Leftovers it got back): the hits
  // before the swap carry it, as the parser resolves from the swap's own -item lines
  scenario('band-tricked-away-later', itemState('trick', { item: 'Leftovers' }), [
    { ...damageEvent({ id: 't1', turn: 1, moveName: 'Body Slam', damage: bandRoll }), attackerSnapshot: { heldItem: 'Choice Band' } },
    { ...damageEvent({ id: 't2', turn: 2, moveName: 'Body Slam', damage: bandRoll }), attackerSnapshot: { heldItem: 'Choice Band' } },
  ]);

  // control: no item, ever
  scenario('control-no-item', itemState('none'), [
    crunch('n0', 1),
    damageEvent({ id: 'n1', turn: 2, moveName: 'Body Slam', damage: median(forwardMoveRolls(spread, 'Body Slam', 85, 'Vaporeon')) }),
  ]);

  FAILED = results.some((result) => !result.ok);
} else if (MODE === 'placeholderitem') {
  // an opponent's unrevealed item is modelled as an inert berry, not as none: every Cup mon holds
  // something, and "none" doubles Acrobatics. Mew really holds an item (Leftovers here) when it Acrobatics,
  // so its observed damage is the undoubled roll. The client-seen Mew (source 'client', nothing revealed) must
  // fit with no modifier; the control, whose item is known-empty (source 'server', the same state otherwise),
  // models the doubling and so cannot fit -- without that, a pass here would say nothing.
  const spread = { nature: 'Adamant', ivs: fullIvs, evs: stats(0, 252, 0, 0, 4, 252) };
  const median = (rolls) => rolls[Math.floor(rolls.length / 2)];
  const mewState = (suffix, source) => {
    const state = createState(suffix);

    return {
      ...state,
      p2: { ...state.p2, pokemon: state.p2.pokemon.map((mon) => ({ ...mon, source, ability: '', dirtyAbility: null, item: '', dirtyItem: null })) },
    };
  };
  const events = () => [
    damageEvent({ id: 'a0', turn: 1, moveName: 'Crunch', damage: median(forwardMoveRolls(spread, 'Crunch', 80, 'Vaporeon')) }),
    ...[2, 3].map((turn) => damageEvent({
      id: 'a' + turn, turn, moveName: 'Acrobatics',
      damage: median(forwardMoveRolls(spread, 'Acrobatics', 55, 'Vaporeon', { attacker: { item: 'Leftovers' } })),
    })),
  ];
  const scenario = (name, state) => {
    const estimate = (Object.values(inferHackmonsSpread(state, events(), 0))[0] || {}).estimate || {};
    const modifiers = (estimate.inferredModifiers || []).map((m) => m.modifier?.id + (m.adopted ? ' (adopted)' : ''));
    const outliers = (estimate.matches || []).filter((m) => !!m.outlier).map((m) => m.moveName + ' ' + m.observedDamage + ' ' + JSON.stringify(m.rollRange));

    return { name, modifiers, outliers };
  };

  const placeholder = scenario('client-seen-unknown-item', mewState('placeholder', 'client'));
  const control = scenario('control-known-empty', mewState('control', 'server'));

  results.push({ ...placeholder, ok: !placeholder.modifiers.length && !placeholder.outliers.length });
  results.push({ ...control, ok: control.modifiers.length > 0 || control.outliers.length > 0 });

  FAILED = results.some((result) => !result.ok);
} else if (MODE === 'stellar') {
  // a Stellar mon boosts only its first damaging use of each move type, and that use's base power is raised to
  // at least 60 (Peck 35 -> 60, then x1.2): about double the later hits. Reported from a real battle: Stunfisk-Galar's
  // first Peck did 20 and the next ones 10. Each hit's snapshot lists the types used BEFORE it. The control hands the
  // same observed damage to events that all claim an earlier use, as the end-of-battle map used to, so the first
  // hit has nothing to explain its size -- without that, a pass here would say nothing.
  const spread = { nature: 'Adamant', ivs: fullIvs, evs: stats(0, 252, 0, 0, 4, 252) };
  const stellar = { teraType: 'Stellar', terastallized: true };
  const median = (rolls) => rolls[Math.floor(rolls.length / 2)];
  const first = median(forwardMoveRolls(spread, 'Peck', 35, 'Vaporeon', { attacker: { ...stellar, stellarMoveMap: {} } }));
  const later = median(forwardMoveRolls(spread, 'Peck', 35, 'Vaporeon', { attacker: { ...stellar, stellarMoveMap: { Flying: 'Peck' } } }));
  const hit = (turn, damage, used) => ({
    ...damageEvent({ id: 'p' + turn, turn, moveName: 'Peck', damage }),
    attackerSnapshot: { terastallized: true, teraType: 'Stellar', ...(used.length ? { stellarMoves: used } : null) },
  });
  const scenario = (name, events) => {
    const estimate = (Object.values(inferHackmonsSpread(createState(name), events, 0))[0] || {}).estimate || {};
    const modifiers = (estimate.inferredModifiers || []).map((m) => m.modifier?.id + (m.adopted ? ' (adopted)' : ''));
    const outliers = (estimate.matches || []).filter((m) => !!m.outlier).map((m) => m.moveName + ' ' + m.observedDamage + ' ' + JSON.stringify(m.rollRange));

    return { name, first, later, modifiers, outliers };
  };

  const tracked = scenario('first-use-tracked', [hit(1, first, []), hit(2, later, ['Peck']), hit(3, later, ['Peck'])]);
  const control = scenario('control-every-hit-a-repeat', [hit(1, first, ['Peck']), hit(2, later, ['Peck']), hit(3, later, ['Peck'])]);

  results.push({ ...tracked, ok: first > later * 1.8 && !tracked.modifiers.length && !tracked.outliers.length });
  results.push({ ...control, ok: control.modifiers.length > 0 || control.outliers.length > 0 });

  FAILED = results.some((result) => !result.ok);
} else if (MODE === 'speedtie') {
  // Showdown breaks an exact Speed tie by coin flip, so one mon can move first one turn and second the next.
  // Reported from a real battle: Conkeldurr moved after Nuzleaf on turn 10, then first on turn 11 (KOing it
  // before it acted, so no second move to pair it with). Together that pins an exact tie. The known mon's Speed
  // is set to a value Mew can reach (250), so the tie is attainable; the control has only the first order and
  // so is a one-sided bound, not a tie.
  const known = { Vaporeon: 250 };
  const tieState = (suffix) => {
    const state = createState(suffix);

    return {
      ...state,
      p1: { ...state.p1, pokemon: state.p1.pokemon.map((mon) => ({ ...mon, serverStats: { ...calcPokemonSpreadStats(state.format, mon), spe: known[mon.speciesForme] || 1 } })) },
      p2: { ...state.p2, pokemon: state.p2.pokemon.map((mon) => ({ ...mon, ability: '', dirtyAbility: null, item: '', dirtyItem: null })) },
    };
  };
  // Mew moved after Vaporeon on turn 1; on turn 2 Vaporeon was KO'd by Mew before acting (no Vaporeon move)
  const behind = { ...speedEvent({ id: 'b1', turn: 1 }), attackerKey: 'p1', defenderKey: 'p2', attackerId: 'p1a: Vaporeon', defenderId: 'p2a: Mew', attackerName: 'p1: Vaporeon', defenderName: 'p2: Mew', moveName: 'Waterfall', slowerMoveName: 'Body Slam' };
  const ahead = { ...speedEvent({ id: 'a2', turn: 2 }), slowerMoveName: undefined };
  const noteOf = (name, events) => {
    const mon = Object.values(inferHackmonsSpread(tieState(name), events, 0))[0] || {};
    const estimate = mon.estimate || {};

    return { name, notes: mon.speedNotes || [], modifiers: (estimate.inferredModifiers || []).map((m) => m.modifier?.id), outliers: (estimate.matches || []).filter((m) => !!m.outlier).length };
  };

  const bodySlam = damageEvent({ id: 'bs', turn: 1, moveName: 'Body Slam', damage: 70, target: 'Vaporeon' });
  const tied = noteOf('both-directions', [bodySlam, behind, ahead]);
  const control = noteOf('control-one-direction', [bodySlam, behind]);

  results.push({ ...tied, ok: tied.notes.some((n) => /^Tied with (p1: )?Vaporeon \(Spe = 250\)$/.test(n)) && !tied.modifiers.length });
  results.push({ ...control, ok: control.notes.length === 1 && /^Outsped by (p1: )?Vaporeon \(Spe ≤ 250\)$/.test(control.notes[0]) });

  FAILED = results.some((result) => !result.ok);
} else if (MODE === 'useredits') {
  // what the user clicks in the Calcdex is a what-if, not something that happened. Reported from a real battle:
  // toggling CRIT on the opponent re-calculated its past hits as crits, which ignore our Defense boosts, and a
  // hit that fit was flagged as far too weak. Each case below observes what the UNEDITED battle produces and
  // then edits the Calcdex's copy of one mon; the estimate must report no outlier.
  const boosts = { atk: 0, def: 6, spa: 0, spd: 0, spe: 0 };
  const spread = { nature: 'Adamant', ivs: fullIvs, evs: stats(0, 252, 0, 0, 4, 252) };
  const rolls = forwardMoveRolls(spread, 'Crunch', 80, 'Vaporeon', { defender: { boosts } });
  const events = ['u1', 'u2'].map((id, index) => ({ ...damageEvent({ id, turn: index + 1, moveName: 'Crunch', damage: rolls[0] }), defenderBoosts: boosts }));
  const editedState = (patchOpponent, patchOurs) => (suffix) => {
    const state = createState(suffix);

    return {
      ...state,
      p1: { ...state.p1, pokemon: state.p1.pokemon.map((mon) => patchOurs({ ...mon, serverStats: { ...calcPokemonSpreadStats(state.format, mon) } }, state.format)) },
      p2: { ...state.p2, pokemon: state.p2.pokemon.map((mon) => patchOpponent(mon)) },
    };
  };
  const same = (mon) => mon;
  const cases = [
    ['no-edits', same, same],
    ['opponent-crit-toggle', (mon) => ({ ...mon, criticalHit: true }), same],
    ['our-evs-edited', same, (mon, format) => {
      const edited = { ...mon, nature: 'Lonely', evs: stats(252, 252, 0, 0, 4, 0) };

      return { ...edited, spreadStats: calcPokemonSpreadStats(format, edited) };
    }],
  ];

  // the search can absorb a changed defender into a different attacker spread with no outlier at all, so each
  // edited case must also match the unedited run's ranges
  cases.forEach(([name, patchOpponent, patchOurs]) => {
    const output = inferHackmonsSpread(editedState(patchOpponent, patchOurs)(name), events, 0);
    const matches = (Object.values(output)[0] || {}).estimate?.matches || [];

    results.push({ name, observed: rolls[0], ranges: matches.map((m) => m.rollRange), outliers: matches.filter((m) => !!m.outlier).length, ok: matches.length === 2 && !matches.some((m) => !!m.outlier)
      && (!results.length || JSON.stringify(matches.map((m) => m.rollRange)) === JSON.stringify(results[0].ranges)) });
  });

  // Tera Shell is inert off Terapagos-Terastal
  const shelled = forwardMoveRolls(spread, 'Crunch', 80, 'Vaporeon', { defender: { ability: 'Tera Shell', dirtyAbility: null } });
  const plain = forwardMoveRolls(spread, 'Crunch', 80, 'Vaporeon', { defender: { ability: '', dirtyAbility: null } });

  results.push({ name: 'tera-shell-off-terapagos', shelled: shelled[8], plain: plain[8], ok: shelled[8] === plain[8] });

  FAILED = results.some((result) => !result.ok);
} else if (MODE === 'tarshot') {
  // Tar Shot doubles the Fire damage its target takes and @smogon/calc has no notion of it. Reported from a
  // real battle: a Meltan's Fire Blast did twice the modelled damage to a tarred Palkia
  const spread = { nature: 'Modest', ivs: fullIvs, evs: stats(0, 0, 0, 252, 4, 252) };
  const rolls = forwardMoveRolls(spread, 'Flamethrower', 90, 'Vaporeon');
  // one hit before Tar Shot and one under it: a single spread only explains both if the second is doubled
  const hits = (tarShot) => [
    damageEvent({ id: 't1', turn: 1, moveName: 'Flamethrower', damage: rolls[8] }),
    { ...damageEvent({ id: 't2', turn: 2, moveName: 'Flamethrower', damage: rolls[8] * 2 }), defenderSnapshot: { tarShot } },
  ];

  [['tarred', true], ['control-no-tar-shot', false]].forEach(([name, tarShot]) => {
    const matches = (Object.values(inferHackmonsSpread(createState(name), hits(tarShot), 0))[0] || {}).estimate?.matches || [];
    const outliers = matches.filter((m) => !!m.outlier).length;

    results.push({ name, observed: [rolls[8], rolls[8] * 2], ranges: matches.map((m) => m.rollRange), outliers, ok: matches.length === 2 && (tarShot ? !outliers : !!outliers) });
  });

  FAILED = results.some((result) => !result.ok);
} else if (MODE === 'metronome') {
  // the Metronome item raises damage 20% per consecutive earlier use of the same move (x2 from the fifth); the
  // parser already counts that streak per hit as attackerMoveRepeatCount. Reported from a real battle: a
  // Drilbur's three Vacuum Waves did 18, 21, 26 percent, and the calc allowed only 18-22 for the third.
  const spread = { nature: 'Adamant', ivs: fullIvs, evs: stats(0, 252, 0, 0, 4, 252) };
  const range = (item, count) => {
    const rolls = forwardMoveRolls(spread, 'Crunch', 80, 'Vaporeon', { attacker: { item, moveRepeatCount: count } });

    return [Math.min(...rolls), Math.max(...rolls)];
  };
  const base = range('Leftovers', 0);
  const metronome = [0, 1, 2, 4, 5].map((count) => range('Metronome', count));
  const ratio = (a, b) => a[1] / b[1];

  results.push({ name: 'metronome-ramp-vs-no-item', base, metronome, ok:
    metronome[0][1] === base[1]
    && Math.abs(ratio(metronome[1], base) - 1.2) < 0.02
    && Math.abs(ratio(metronome[2], base) - 1.4) < 0.02
    && Math.abs(ratio(metronome[3], base) - 1.8) < 0.02
    && Math.abs(ratio(metronome[4], base) - 2) < 0.02 });
  // control: any other item ignores the streak
  const other = range('Leftovers', 2);

  results.push({ name: 'control-other-item-ignores-streak', other, ok: other[0] === base[0] && other[1] === base[1] });

  FAILED = results.some((result) => !result.ok);
} else if (MODE === 'sweep') {
  // observation pairs proven jointly feasible + both-interior by the forward oracle (MODE=forward)
  const pairs = [[60,188],[60,192],[60,197],[60,201],[60,205],[60,210],[60,214],[63,188],[63,192],[63,197],[63,201],[63,205],[63,208],[66,188],[66,197],[66,205],[57,188],[57,197],[57,205],[70,197],[70,205],[70,214],[73,205],[73,214]];

  for (const [bulky, frail] of pairs) {
    const a = damageEvent({ id: 'a', turn: 1, moveName: 'Body Slam', damage: bulky, target: 'Vaporeon' });
    const b = damageEvent({ id: 'b', turn: 2, moveName: 'Body Slam', damage: frail, target: 'Deoxys-Attack' });
    results.push({ pair: [bulky, frail], alone_a: report('a-' + bulky, [a]), alone_b: report('b-' + frail, [b]), both: report('both-' + bulky + '-' + frail, [a, b]) });
  }
} else {
  // FROZEN FIXTURE SET (architect-owned; the implementer must not edit this file).
  // edge-low / edge-high are observation pairs proven by MODE=forward to be jointly reachable by a
  // single Atk stat with BOTH observations strictly INSIDE their roll ranges (edge-low: Atk stats
  // 220,222,224,226,228,231; edge-high: 219,221,224,226,229,231,232). The current tree nonetheless
  // parks each small-damage observation on a range ENDPOINT -- that is the defect this slice fixes.
  results.push(report('edge-low', [
    damageEvent({ id: 'el1', turn: 1, moveName: 'Body Slam', damage: 60, target: 'Vaporeon' }),
    damageEvent({ id: 'el2', turn: 2, moveName: 'Body Slam', damage: 205, target: 'Deoxys-Attack' }),
  ]));
  results.push(report('edge-high', [
    damageEvent({ id: 'eh1', turn: 1, moveName: 'Body Slam', damage: 66, target: 'Vaporeon' }),
    damageEvent({ id: 'eh2', turn: 2, moveName: 'Body Slam', damage: 188, target: 'Deoxys-Attack' }),
  ]));
  results.push(report('multihit', [
    damageEvent({ id: 'm1', turn: 1, moveName: 'Bullet Seed', damage: 96, target: 'Vaporeon', hits: 5 }),
  ]));
  results.push(report('crit', [
    damageEvent({ id: 'c1', turn: 1, moveName: 'Body Slam', damage: 104, target: 'Vaporeon', crit: true }),
    damageEvent({ id: 'c2', turn: 2, moveName: 'Body Slam', damage: 70, target: 'Vaporeon' }),
  ]));
  results.push(report('ko-censored', [
    damageEvent({ id: 'k1', turn: 1, moveName: 'Body Slam', damage: 251, target: 'Deoxys-Attack', ko: true }),
    damageEvent({ id: 'k2', turn: 2, moveName: 'Body Slam', damage: 70, target: 'Vaporeon' }),
  ]));
  results.push(report('speed-plus-damage', [
    damageEvent({ id: 's1', turn: 1, moveName: 'Body Slam', damage: 70, target: 'Vaporeon' }),
    speedEvent({ id: 's2', turn: 1 }),
  ]));
}

process.stdout.write(JSON.stringify(results, null, 1) + '\n');

if (FAILED) {
  process.exitCode = 1;
}
`;

const compile = (config) => new Promise((resolve, reject) => {
  webpack(config, (error, stats) => {
    if (error) {
      reject(error);
      return;
    }

    if (stats?.hasErrors()) {
      reject(new Error(stats.toString({ all: false, errors: true, warnings: true })));
      return;
    }

    resolve();
  });
});

try {
  await writeFile(entryPath, entrySource);
  await writeFile(calcShimPath, [
    "export { calcPokemonSpreadStats } from '" + path.join(repoRoot, 'src/utils/calc/calcPokemonSpreadStats.ts') + "';",
    "export { createSmogonField } from '" + path.join(repoRoot, 'src/utils/calc/createSmogonField.ts') + "';",
    "export { createSmogonMove } from '" + path.join(repoRoot, 'src/utils/calc/createSmogonMove.ts') + "';",
    "export { createSmogonPokemon } from '" + path.join(repoRoot, 'src/utils/calc/createSmogonPokemon.ts') + "';",
  ].join('\n'));
  await writeFile(battleShimPath, [
    "export { clonePlayerSide } from '" + path.join(repoRoot, 'src/utils/battle/cloneBattleState.ts') + "';",
    "export { countRuinAbilities } from '" + path.join(repoRoot, 'src/utils/battle/countRuinAbilities.ts') + "';",
    "export { ruinAbilitiesActive } from '" + path.join(repoRoot, 'src/utils/battle/ruinAbilitiesActive.ts') + "';",
  ].join('\n'));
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
        use: {
          loader: 'swc-loader',
          options: {
            jsc: { parser: { syntax: 'typescript', tsx: true } },
            module: { type: 'es6' },
          },
        },
      }],
    },
    plugins: [new webpack.DefinePlugin({ __DEV__: 'false', 'process.env.NODE_ENV': JSON.stringify('production') })],
    optimization: { minimize: false },
  });

  // a clause-failing MODE must still print its verdict table before the non-zero exit, so the child's
  // stdout is captured on BOTH paths and its exit code propagated rather than thrown away
  let stdout = '';
  let stderr = '';
  let childExitCode = 0;

  try {
    ({ stdout, stderr } = await execFileAsync(process.execPath, [outputPath], { maxBuffer: 64 * 1024 * 1024 }));
  } catch (error) {
    stdout = error?.stdout || '';
    stderr = error?.stderr || '';
    childExitCode = typeof error?.code === 'number' ? error.code : 1;

    if (!stdout) {
      throw error;
    }
  }

  if (stderr) {
    throw new Error(stderr);
  }

  process.stdout.write(stdout);

  if (childExitCode) {
    process.exitCode = childExitCode;
  }
} finally {
  await rm(tempDirectory, { recursive: true, force: true });
}
