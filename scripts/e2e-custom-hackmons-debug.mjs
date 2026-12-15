import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { chromium } from 'playwright';

const showdownUrl = 'http://localhost.psim.us';
const showdownOrigins = [
  'http://localhost.psim.us',
  'https://localhost.psim.us',
];
const scenarioName = process.env.SCENARIO || 'mixed';
// all scenarios run in Pure Hackmons: Balanced Hackmons' banlist silently rejects otherwise-legal
// moves (Storm Throw, Rage Fist, ...) and the harness only sees this as a "battle room never
// appeared" timeout with no clear error, which is easy to mistake for a connection flake
const formatId = 'gen9purehackmons';
const formatLabel = 'Pure Hackmons';
const runId = `${process.pid}-${Date.now()}`;
const nameSuffix = Date.now().toString(36).slice(-6);
const playerNames = [`sdxa${nameSuffix}`, `sdxb${nameSuffix}`];
const profileDirs = {
  a: path.resolve(`.tmp/playwright-chrome-profile-hackmons-${runId}-a`),
  b: path.resolve(`.tmp/playwright-chrome-profile-hackmons-${runId}-b`),
};

// a run that was killed never reached its cleanup below; sweep what a dead process left behind
// (each dir names its owner's pid) so profiles cannot pile up across runs
(fs.existsSync(path.resolve('.tmp')) ? fs.readdirSync(path.resolve('.tmp')) : []).forEach((name) => {
  const owner = /^playwright-chrome-profile-hackmons-(\d+)-\d+-[ab]$/.exec(name)?.[1];

  if (!owner || Number(owner) === process.pid) return;

  try {
    process.kill(Number(owner), 0);
  } catch (error) {
    // ESRCH: no such process. (EPERM means it exists, so it is left alone.)
    if (error.code === 'ESRCH') fs.rmSync(path.resolve('.tmp', name), { recursive: true, force: true });
  }
});

// base stats for every species used across the scenarios below (needed to convert the inferred
// IV/EV/nature back into stats for spreadVerification). All scenarios reuse Mew (opponent, inferred)
// vs. Vaporeon (viewer, known), so the harness only needs these two.
const speciesBaseStats = {
  Mew: { hp: 100, atk: 100, def: 100, spa: 100, spd: 100, spe: 100 },
  Vaporeon: { hp: 130, atk: 65, def: 60, spa: 110, spd: 95, spe: 65 },
  // slice 8 (`hackmonsdefaults`): species picked for their FIRST dex ability, not their stats --
  // Tyranitar's is Sand Stream and Tapu Koko's is Electric Surge, the two field-setter shapes
  Tyranitar: { hp: 100, atk: 134, def: 110, spa: 95, spd: 100, spe: 61 },
  'Tapu Koko': { hp: 70, atk: 115, def: 85, spa: 95, spd: 75, spe: 130 },
  Zoroark: { hp: 60, atk: 105, def: 60, spa: 120, spd: 60, spe: 105 },
};

const teamA = (evs, nature, moves, { item = 'Leftovers', ability = 'Pressure', ivs } = {}) => `=== [${formatId}] Showdex Custom A ===

Vaporeon @ ${item}
Ability: ${ability}
Level: 100
EVs: ${evs}
${nature} Nature
${ivs ? `IVs: ${ivs}\n` : ''}${moves.map((move) => `- ${move}`).join('\n')}
`;

const teamB = (evs, nature, moves, { item = 'Leftovers', ability = 'Pressure', ivs } = {}) => `=== [${formatId}] Showdex Custom B ===

Mew @ ${item}
Ability: ${ability}
Level: 100
EVs: ${evs}
${nature} Nature
${ivs ? `IVs: ${ivs}\n` : ''}${moves.map((move) => `- ${move}`).join('\n')}
`;

// like teamA/teamB but lets the species be overridden -- needed for scenarios where the CANDIDATE
// (opponent, team B slot) must be the lower-base-Spe Vaporeon (so a hidden Scarf can be genuinely
// infeasible to explain away) while the VIEWER (team A slot, known) is the higher-base-Spe Mew --
// the reverse of every other scenario. The "Custom A"/"Custom B" label must still match its slot
// (seedCustomTeam/useTeamForNextBattle select teams by that exact string), so this keeps the label
// tied to the slot argument while decoupling it from the species
const customSpeciesTeam = (label, species, evs, nature, moves, { item = 'Leftovers', ability = 'Pressure', ivs } = {}) => `=== [${formatId}] Showdex Custom ${label} ===

${species} @ ${item}
Ability: ${ability}
Level: 100
EVs: ${evs}
${nature} Nature
${ivs ? `IVs: ${ivs}\n` : ''}${moves.map((move) => `- ${move}`).join('\n')}
`;

// team A with a second Pokemon (a "backup") behind Vaporeon -- needed for scenarios where the
// viewer's own mon has to faint or switch out (e.g. testing reload behavior against a mon that's no
// longer active). `vaporeon`/`backup` each take { evs, nature, moves, item, ability }
const teamAWithBackup = (vaporeon, backup) => `=== [${formatId}] Showdex Custom A ===

Vaporeon @ ${vaporeon.item || 'Leftovers'}
Ability: ${vaporeon.ability || 'Pressure'}
Level: 100
EVs: ${vaporeon.evs}
${vaporeon.nature} Nature
${vaporeon.moves.map((move) => `- ${move}`).join('\n')}

${backup.species} @ ${backup.item || 'Leftovers'}
Ability: ${backup.ability || 'Pressure'}
Level: 100
EVs: ${backup.evs}
${backup.nature} Nature
${backup.moves.map((move) => `- ${move}`).join('\n')}
`;

// opponent (inferred) side with a backup behind Mew -- needed for scenarios where Mew has to faint
// but the battle must keep going (so the room isn't torn down before we can snapshot). `mew`/`backup`
// each take { evs, nature, moves, item, ability }; `backup` also takes { species }
const teamBWithBackup = (mew, backup) => `=== [${formatId}] Showdex Custom B ===

Mew @ ${mew.item || 'Leftovers'}
Ability: ${mew.ability || 'Pressure'}
Level: 100
EVs: ${mew.evs}
${mew.nature} Nature
${mew.moves.map((move) => `- ${move}`).join('\n')}

${backup.species} @ ${backup.item || 'Leftovers'}
Ability: ${backup.ability || 'Pressure'}
Level: 100
EVs: ${backup.evs}
${backup.nature} Nature
${backup.moves.map((move) => `- ${move}`).join('\n')}
`;

// opponent (team B) Zoroark that disguises as its Mew teammate via Illusion -- Mew is LAST in the
// party so Illusion copies it. The real Mew also deals damage between Zoroark's two appearances.
const teamBWithZoroarkIllusion = () => `=== [${formatId}] Showdex Custom B ===

Zoroark @ Leftovers
Ability: Illusion
Level: 100
EVs: 252 HP / 252 Atk / 4 Def
Jolly Nature
- Night Slash
- Recover

Mew @ Leftovers
Ability: Pressure
Level: 100
EVs: 252 HP / 252 Def / 4 SpD
Bold Nature
- Recover
- Water Gun
`;

// two-mon team with a fully custom species/ability/item/spread per slot. `item: null` omits the
// item line entirely -- a mon holding nothing can never reveal an item, which is what the
// `hackmonsdefaults` scenario needs to keep the item slot genuinely unknown for the whole battle.
const customPairTeam = (label, mons) => [
  `=== [${formatId}] Showdex Custom ${label} ===`,
  '',
  ...mons.map((mon) => [
    `${mon.species}${mon.item ? ` @ ${mon.item}` : ''}`,
    `Ability: ${mon.ability}`,
    'Level: 100',
    `EVs: ${mon.evs}`,
    `${mon.nature} Nature`,
    ...(mon.ivs ? [`IVs: ${mon.ivs}`] : []),
    ...mon.moves.map((move) => `- ${move}`),
    '',
  ].join('\n')),
].join('\n');

// each scenario exercises a different inference path; pick one with SCENARIO=<name> (default: mixed)
const scenarios = {
  // special attacker (Mew) -> SpA/SpD inference + speed bound from Electro Ball / turn order
  mixed: {
    teams: {
      // Vaporeon's own SpA barely moves (base 110 dwarfs the EV/nature swing), so trading its SpA EVs
      // for Def/SpD keeps the Psyshock/Water Spout signal on Mew intact while surviving Electro Ball
      // (physical, Electric x2 vs Water) + super-effective Leaf Storm long enough to reach turn 4's
      // Recover -- the original '4 Def / 252 SpA' split fainted at turn 3, before Body Slam/Water Spout
      // ever fired, truncating the evidence needed to disambiguate Mew's nature (Slice B G5 gate).
      a: teamA('252 HP / 128 Def / 128 SpD', 'Modest', ['Body Slam', 'Water Spout', 'Psyshock', 'Recover']),
      b: teamB('252 HP / 4 Atk / 252 SpA', 'Quiet', ['Electro Ball', 'Leaf Storm', 'Body Slam', 'Recover']),
    },
    plannedTurns: [
      { a: 'Psyshock', b: 'Electro Ball' },
      { a: 'Psyshock', b: 'Electro Ball' },
      { a: 'Water Spout', b: 'Leaf Storm' },
      { a: 'Recover', b: 'Recover' },
      { a: 'Psyshock', b: 'Body Slam' },
      { a: 'Water Spout', b: 'Electro Ball' },
      { a: 'Psyshock', b: 'Leaf Storm' },
      { a: 'Recover', b: 'Recover' },
      { a: 'Water Spout', b: 'Electro Ball' },
    ],
  },

  // physical attacker on both sides -> Atk (Mew hitting Vaporeon) + Def (Mew taking hits) inference.
  // note: A and B use *disjoint* damaging move names so the harness's (turn, moveName) pairing in
  // damageMismatches stays unambiguous (the same move on both sides would pair the wrong events)
  physical: {
    teams: {
      a: teamA('252 HP / 252 Atk', 'Adamant', ['Waterfall', 'Crunch', 'Aqua Tail', 'Recover']),
      b: teamB('252 HP / 252 Atk / 4 Def', 'Adamant', ['Body Slam', 'Earthquake', 'Zen Headbutt', 'Recover']),
    },
    plannedTurns: [
      { a: 'Waterfall', b: 'Body Slam' },
      { a: 'Crunch', b: 'Earthquake' },
      { a: 'Recover', b: 'Recover' },
      { a: 'Waterfall', b: 'Zen Headbutt' },
      { a: 'Crunch', b: 'Body Slam' },
      { a: 'Recover', b: 'Recover' },
      { a: 'Waterfall', b: 'Earthquake' },
      { a: 'Crunch', b: 'Body Slam' },
    ],
  },

  // Baseline-only latency scenario. Both teams deliberately use neutral, revealed-by-absence
  // Pressure/Leftovers and disjoint damaging moves; the trace mode suppresses estimate application.
  latency: {
    suppressEstimateApply: true,
    teams: {
      a: teamA('252 HP / 252 Atk', 'Adamant', ['Waterfall', 'Recover']),
      b: teamB('252 HP / 252 Atk', 'Adamant', ['Earthquake', 'Recover']),
    },
    plannedTurns: Array.from({ length: 14 }, (_, index) => (
      index % 2 ? { a: 'Recover', b: 'Earthquake' } : { a: 'Waterfall', b: 'Recover' }
    )),
  },

  // At equal levels without preview, the two teammates switch directly into each other. The reveal
  // pins the last appearance so the earlier Night Slash and Water Gun can also be attributed.
  illusion: {
    // run WITHOUT Team Preview so the disguised Zoroark leads as a lone "Mew" (roster length 1 < max 2)
    // instead of being pre-seeded [Zoroark, Mew] at preview -- this makes syncBattle's reveal-time ghost
    // dedup (which only fires once length >= maxPokemon) get skipped, exposing the pre-existing ghost bug.
    // The @@@ custom-rule goes on the /challenge only; the teambuilder import keeps the plain formatId.
    // NOTE: Showdown custom-rule syntax uses `!<Rule>` to REMOVE a rule; `-<X>` bans a Pokemon/move/etc
    // (this server rejects `-Team Preview` with "Nothing matches Team Preview"). So the effective token
    // is `!Team Preview` even though the frozen gate GCR1 wrote it as `-Team Preview`.
    formatSuffix: '@@@ !Team Preview',
    skipTeamPreview: true,
    teams: {
      a: teamA('252 HP / 252 Def / 4 SpA', 'Bold', ['Scald', 'Recover']),
      b: teamBWithZoroarkIllusion(),
    },
    plannedTurns: [
      { a: 'Recover', b: 'Night Slash' }, // disguised Zoroark ("Mew") deals damage; A doesn't hit it -> no reveal yet
      { a: 'Recover', b: 'Switch' }, // disguised Zoroark switches OUT -> real Mew switches IN (genuine Mew |switch|, still disguised, no reveal)
      { a: 'Recover', b: 'Water Gun' },
      { a: 'Recover', b: 'Switch' }, // real Mew switches OUT -> Zoroark back IN, re-disguised as "Mew"
      { a: 'Scald', b: 'Recover' }, // A's Scald hits the disguised Zoroark -> |replace| reveal (after the real Mew already appeared)
      { a: 'Recover', b: 'Recover' }, // settle turn: let the Calcdex re-sync after the reveal so the panel label resolves
    ],
  },

  // an opponent mon that Transforms into OUR Vaporeon has everything we know of it: all four of its moves,
  // its ability and its five non-HP stats (the request's stats are the ones Transform copies). The final
  // check compares the opponent's Calcdex entry with our own mon's.
  transformcopy: {
    teams: {
      a: teamA('252 HP / 252 Def / 4 SpA', 'Bold', ['Scald', 'Recover', 'Toxic', 'Ice Beam'], { ability: 'Water Absorb' }),
      b: teamB('252 HP / 252 Atk / 4 Def', 'Adamant', ['Transform', 'Recover']),
    },
    plannedTurns: [
      { a: 'Recover', b: 'Transform' },
      { a: 'Recover', b: 'Recover' },
    ],
  },

  // OUR mon Transforms into their Mew: its moves & ability are now Mew's, so the opponent's Calcdex entry for
  // Mew must list all four of those moves and that ability even though Mew has only shown some of them
  transformtheirs: {
    teams: {
      a: teamA('252 HP / 252 Def / 4 SpA', 'Bold', ['Transform', 'Recover'], { ability: 'Water Absorb' }),
      b: teamB('252 HP / 252 Atk / 4 Def', 'Adamant', ['Scald', 'Recover', 'Toxic', 'Ice Beam'], { ability: 'Magic Bounce' }),
    },
    plannedTurns: [
      { a: 'Transform', b: 'Recover' },
      { a: 'Recover', b: 'Recover' },
    ],
  },

  // multi-hit move -> tests per-hit damage aggregation + hit-count handling (Atk inference).
  // A only chips with Waterfall; B's multi-hit moves are disjoint from A's moves
  multihit: {
    teams: {
      a: teamA('252 HP / 252 Def', 'Bold', ['Recover', 'Waterfall', 'Scald', 'Ice Beam']),
      b: teamB('252 HP / 252 Atk', 'Adamant', ['Bullet Seed', 'Rock Blast', 'Body Slam', 'Recover']),
    },
    plannedTurns: [
      { a: 'Recover', b: 'Bullet Seed' },
      { a: 'Recover', b: 'Rock Blast' },
      { a: 'Waterfall', b: 'Bullet Seed' },
      { a: 'Recover', b: 'Rock Blast' },
      { a: 'Recover', b: 'Bullet Seed' },
      { a: 'Waterfall', b: 'Body Slam' },
      { a: 'Recover', b: 'Rock Blast' },
    ],
  },

  // crit handling -> BH bans all guaranteed-crit moves (Storm Throw, Frost Breath, Wicked Blow, ...),
  // so we force crits the legal way: Merciless (on Mew) always crits a poisoned target. Vaporeon
  // self-poisons via Toxic Orb + Magic Guard (Magic Guard zeroes the poison chip but the 'tox' status
  // still applies). The Toxic Orb lands at the END of turn 1, so turn 1 must use a move with NO status
  // chance (Earthquake) -- otherwise Body Slam's paralysis can statuse Vaporeon first and block the
  // poison (and thus Merciless). Once 'tox' is locked in, later Body Slam para attempts no-op and every
  // hit crits: a non-crit turn 1 then guaranteed crits, exercising crit detection + down-weighting.
  // A only chips with Waterfall (disjoint from B's damaging moves).
  crit: {
    teams: {
      a: teamA('252 HP / 252 Def', 'Bold', ['Recover', 'Waterfall', 'Scald', 'Ice Beam'], { item: 'Toxic Orb', ability: 'Magic Guard' }),
      b: teamB('252 HP / 252 Atk', 'Adamant', ['Body Slam', 'Earthquake', 'Crunch', 'Recover'], { ability: 'Merciless' }),
    },
    plannedTurns: [
      { a: 'Recover', b: 'Earthquake' },
      { a: 'Recover', b: 'Body Slam' },
      { a: 'Recover', b: 'Earthquake' },
      { a: 'Waterfall', b: 'Body Slam' },
      { a: 'Recover', b: 'Earthquake' },
      { a: 'Recover', b: 'Body Slam' },
      { a: 'Recover', b: 'Earthquake' },
    ],
  },

  // event-time state snapshots -> weather affects Weather Ball, terrain affects Terrain Pulse, and
  // Protean changes Mew's type before damage. This catches regressions where old damage events are
  // replayed against the final live field/type state instead of the state at that log line.
  temporary: {
    teams: {
      a: teamA('252 HP / 252 SpA', 'Modest', ['Rain Dance', 'Weather Ball', 'Electric Terrain', 'Terrain Pulse']),
      b: teamB('252 HP / 252 SpA', 'Quiet', ['Recover', 'Magical Leaf', 'Shadow Ball', 'Body Slam'], { ability: 'Protean' }),
    },
    plannedTurns: [
      { a: 'Rain Dance', b: 'Magical Leaf' },
      { a: 'Rain Dance', b: 'Magical Leaf' },
      { a: 'Weather Ball', b: 'Recover' },
      { a: 'Terrain Pulse', b: 'Recover' },
      { a: 'Electric Terrain', b: 'Recover' },
      { a: 'Terrain Pulse', b: 'Shadow Ball' },
      { a: 'Weather Ball', b: 'Recover' },
      { a: 'Rain Dance', b: 'Recover' },
    ],
  },

  // exact speed tie -> Vaporeon (72 Spe EV, neutral-Spe nature) and Mew (0 Spe IV/EV, Quiet) are
  // engineered to both land on Spe 184, so every equal-priority turn is a genuine 50/50 coin flip on
  // who moves first. This exercises two bugs: (1) evaluateCandidateSpeedEvent/describeSpeedBound used
  // to treat equality as a bound violation (excluding the legal tie), which -- once both directions are
  // observed across enough turns -- forced a contradiction that pushed the search away from the correct
  // Spe; (2) describeSpeedBound used to emit one note per event instead of collapsing repeated
  // observations down to the single tightest bound. Every turn (including Recover/Recover) produces a
  // same-priority speed-order event, so 12 turns give ~12 independent coin flips -- overwhelmingly
  // likely (>99.9%) to land on both directions and so exercise the tie contradiction.
  speedtie: {
    teams: {
      a: teamA('252 HP / 72 Spe / 186 SpA', 'Modest', ['Psychic', 'Recover']),
      b: teamB('252 HP / 252 SpA / 4 Def', 'Quiet', ['Shadow Ball', 'Recover'], { ivs: '0 Spe' }),
    },
    plannedTurns: [
      { a: 'Psychic', b: 'Shadow Ball' },
      { a: 'Psychic', b: 'Shadow Ball' },
      { a: 'Recover', b: 'Recover' },
      { a: 'Psychic', b: 'Shadow Ball' },
      { a: 'Psychic', b: 'Shadow Ball' },
      { a: 'Recover', b: 'Recover' },
      { a: 'Psychic', b: 'Shadow Ball' },
      { a: 'Psychic', b: 'Shadow Ball' },
      { a: 'Recover', b: 'Recover' },
      { a: 'Psychic', b: 'Shadow Ball' },
      { a: 'Psychic', b: 'Shadow Ball' },
      { a: 'Recover', b: 'Recover' },
    ],
  },

  sandstormspeed: {
    teams: {
      a: teamA('252 HP / 252 Def / 4 SpA', 'Modest', ['Sandstorm', 'Recover'], { item: 'Lagging Tail' }),
      b: teamB('252 HP / 252 SpA / 4 Def', 'Modest', ['Protect', 'Recover']),
    },
    plannedTurns: [
      { a: 'Sandstorm', b: 'Protect' },
      { a: 'Recover', b: 'Recover' },
    ],
  },

  // Rage Fist -> its base power scales with how many times the USER has been hit by a damaging move
  // this battle (50 * (1 + hitCounter)). Vaporeon chips Mew with Waterfall across several turns while
  // Mew Recovers, so Mew's hit counter climbs to 3, 4, then 5 by the time it fires three separate Rage
  // Fists -- giving three distinct, escalating BP values (200/250/300) to verify the scaling landed on
  // the right historical count, not the live/zero value.
  ragefist: {
    teams: {
      a: teamA('252 HP / 252 Atk', 'Adamant', ['Waterfall', 'Recover']),
      b: teamB('252 HP / 252 Atk / 4 Def', 'Adamant', ['Rage Fist', 'Recover']),
    },
    plannedTurns: [
      { a: 'Waterfall', b: 'Recover' },
      { a: 'Waterfall', b: 'Recover' },
      { a: 'Waterfall', b: 'Recover' },
      { a: 'Recover', b: 'Rage Fist' },
      { a: 'Waterfall', b: 'Recover' },
      { a: 'Recover', b: 'Rage Fist' },
      { a: 'Waterfall', b: 'Recover' },
      { a: 'Recover', b: 'Rage Fist' },
    ],
  },

  // Rollout -> calcMoveBasePower() now models both the per-turn consecutive-use doubling (30/60/120/
  // 240/480) AND the separate Defense Curl doubling on top of it (moveRepeatCount/defenseCurled threaded
  // in from parseStepQueue.ts's moveRepeatState/defenseCurlState). Vaporeon only Recovers (deals no
  // damage back), so Mew's ENTIRE damage evidence is Rollout hits -- every one of them should land
  // in-range (no `too-high` outliers) and confidence should climb to HIGH by the 3rd hit.
  rollout: {
    teams: {
      a: teamA('252 HP / 252 Def', 'Bold', ['Recover']),
      b: teamB('252 HP / 252 Atk / 4 Def', 'Adamant', ['Defense Curl', 'Rollout']),
    },
    plannedTurns: [
      { a: 'Recover', b: 'Defense Curl' },
      { a: 'Recover', b: 'Rollout' },
      { a: 'Recover', b: 'Rollout' },
      { a: 'Recover', b: 'Rollout' },
      { a: 'Recover', b: 'Rollout' },
    ],
  },

  // Fury Cutter -> same consecutive-use doubling as Rollout (40/80/160, capped at 160 in gen 6+), but
  // with no Defense Curl-equivalent combo to model. Vaporeon only Recovers, so every Fury Cutter hit
  // should land in-range once moveRepeatCount is threaded through correctly, with the 3rd+ hit capped
  // at the same modeled max (160 BP) as the 2nd.
  furycutter: {
    teams: {
      a: teamA('252 HP / 252 Def', 'Bold', ['Recover']),
      b: teamB('252 HP / 252 Atk / 4 Def', 'Adamant', ['Fury Cutter', 'Recover']),
    },
    plannedTurns: [
      { a: 'Recover', b: 'Fury Cutter' },
      { a: 'Recover', b: 'Fury Cutter' },
      { a: 'Recover', b: 'Fury Cutter' },
      { a: 'Recover', b: 'Fury Cutter' },
    ],
  },

  // Upper Hand -> only deals damage if the target is ALSO using a priority move this turn (otherwise
  // it fails outright); Vaporeon's Quick Attack supplies that condition every attacking turn. This is
  // a plain fixed-BP Dark move with no known @smogon/calc modeling gap, so this scenario exists to
  // confirm-or-refute the "Upper Hand" half of the bug report (hypothesized to be a red herring
  // riding along with the real Rollout bug, not a separate modeling issue).
  upperhand: {
    teams: {
      a: teamA('252 HP / 252 Atk', 'Adamant', ['Quick Attack', 'Recover']),
      b: teamB('252 HP / 252 Atk / 4 Def', 'Adamant', ['Upper Hand', 'Recover']),
    },
    plannedTurns: [
      { a: 'Quick Attack', b: 'Upper Hand' },
      { a: 'Recover', b: 'Recover' },
      { a: 'Quick Attack', b: 'Upper Hand' },
      { a: 'Recover', b: 'Recover' },
      { a: 'Quick Attack', b: 'Upper Hand' },
    ],
  },

  // Huge Power -> a passive onModifyAtk-only ability with no `|-ability|` reveal line anywhere in its
  // real implementation (unlike message-generating abilities like Intimidate/Drizzle), so it never
  // gets confirmed for the rest of the battle. Vaporeon only Recovers (deals no damage back), so
  // Mew's entire evidence is Body Slam hits at ~2x its true (neutral-ability) modeled max -- every
  // hit should land as a "too-high" outlier rather than dragging the inferred Atk EV/IV down to
  // (incorrectly) explain away a boost the search doesn't know about.
  // G6 (Slice D.5): real Life Orb -> Showdown's client already auto-populates `pokemon.item` on the
  // `[from] item: Life Orb` recoil reveal, and the EXISTING `candidateItemPinned()` check (Group 6)
  // already stops the hypothesis search from proposing item classes once `.item` is known -- verified
  // this requires NO new ground-truthing code (only the recoil-ABSENCE exclusion below is new).
  // Expect: 0 outlier tags (the real item is used from turn 1), no `item-both-1.3` entry ever
  // proposed (nothing to search once pinned).
  lifeorb: {
    teams: {
      a: teamA('252 HP / 252 Def', 'Bold', ['Recover']),
      b: teamB('252 HP / 252 Atk / 4 Def', 'Adamant', ['Body Slam', 'Recover'], { item: 'Life Orb' }),
    },
    plannedTurns: [
      { a: 'Recover', b: 'Body Slam' },
      { a: 'Recover', b: 'Body Slam' },
      { a: 'Recover', b: 'Body Slam' },
    ],
  },

  // Life Orb recoil-ABSENCE exclusion (Slice D.5, new mechanism): opponent Mew has a HIDDEN Choice
  // Band (not Life Orb) and only ever uses Body Slam (staying choice-lock-consistent so that
  // exclusion doesn't also fire) -- the real x1.5 Atk boost creates a "too-high" outlier that T1
  // proposes BOTH `item-atk-1.5` (Choice Band, correct) and `item-both-1.3` (Life Orb) for, since
  // nothing else distinguishes them here (spec risk: "spread<->modifier degeneracy", 1.3x at a lower
  // implied Atk can independently fit the same data). Without the new recoil-absence check, Life Orb
  // could tie or win; with it, Life Orb is rejected outright since no `[from] item: Life Orb` line
  // ever appears, leaving Choice Band as the sole/correct adopted class.
  lifeorbexcluded: {
    probeModifierChips: true,
    teams: {
      a: teamA('252 HP / 252 Def', 'Bold', ['Recover']),
      b: teamB('252 HP / 252 Atk / 4 Def', 'Adamant', ['Body Slam', 'Recover'], { item: 'Choice Band' }),
    },
    plannedTurns: [
      { a: 'Recover', b: 'Body Slam' },
      { a: 'Recover', b: 'Body Slam' },
      { a: 'Recover', b: 'Body Slam' },
    ],
  },

  // G9 (Slice D.5): Choice-lock move-switch exclusion regression -- opponent Mew has a HIDDEN Huge
  // Power (Atk x2 ability, not an item) and alternates TWO DIFFERENT attacking moves without ever
  // switching out, which unambiguously proves no Choice item is held. The x2 outlier is big enough
  // that `item-atk-1.5` (Choice Band, x1.5) would otherwise also get proposed by T1 as a
  // lower-magnitude alternative explanation for individual hits -- the choice-lock exclusion must
  // reject it outright regardless, leaving only the correct `ability-atk-2` (Huge Power) adopted.
  choicelock: {
    teams: {
      a: teamA('252 HP / 252 Def', 'Bold', ['Recover']),
      b: teamB('252 HP / 252 Atk / 4 Def', 'Adamant', ['Body Slam', 'Crunch', 'Recover'], { ability: 'Huge Power' }),
    },
    plannedTurns: [
      { a: 'Recover', b: 'Body Slam' },
      { a: 'Recover', b: 'Crunch' },
      { a: 'Recover', b: 'Body Slam' },
      { a: 'Recover', b: 'Crunch' },
    ],
  },

  // Catalog audit (2026-07-06, §12 A1 fix): opponent Mew has a HIDDEN Hustle (Atk x1.5 ABILITY, not
  // an item -- unlike Choice Band, Hustle does NOT lock the holder into one move) and alternates TWO
  // DIFFERENT attacking moves without ever switching out, same choice-lock-violation shape as
  // `choicelock`. Before the A1 fix, Hustle/Gorilla Tactics were wrongly bucketed under the item-slot
  // `item-atk-1.5` class, so this exact evidence pattern would reject the only x1.5-Atk hypothesis
  // outright and leave the outlier unexplained. Atk investment (100 EV / 0 IV / neutral nature, true
  // Atk ~230) is deliberately tuned into the narrow band where x1.5's output clears the neutral-max
  // ceiling (~329) but stays under x2's OWN floor-Atk minimum (~368 at 0 EV/IV) -- so Huge Power (x2)
  // can never ALSO explain the same evidence, isolating the choice-lock-vs-slot fix this scenario is
  // meant to prove.
  hustle: {
    teams: {
      a: teamA('252 HP / 252 Def', 'Bold', ['Recover']),
      b: teamB('252 HP / 100 Atk / 4 Def', 'Serious', ['Body Slam', 'Crunch', 'Recover'], { ability: 'Hustle', ivs: '0 Atk' }),
    },
    plannedTurns: [
      { a: 'Recover', b: 'Body Slam' },
      { a: 'Recover', b: 'Crunch' },
      { a: 'Recover', b: 'Body Slam' },
      { a: 'Recover', b: 'Crunch' },
    ],
  },

  // G7 (Slice D.5): Thick Fat -- opponent Mew has (hidden) Thick Fat and takes a Fire move + a
  // neutral-type move from Vaporeon, both special (same defensiveStat bucket so both get scored).
  // Mew's SpD is maxed to searchBestCandidates()'s own ceiling (same "zero headroom" trick as
  // zapplate) so Flamethrower's halved damage is structurally forced to read as an outlier at the
  // true (unmodified) SpD, rather than the search inflating its SpD guess to explain it away.
  thickfat: {
    teams: {
      a: teamA('252 HP / 252 SpA / 4 Def', 'Modest', ['Flamethrower', 'Psychic', 'Recover']),
      b: teamB('252 HP / 4 Atk / 252 SpD', 'Calm', ['Recover'], { ability: 'Thick Fat' }),
    },
    plannedTurns: [
      { a: 'Flamethrower', b: 'Recover' },
      { a: 'Psychic', b: 'Recover' },
      { a: 'Flamethrower', b: 'Recover' },
      { a: 'Psychic', b: 'Recover' },
    ],
  },

  // G8 (Slice D.5): Parental Bond -- opponent Mew has (hidden) Parental Bond and uses Body Slam (no
  // dex `-hitcount` line) vs. Recover-only Vaporeon. Each use should land as TWO separate `-damage`
  // lines (~100% + ~25%), which `parseStepQueue.ts` now preserves as `hitDamages` instead of silently
  // summing into one total.
  parentalbond: {
    teams: {
      a: teamA('252 HP / 252 Def', 'Bold', ['Recover']),
      b: teamB('252 HP / 252 Atk / 4 Def', 'Adamant', ['Body Slam', 'Recover'], { ability: 'Parental Bond' }),
    },
    plannedTurns: [
      { a: 'Recover', b: 'Body Slam' },
      { a: 'Recover', b: 'Body Slam' },
      { a: 'Recover', b: 'Body Slam' },
    ],
  },

  // Slice 8 -- Hackmons item/ability defaults + weather/terrain leakage. Team B's two mons are
  // chosen for their FIRST dex ability, which is what sanitizePokemon() currently writes into
  // `dirtyAbility` when nothing has been revealed: Tyranitar -> Sand Stream (weather) and Tapu Koko
  // -> Electric Surge (terrain). Their REAL ability is Illuminate, which the simulator never
  // announces (unlike the Pressure every other scenario uses, whose onStart emits `|-ability|` and
  // reveals itself on switch-in), and neither holds an item, so both stay ability-unknown AND
  // item-unknown for the whole battle. Body Slam (A) vs. Crunch (B) keeps the damaging move names
  // disjoint for the harness's (turn, moveName) pairing, and Normal-vs-Rock is resisted, so nothing
  // KOs before the scripted switch on turn 3 puts Tapu Koko in.
  hackmonsdefaults: {
    suppressEstimateAutoApply: true,
    teams: {
      a: teamA('252 HP / 252 Atk', 'Adamant', ['Body Slam', 'Recover']),
      b: customPairTeam('B', [
        { species: 'Tyranitar', ability: 'Illuminate', item: null, evs: '252 HP / 252 Atk / 4 Def', nature: 'Adamant', moves: ['Crunch', 'Recover'] },
        { species: 'Tapu Koko', ability: 'Illuminate', item: null, evs: '252 HP / 252 Atk / 4 Def', nature: 'Adamant', moves: ['Crunch', 'Recover'] },
      ]),
    },
    plannedTurns: [
      { a: 'Body Slam', b: 'Crunch' },
      { a: 'Body Slam', b: 'Crunch' },
      { a: 'Recover', b: 'Switch' },
      { a: 'Body Slam', b: 'Crunch' },
      { a: 'Body Slam', b: 'Crunch' },
    ],
  },

  // Slice 8 -- the multi-chip case. Hidden Huge Power (Atk x2, never announced) and exactly ONE
  // damaging turn: adoption needs >= 2 supporting events, so every class that can explain the single
  // x2-shaped outlier lands in the "Possible" list instead. Mew holds NO item, because a known item
  // pins the item slot (candidateItemPinned()) and would leave only ability-slot chips. This is the
  // Ice-Scales-vs-Assault-Vest situation from the request: several chips, different multipliers,
  // therefore different fitted spreads and different modelled ranges.
  possiblechips: {
    probeModifierChips: true,
    suppressEstimateAutoApply: true,
    teams: {
      a: teamA('252 HP / 252 Def', 'Bold', ['Recover']),
      b: customPairTeam('B', [
        // Atk investment tuned the way `hustle` tunes its own: 0 EV / 0 IV / neutral gives a raw Atk
        // of 205, which Huge Power doubles to 410 -- above the 328 ceiling of ANY spread at x1 (so
        // the hit is a genuine too-high outlier) but comfortably inside what x1.5 (raw 254-300) and
        // x2 (raw 190-225) can BOTH reach, which is what makes several classes survive at once.
        // Derived from this repo's MODE=forward oracle: Body Slam into a 252/252+ Bold Vaporeon
        // scales at roughly 0.26-0.30 damage per point of Atk.
        { species: 'Mew', ability: 'Huge Power', item: null, evs: '252 HP / 4 Def', nature: 'Serious', ivs: '0 Atk', moves: ['Body Slam', 'Recover'] },
      ]),
    },
    // ONE damaging turn, then quiet turns: the inference lags a turn behind the log (measured --
    // `hugepower` still reports 0 modeled events through its first three snapshots), so a
    // single-turn battle ends before the estimate ever sees the hit.
    plannedTurns: [
      { a: 'Recover', b: 'Body Slam' },
      { a: 'Recover', b: 'Recover' },
      { a: 'Recover', b: 'Recover' },
      { a: 'Recover', b: 'Recover' },
    ],
  },

  hugepower: {
    probeModifierChips: true,
    teams: {
      a: teamA('252 HP / 252 Def', 'Bold', ['Recover']),
      b: teamB('252 HP / 252 Atk / 4 Def', 'Adamant', ['Body Slam', 'Recover'], { ability: 'Huge Power' }),
    },
    plannedTurns: [
      { a: 'Recover', b: 'Body Slam' },
      { a: 'Recover', b: 'Body Slam' },
      { a: 'Recover', b: 'Body Slam' },
      { a: 'Recover', b: 'Body Slam' },
    ],
  },

  // T3 (speed-bound contradiction) -> Mew @ Iron Ball with 0 Spe IV/EV has a raw Spe of exactly 184
  // (the spec's "0/0/-" floor at L100), which is comfortably ABOVE Vaporeon's known ~166 raw Spe --
  // yet Iron Ball halves Mew's EFFECTIVE Spe to 92, so Vaporeon (faster in practice) consistently
  // outspeeds it every same-priority turn. A candidate search that doesn't consider a speed modifier
  // can't explain this (even Mew's slowest possible raw Spe, 184, is still faster than Vaporeon), so
  // it should trigger T3 and adopt the item-spe-0.5 class (Iron Ball among its examples).
  // Zen Headbutt (not Body Slam): Mew is always the SLOWER mon here, so its 10% flinch chance can
  // never actually trigger (flinch only cancels a move the target hasn't taken yet this turn, and
  // Vaporeon always acts first) -- Body Slam's 30% paralysis chance was tried first and repeatedly
  // locked Vaporeon out of acting for a turn, cutting the speed-comparison sample size unpredictably.
  ironball: {
    teams: {
      a: teamA('252 HP / 128 Def / 128 SpA', 'Bold', ['Psyshock', 'Recover']),
      b: teamB('252 HP / 252 Atk / 4 Def', 'Brave', ['Zen Headbutt', 'Recover'], { item: 'Iron Ball', ivs: '0 Spe' }),
    },
    plannedTurns: [
      { a: 'Psyshock', b: 'Zen Headbutt' },
      { a: 'Psyshock', b: 'Zen Headbutt' },
      { a: 'Recover', b: 'Recover' },
      { a: 'Psyshock', b: 'Zen Headbutt' },
      { a: 'Recover', b: 'Recover' },
      { a: 'Psyshock', b: 'Zen Headbutt' },
    ],
  },

  // T2 (joint conflict) -> Mew @ Zap Plate is given a MAXED SpA spread (252 EV / 31 IV / Modest, the
  // exact same ceiling searchBestCandidates() itself can reach) so the neutral-assumption search has
  // ZERO headroom to "cheat" by inflating its guess toward Thunderbolt's boosted damage -- it can only
  // ever land exactly on the true (unboosted) SpA, which is what Water Pulse's real damage actually
  // reflects. That structurally forces Water Pulse in-range and Thunderbolt (the only Zap-Plate,
  // Electric-scoped move) into a "too-high" outlier every run, deterministically, rather than relying
  // on the search happening to compromise in the intended direction (an earlier draft of this scenario
  // left headroom below the ceiling and the search inflated SpA to fit Thunderbolt instead, silently
  // leaving Water Pulse "too-low" -- the opposite of Case C's signature). A global SpA hypothesis
  // (Choice Specs) or the wrong-multiplier ability class (Transistor, x1.5 vs. the real x1.2) would
  // each require a LOWER implied SpA to fit Thunderbolt, which then overshoots/undershoots Water Pulse
  // (collateral, A2) -- only the correctly-scoped, correctly-multiplied item class survives. Vaporeon
  // only Recovers (no damage back), so Mew's entire evidence is these two move types.
  zapplate: {
    teams: {
      a: teamA('252 HP / 252 Def / 4 SpD', 'Bold', ['Recover']),
      b: teamB('252 HP / 252 SpA / 4 SpD', 'Modest', ['Thunderbolt', 'Water Pulse', 'Recover'], { item: 'Zap Plate' }),
    },
    plannedTurns: [
      { a: 'Recover', b: 'Thunderbolt' },
      { a: 'Recover', b: 'Water Pulse' },
      { a: 'Recover', b: 'Thunderbolt' },
      { a: 'Recover', b: 'Water Pulse' },
      { a: 'Recover', b: 'Thunderbolt' },
      { a: 'Recover', b: 'Water Pulse' },
    ],
  },

  // G4 (Slice E): T4 (effectiveness contradiction) -> opponent Mew has (hidden) Pixilate and uses
  // Body Slam (naturally Normal-type) against Kyurem, a real Dragon/Ice-type defender. Normal is
  // neutral against Dragon/Ice, but Pixilate retypes Body Slam to Fairy (x1.2 boost, via
  // @smogon/calc's own ability mechanic) -- Fairy is x2 super-effective against pure Dragon, so every
  // hit logs `|-supereffective|`, directly contradicting the move's natural (Normal) type. Kyurem is
  // chosen deliberately over a plain single Dragon-type: Ice (Refrigerate) is ALSO x2 vs pure Dragon,
  // which would leave the changed type genuinely ambiguous (spec: "report the set") -- but Ice resists
  // itself, so against Dragon/Ice specifically only Fairy (Pixilate) stays super-effective, while Ice
  // (Refrigerate), Flying (Aerilate), and Electric (Galvanize) all come out neutral/resisted instead,
  // uniquely disambiguating to Pixilate. Kyurem only Recovers (deals no damage back).
  pixilate: {
    teams: {
      a: customSpeciesTeam('A', 'Kyurem', '252 HP / 252 Def', 'Bold', ['Recover']),
      b: teamB('252 HP / 252 Atk / 4 Def', 'Adamant', ['Body Slam', 'Recover'], { ability: 'Pixilate' }),
    },
    plannedTurns: [
      { a: 'Recover', b: 'Body Slam' },
      { a: 'Recover', b: 'Body Slam' },
      { a: 'Recover', b: 'Body Slam' },
    ],
  },

  // G5-style false-positive guard for the known-mon item-speed fix: Vaporeon (the VIEWER's own,
  // fully-known mon) holds a real Choice Scarf -- Mew's real Spe (31 IV/0 EV/neutral, raw 236) would
  // normally outspeed Vaporeon's un-scarfed raw Spe (31 IV/0 EV/neutral, raw 166), but Vaporeon's real
  // Scarf boosts it to an effective 249, reversing the order (Vaporeon moves first). Since Vaporeon's
  // item is ground truth (not hidden), NO modifier should ever be hypothesized for Mew here -- before
  // the fix, `resolveSpeedEventContext()`/`describeSpeedBound()` ignored Vaporeon's own real item when
  // computing the bound Mew must satisfy, so Mew's theoretical floor (184, the "0/0/-" extremal) looked
  // like it violated the (wrongly un-scarfed, 166) bound, producing a FALSE `item-spe-0.5` hypothesis on
  // Mew despite Mew doing nothing unusual at all.
  viewerscarf: {
    teams: {
      a: teamA('252 HP / 128 Def / 128 SpD', 'Modest', ['Psyshock'], { item: 'Choice Scarf' }),
      b: teamB('252 HP / 252 Atk / 4 Def', 'Adamant', ['Zen Headbutt'], {}),
    },
    plannedTurns: [
      { a: 'Psyshock', b: 'Zen Headbutt' },
      { a: 'Psyshock', b: 'Zen Headbutt' },
      { a: 'Psyshock', b: 'Zen Headbutt' },
    ],
  },

  // mirror of `viewerscarf` -- this time the CANDIDATE (opponent, team B) holds the real, HIDDEN Choice
  // Scarf, and unlike the fixed Mew-as-candidate matchup used everywhere else, the species are SWAPPED:
  // Vaporeon (base Spe 65, lower) is the candidate/opponent, Mew (base Spe 100, higher) is the viewer.
  // This is the only way to construct a genuine T3 "faster" contradiction with these two species --
  // Mew's own base Spe is so high that a Mew-candidate can always explain "moved first" via a real
  // (Scarf-free) max-investment spread (confirmed structurally impossible to trigger earlier this
  // session), but Vaporeon's own theoretical MAXIMUM raw Spe (31 IV/252 EV/+Spe nature, ~251) is still
  // below Mew's real known raw Spe (31 IV/252 EV/+Spe nature, ~328) -- so Vaporeon moving first is
  // genuinely infeasible without its hidden Scarf (251 * 1.5 = ~376, which does clear 328). Verifies
  // the exact concern raised in this session: when the CANDIDATE's own hidden item is the reason it
  // moved unexpectedly first, its damage event (Aqua Tail here) must still show up in
  // estimateDamageEvents/backendEventCount, never silently dropped into backendIgnoredCount, regardless
  // of whether a T3 hypothesis ends up adopted.
  opponentscarf: {
    teams: {
      a: customSpeciesTeam('A', 'Mew', '252 HP / 4 Def / 252 Spe', 'Timid', ['Moonblast']),
      b: customSpeciesTeam('B', 'Vaporeon', '128 HP / 128 Atk / 252 Spe', 'Jolly', ['Aqua Tail'], { item: 'Choice Scarf' }),
    },
    plannedTurns: [
      { a: 'Moonblast', b: 'Aqua Tail' },
      { a: 'Moonblast', b: 'Aqua Tail' },
      { a: 'Moonblast', b: 'Aqua Tail' },
    ],
  },

  // SAME-TURN self-inflicted defense drop on the CANDIDATE defender -> matches the manually observed
  // bug geometry (Snivy used Armor Cannon, then Hyperspace Hole hit it THAT SAME TURN -> falsely
  // flagged `too-high`), with Snivy as the inferred opponent. The other three geometry cells were
  // verified clean (cross-turn x either defender; same-turn x non-candidate defender), so this covers
  // the last one: the CANDIDATE Mew (base 100 Spe, naturally faster than Vaporeon) uses Armor Cannon
  // FIRST in the turn (dropping its own -1 Def/SpDef mid-turn), then Vaporeon's Hyperspace Hole (the
  // exact move from the report) hits the freshly-dropped Mew before the turn ends. Turns alternate
  // same-turn hits (T1 at -1, T3 at -2 -- the drops stack) with cross-turn control hits at the same
  // stages (T2 at -1, T5 at -2): if only the same-turn events outlier/mismatch, the drop is being
  // registered a turn late for the candidate's own search. Correctness: NO Hyperspace Hole event
  // outlier-tagged, no damageMismatches, Mew's SpD delta small.
  defdrop: {
    teams: {
      a: teamA('252 HP / 252 SpA', 'Modest', ['Hyperspace Hole', 'Recover']),
      b: teamB('252 HP / 252 SpD', 'Calm', ['Armor Cannon', 'Recover']),
    },
    plannedTurns: [
      { a: 'Hyperspace Hole', b: 'Armor Cannon' }, // SAME turn: Mew drops itself to -1, then gets hit at -1
      { a: 'Hyperspace Hole', b: 'Recover' }, // cross-turn control: hit at -1
      { a: 'Hyperspace Hole', b: 'Armor Cannon' }, // SAME turn: drop to -2, then hit at -2
      { a: 'Recover', b: 'Recover' },
      { a: 'Hyperspace Hole', b: 'Recover' }, // cross-turn control: hit at -2
    ],
  },

  // reload mid-battle -> the VIEWER's own Vaporeon chips Mew with Waterfall, then VOLUNTARILY
  // switches out to a Blissey backup; the page is then reloaded and rejoins the same battle room.
  // This reproduces a real bug: right after reload, Showdown's `battle.myPokemon` (the source of the
  // auth player's roster -- see syncBattle.ts) is transiently empty until the next `|request|`
  // message arrives (a separate, later websocket message than the stepQueue replay that reconstructs
  // the visible log), so a switched-out mon can briefly be missing from state[authPlayerKey].pokemon.
  // Vaporeon's Waterfall hits against Mew are historical events whose ATTACKER (Vaporeon) lookup must
  // still resolve after the reload for Mew's Def to be inferred -- if `InferenceCache` baked in a
  // lookup failure from that transient window, it would never self-heal since the event signature
  // doesn't change once the roster completes.
  //
  // A voluntary switch (not a faint) is used deliberately: faint timing depends on damage rolls and a
  // bulky backup can stall the battle indefinitely, whereas a scripted switch is exact. Mew only ever
  // Recovers, so it deals no damage back -- the battle can't stall out or KO Vaporeon early, and the
  // only damage events are Vaporeon -> Mew (which is what we want to reconstruct across the reload).
  reload: {
    teams: {
      a: teamAWithBackup(
        { evs: '252 Atk', nature: 'Adamant', moves: ['Waterfall', 'Recover'] },
        { species: 'Blissey', evs: '252 HP / 252 Def', nature: 'Bold', moves: ['Recover'] },
      ),
      b: teamB('252 HP / 252 Def / 4 SpD', 'Bold', ['Recover']),
    },
    plannedTurns: [
      { a: 'Waterfall', b: 'Recover' },
      { a: 'Waterfall', b: 'Recover' },
      { a: 'Switch', b: 'Recover' }, // Vaporeon voluntarily switches to Blissey; reload fires after this
    ],
    reloadAfterTurn: 2,
  },

  // fainted-CANDIDATE lookup across a reload (Bug B) -> the inferred opponent Mew is KO'd BY DAMAGE
  // (leaving the real `0 fnt` condition on its roster entry -- a self-faint like Memento never
  // produces one), and then the VIEWER's page reloads while p2's replacement is still pending. The
  // viewer instance is the one that reconstructs the battle from the log replay, so it's the instance
  // that must re-identify the fainted Mew as the defender of both historical Waterfall events for its
  // estimate to survive. Determinism: Choice Band + Huge Power Vaporeon's Waterfall rolls 276-324 vs
  // Mew's 404 HP -- one hit can never KO (max 324 < 404) and two hits always do (min 552 > 404), so
  // Mew faints on EXACTLY the second Waterfall regardless of rolls. Mew holds Air Balloon (inert vs
  // Waterfall, no Leftovers healing to shift the math) and only Celebrates (never heals, deals no
  // damage back). Earlier variants (opponent Memento self-faint; auth-side Memento faint) both passed,
  // so this pins the remaining untested trigger: a damage-KO'd `0 fnt` candidate across a reload.
  // Correctness: post-reload, Mew's two Waterfall events still resolve (backendMatchCount 2, not a
  // reverted neutral prior).
  faintreload: {
    teams: {
      a: teamAWithBackup(
        {
          evs: '252 HP / 252 Atk',
          nature: 'Adamant',
          moves: ['Waterfall', 'Recover'],
          item: 'Choice Band',
          ability: 'Huge Power',
        },
        { species: 'Blissey', evs: '252 HP / 252 Def', nature: 'Bold', moves: ['Recover'] },
      ),
      b: teamBWithBackup(
        { evs: '252 HP / 252 SpD', nature: 'Calm', moves: ['Celebrate'], item: 'Air Balloon' },
        { species: 'Chansey', evs: '252 HP / 252 Def', nature: 'Bold', moves: ['Recover'] },
      ),
    },
    plannedTurns: [
      { a: 'Waterfall', b: 'Celebrate' }, // Def evidence #1 (~70%, can never KO)
      { a: 'Waterfall', b: 'Celebrate' }, // Mew is KO'd by damage -> `0 fnt`; reload fires while p2's replacement is pending
    ],
    reloadAfterTurn: 1,
  },
};

const scenario = scenarios[scenarioName];

if (!scenario) {
  throw new Error(`Unknown SCENARIO "${scenarioName}". Available: ${Object.keys(scenarios).join(', ')}`);
}

console.log(`Using scenario: ${scenarioName}`);

const customTeamImports = scenario.teams;

const natureModifiers = {
  Hardy: {},
  Lonely: { plus: 'atk', minus: 'def' },
  Brave: { plus: 'atk', minus: 'spe' },
  Adamant: { plus: 'atk', minus: 'spa' },
  Naughty: { plus: 'atk', minus: 'spd' },
  Bold: { plus: 'def', minus: 'atk' },
  Docile: {},
  Relaxed: { plus: 'def', minus: 'spe' },
  Impish: { plus: 'def', minus: 'spa' },
  Lax: { plus: 'def', minus: 'spd' },
  Timid: { plus: 'spe', minus: 'atk' },
  Hasty: { plus: 'spe', minus: 'def' },
  Serious: {},
  Jolly: { plus: 'spe', minus: 'spa' },
  Naive: { plus: 'spe', minus: 'spd' },
  Modest: { plus: 'spa', minus: 'atk' },
  Mild: { plus: 'spa', minus: 'def' },
  Quiet: { plus: 'spa', minus: 'spe' },
  Bashful: {},
  Rash: { plus: 'spa', minus: 'spd' },
  Calm: { plus: 'spd', minus: 'atk' },
  Gentle: { plus: 'spd', minus: 'def' },
  Sassy: { plus: 'spd', minus: 'spe' },
  Careful: { plus: 'spd', minus: 'spa' },
  Quirky: {},
};

const parseSpreadLine = (line) => {
  const spread = {};

  for (const [, value, stat] of line.matchAll(/(\d+)\s+(HP|ATK|DEF|SPA|SPD|SPE)/gi)) {
    spread[stat.toLowerCase()] = Number(value);
  }

  return spread;
};

const parseTeamSpread = (importText) => {
  const species = importText.match(/\n?([A-Za-z0-9 -]+)\s*@/)?.[1]?.trim();
  const level = Number(importText.match(/\nLevel:\s*(\d+)/)?.[1]) || 100;
  const nature = importText.match(/\n([A-Za-z]+)\s+Nature/)?.[1] || 'Serious';
  const evs = {
    hp: 0,
    atk: 0,
    def: 0,
    spa: 0,
    spd: 0,
    spe: 0,
    ...parseSpreadLine(importText.match(/\nEVs:\s*([^\n]+)/)?.[1] || ''),
  };
  const ivs = {
    hp: 31,
    atk: 31,
    def: 31,
    spa: 31,
    spd: 31,
    spe: 31,
    ...parseSpreadLine(importText.match(/\nIVs:\s*([^\n]+)/)?.[1] || ''),
  };

  return {
    species,
    level,
    nature,
    ivs,
    evs,
  };
};

const calcStat = (species, stat, level, nature, iv, ev) => {
  const base = speciesBaseStats[species]?.[stat];

  if (typeof base !== 'number') {
    return null;
  }

  if (stat === 'hp') {
    return Math.floor(((2 * base + iv + Math.floor(ev / 4)) * level) / 100) + level + 10;
  }

  const neutral = Math.floor(((2 * base + iv + Math.floor(ev / 4)) * level) / 100) + 5;
  const modifier = natureModifiers[nature]?.plus === stat
    ? 1.1
    : natureModifiers[nature]?.minus === stat
      ? 0.9
      : 1;

  return Math.floor(neutral * modifier);
};

const StatKeys = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'];

const calcSpreadStats = ({ species, level, nature, ivs, evs }) => StatKeys.reduce((stats, stat) => {
  stats[stat] = calcStat(species, stat, level, nature, ivs[stat], evs[stat]);
  return stats;
}, {});

const realOpponentSpread = parseTeamSpread(customTeamImports.b);
const realOpponentStats = calcSpreadStats(realOpponentSpread);

const plannedTurns = scenario.plannedTurns;

const battleUiSettleMs = 250;

const attachPageGuards = (page) => {
  page.on('dialog', async (dialog) => {
    console.log(`Auto-accepting dialog: ${dialog.message()}`);
    await dialog.accept().catch(() => null);
  });
};

const dismissExternalAccessPrompt = async (page) => {
  const promptText = page.getByText(/access other apps and services on this device/i);

  if (!await promptText.isVisible().catch(() => false)) {
    return false;
  }

  for (const label of ['Allow', 'Continue', 'OK', 'Open']) {
    const button = page.getByRole('button', { name: label });

    if (await button.isVisible().catch(() => false)) {
      await button.click({ force: true });
      return true;
    }
  }

  return false;
};

const resolveExtensionDir = () => {
  const candidates = [
    // LEDGER_CHECK needs the private build, which `build:ledger:chrome` keeps out of `dist`
    ...(process.env.EXTENSION_DIR ? [path.resolve(process.env.EXTENSION_DIR)] : []),
    ...(process.env.LEDGER_CHECK ? [path.resolve('dist-ledger/chrome')] : []),
    path.resolve('dist/chrome'),
    path.resolve('build/chrome'),
  ];

  const existing = candidates.find((dir) => fs.existsSync(path.join(dir, 'manifest.json')));

  if (existing) {
    return existing;
  }

  console.log('No unpacked Chrome extension output found. Building dist/chrome...');

  const result = spawnSync('pnpm', ['build:chrome'], {
    cwd: process.cwd(),
    stdio: 'inherit',
    env: process.env,
  });

  if (result.status !== 0) {
    throw new Error('Failed to build Chrome extension output.');
  }

  const built = candidates.find((dir) => fs.existsSync(path.join(dir, 'manifest.json')));

  if (!built) {
    throw new Error('Chrome extension build completed, but no unpacked manifest was found.');
  }

  return built;
};

const extensionDir = resolveExtensionDir();

const createContext = async (label) => {
  const userDataDir = profileDirs[label];
  fs.mkdirSync(userDataDir, { recursive: true });

  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    args: [
      '--mute-audio',
      '--disable-crash-reporter',
      '--disable-crashpad',
      '--allow-insecure-localhost',
      '--disable-web-security',
      '--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessPermissionPrompt,PrivateNetworkAccessSendPreflights,PrivateNetworkAccessRespectPreflightResults,BlockInsecurePrivateNetworkRequests',
      `--unsafely-treat-insecure-origin-as-secure=${showdownOrigins.join(',')}`,
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
    ],
  });

  context.on('page', attachPageGuards);
  context.pages().forEach(attachPageGuards);

  for (const origin of showdownOrigins) {
    await context.grantPermissions(['local-network-access'], { origin }).catch(() => null);
  }

  return context;
};

const createClientPage = async (context) => {
  const existingPages = context.pages();

  await Promise.all(existingPages.map(async (page) => {
    const url = page.url();

    if (!url || url.startsWith('chrome-extension://') || url.startsWith('devtools://')) {
      return;
    }

    await page.close().catch(() => null);
  }));

  const page = await context.newPage();
  attachPageGuards(page);
  return page;
};

const getCurrentUsername = async (page) => page.evaluate(
  () => window.app?.user?.get?.('name') || window.app?.user?.attributes?.name || null,
);

const muteClient = async (page) => page.evaluate(() => {
  try {
    const prefs = window.Storage?.prefs;

    if (typeof prefs === 'function') {
      prefs('mute', true, true);
      prefs('effectvolume', 0, true);
      prefs('musicvolume', 0, true);
      prefs('notifvolume', 0, true);
    }
  } catch {}

  try {
    if (window.BattleSound?.setMute) {
      window.BattleSound.setMute(true);
    }
  } catch {}

  try {
    if (window.BattleBGM?.sound) {
      window.BattleBGM.sound.muted = true;
      window.BattleBGM.sound.volume = 0;
    }
  } catch {}
});

const waitForClientReady = async (page) => page.waitForFunction(() => {
  const username = window.app?.user?.get?.('name') || window.app?.user?.attributes?.name || null;

  return !!username || document.body.innerText.includes('Choose name') || document.body.innerText.includes('Home');
}, null, { timeout: 5000 });

const ensureConnected = async (page) => {
  for (let attempt = 0; attempt < 4; attempt++) {
    await dismissExternalAccessPrompt(page);
    await waitForClientReady(page).catch(() => null);

    const bodyText = await page.evaluate(() => document.body.innerText || '');

    if (!bodyText.includes('Couldn\'t connect to server!') && !bodyText.includes('Connecting...')) {
      return;
    }

    const retryWithHttpButton = page.getByRole('button', { name: 'Retry with HTTP' });
    const retryButton = page.getByRole('button', { name: 'Retry' });

    if (await retryWithHttpButton.isVisible().catch(() => false)) {
      await retryWithHttpButton.click();
    } else if (await retryButton.isVisible().catch(() => false)) {
      await retryButton.click();
    }

    await page.waitForTimeout(1000);
  }
};

// claims/reclaims a guest identity on the current connection. The client's own "Choose name" popup
// button (when visible) drives a real login-flow handshake that a raw `/trn name,0,` cannot replicate
// -- on a *second* connection under the same persistent browser profile, the server rejects a bare
// unauthenticated `/trn` for a name it's already seen claimed this session (`|nametaken|...|Your
// authentication token was invalid.`), but going through the popup button succeeds because the client
// handles whatever token/handshake the server actually wants. Always prefer the button path; `/trn` is
// only a fallback for the (first-connection) case where no popup is shown at all
const claimUsername = async (page, username) => {
  const currentUser = await getCurrentUsername(page);

  if (currentUser === username) {
    return true;
  }

  const chooseNameButton = page.getByText('Choose name');

  if (await chooseNameButton.isVisible().catch(() => false)) {
    await chooseNameButton.click();
    await page.locator('.ps-popup input').waitFor({ timeout: 5000 });
    await page.locator('.ps-popup input').fill(username);
    await page.locator('.ps-popup').getByRole('button', { name: 'Choose name' }).click();
  } else {
    await page.evaluate((name) => window.app.send(`/trn ${name},0,`), username);
  }

  const waitForUsername = async (timeoutMs) => page.waitForFunction(
    (expected) => (window.app?.user?.get?.('name') || window.app?.user?.attributes?.name || null) === expected,
    username,
    { timeout: timeoutMs },
  );

  const popupInput = page.locator('.ps-popup input');
  const popupChooseButton = page.locator('.ps-popup').getByRole('button', { name: 'Choose name' });

  if (await popupInput.isVisible().catch(() => false)) {
    await popupInput.fill(username);
    await popupChooseButton.click();
  }

  await ensureConnected(page);

  let registered = await waitForUsername(5000).then(() => true).catch(() => false);

  if (!registered) {
    await page.evaluate((name) => window.app.send(`/trn ${name},0,`), username);
    await ensureConnected(page);
    registered = await waitForUsername(5000).then(() => true).catch(() => false);
  }

  if (!registered && await popupInput.isVisible().catch(() => false)) {
    await popupInput.fill(username);
    await popupChooseButton.last().click({ force: true });
    await ensureConnected(page);
    registered = await waitForUsername(5000).then(() => true).catch(() => false);
  }

  return registered;
};

const chooseName = async (page, username) => {
  await page.goto(showdownUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await muteClient(page);
  await ensureConnected(page);
  await waitForClientReady(page);

  const registered = await claimUsername(page, username);

  if (!registered) {
    throw new Error(`Name handshake failed for ${username}: ${JSON.stringify(await snapshotClient(page), null, 2)}`);
  }
};

const resetClientState = async (page, forfeit = false) => page.evaluate(async (shouldForfeit) => {
  const battleIds = Object.keys(window.app?.rooms || {}).filter((id) => id.startsWith('battle-'));

  for (const roomId of battleIds) {
    const room = window.app.rooms[roomId];

    window.app.focusRoom(roomId);

    if (shouldForfeit) {
      room?.forfeit?.();
      window.app.send('/forfeit');
      await new Promise((resolve) => window.setTimeout(resolve, 500));
    }

    room?.closeAndMainMenu?.();
    window.app.leaveRoom(roomId);
  }

  window.app.focusRoom('lobby');
  window.app.send('/cancelsearch');

  return battleIds;
}, forfeit);

const seedCustomTeam = async (page, importText, teamName) => page.evaluate((payload) => {
  const teams = window.Storage?.importTeam?.(payload.importText, true);

  if (!Array.isArray(teams) || !teams.length) {
    throw new Error('Failed to import custom team text into Showdown storage.');
  }

  window.Storage.saveTeams?.();

  return {
    teamName: payload.teamName,
    format: payload.format,
    importedCount: teams.length,
    storedTeams: (window.Storage.teams || []).map((candidate) => `${candidate.name}:${candidate.format}`),
  };
}, {
  importText,
  format: formatId,
  teamName,
});

const safePageEvaluate = async (page, evaluator, ...args) => {
  if (page.isClosed()) {
    return null;
  }

  try {
    return await page.evaluate(evaluator, ...args);
  } catch {
    return null;
  }
};

const useTeamForNextBattle = async (page, teamName) => page.evaluate((name) => {
  const team = (window.Storage?.teams || []).find((candidate) => candidate?.name === name);

  if (!team || typeof window.Storage?.packTeam !== 'function') {
    throw new Error(`Could not pack team ${name}.`);
  }

  const packedTeam = Array.isArray(team.team)
    ? window.Storage.packTeam(team.team)
    : team.team;

  if (!packedTeam || typeof packedTeam !== 'string') {
    throw new Error(`Could not resolve packed team payload for ${name}.`);
  }

  window.app.send(`/utm ${packedTeam}`);
}, teamName);

const getActiveBattleRoom = async (page) => safePageEvaluate(page, () => (
  Object.keys(window.app?.rooms || {}).find((id) => {
    const room = window.app.rooms[id];

    return id.startsWith('battle-')
      && room?.battle
      && ['move', 'switch', 'wait'].includes(room?.request?.requestType);
  }) || null
));

const getBattleRoom = async (page) => safePageEvaluate(page, () => (
  Object.keys(window.app?.rooms || {}).find((id) => id.startsWith('battle-') && window.app.rooms[id]?.battle) || null
));

const waitForAnyBattleRoom = async (page, timeout = 5000) => {
  await page.waitForFunction(
    () => Object.keys(window.app?.rooms || {}).some((id) => id.startsWith('battle-') && window.app.rooms[id]?.battle),
    null,
    { timeout },
  ).catch(() => null);

  return getBattleRoom(page);
};

const waitForBattleRoom = async (page, existingBattleIds = []) => {
  await page.waitForFunction(
    (knownIds) => Object.keys(window.app?.rooms || {}).find((id) => id.startsWith('battle-') && !knownIds.includes(id)) || null,
    existingBattleIds,
    { timeout: 60000 },
  );

  return page.evaluate(
    (knownIds) => Object.keys(window.app.rooms).find((id) => id.startsWith('battle-') && !knownIds.includes(id)),
    existingBattleIds,
  );
};

const focusBattleRoom = async (page, battleId) => {
  await page.evaluate((roomId) => window.app.focusRoom(roomId), battleId);
  await page.waitForTimeout(battleUiSettleMs);
};

// gates on the actual first move request rather than `battle.turn > 0` -- the turn counter can lag a
// tick behind the request that unlocks it, and (unlike turn) this is exactly the state the "blank
// neutral-prior" snapshot cares about: battle UI mounted, first real decision pending, zero events yet
const waitForMoveRequest = async (page, battleId) => page.waitForFunction(
  (roomId) => window.app?.rooms?.[roomId]?.request?.requestType === 'move',
  battleId,
  { timeout: 30000 },
);

// `room.request` briefly goes missing during phase transitions (post-reload rejoin, right after a
// switch/faint resolves) -- submitting a choice while it's absent crashes with requestType=undefined.
// Callers should wait for it to be present before attempting to act on it
const waitForRequestPresent = async (page, battleId, timeoutMs = 15000) => page.waitForFunction(
  (roomId) => !!(window.app?.rooms?.[roomId]?.request),
  battleId,
  { timeout: timeoutMs },
).catch(() => null);

// team preview must be explicitly resolved by both sides before anything else can happen. Nothing
// else in this script sends the team-preview choice outside of the main planned-turn loop, so this
// must be called directly wherever team preview needs resolving before that loop has started --
// otherwise any wait for turn/request progress deadlocks for its full timeout, since nobody ever
// leaves team preview
const submitTeamPreview = async (page, battleId) => page.evaluate((roomId) => {
  const room = window.app?.rooms?.[roomId];
  const requestType = room?.request?.requestType;

  if (requestType === 'teampreview' || requestType === 'team') {
    window.app.send('/choose team 1', roomId);
  }
}, battleId);

// simulates a real browser refresh mid-battle: navigates directly to the room's URL (which
// re-authenticates the same guest session from the persistent profile and rejoins the in-progress
// battle), rather than assuming the client auto-restores the previously open room tab
const reloadAndRejoinBattle = async (page, username, battleId) => {
  await page.goto(`${showdownUrl}/${battleId}`, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await muteClient(page);
  await ensureConnected(page);
  await waitForClientReady(page);

  // guest identity (unregistered, no password) is NOT restored automatically by the client on a
  // fresh connection the way a real login session would be -- re-assert it BEFORE anything else on
  // this connection, since the room-join that follows needs to happen as the correct player, not as
  // a fresh anonymous guest. Reuses the same button-first handshake as the initial `chooseName` login
  // -- a raw `/trn name,0,` alone gets rejected by the server on this second connection
  // (`|nametaken|...|Your authentication token was invalid.`), but the "Choose name" popup succeeds
  const renamed = await claimUsername(page, username);

  if (!renamed) {
    console.log(`Reload identity handshake failed for ${username}; proceeding anyway (diagnostics below will show the stuck state).`);
  }

  const diagnostics = await page.evaluate((roomId) => ({
    url: window.location.href,
    username: window.app?.user?.get?.('name') || window.app?.user?.attributes?.name || null,
    rooms: Object.keys(window.app?.rooms || {}),
    roomExists: !!window.app?.rooms?.[roomId],
    stepQueueLength: window.app?.rooms?.[roomId]?.battle?.stepQueue?.length || 0,
    requestType: window.app?.rooms?.[roomId]?.request?.requestType || null,
  }), battleId);

  console.log('Reload diagnostics (after identity re-assert, before explicit rejoin):', JSON.stringify(diagnostics));

  // the URL-based navigation may have attempted to join the room before identity was reasserted
  // above (as a fresh anonymous guest, not the original player) -- explicitly (re)join now that
  // we're confirmed to be the right user, so the server sends us the player-specific request state
  await page.evaluate((roomId) => window.app.send(`/join ${roomId}`), battleId);

  // the room object appears in window.app.rooms almost immediately as an empty placeholder --
  // actual log/state streams in asynchronously afterward, so wait for real content (a populated
  // stepQueue), not just the room's existence, or every snapshot after "reload" reads as empty
  await page.waitForFunction(
    (roomId) => (window.app?.rooms?.[roomId]?.battle?.stepQueue?.length || 0) > 0,
    battleId,
    { timeout: 30000 },
  );

  await focusBattleRoom(page, battleId);

  const postJoinDiagnostics = await page.evaluate((roomId) => ({
    stepQueueLength: window.app?.rooms?.[roomId]?.battle?.stepQueue?.length || 0,
    requestType: window.app?.rooms?.[roomId]?.request?.requestType || null,
  }), battleId);

  console.log('Reload diagnostics (after explicit rejoin + focus):', JSON.stringify(postJoinDiagnostics));
};

const waitForBattleProgress = async (page, battleId, previousLength) => page.waitForFunction(
  ({ roomId, length }) => {
    const room = window.app?.rooms?.[roomId];

    return (room?.battle?.stepQueue?.length || 0) > length;
  },
  { roomId: battleId, length: previousLength },
  { timeout: 2500 },
);

// the client plays a turn's lines (with animations) well after they arrive in the stepQueue, and the
// Calcdex syncs at the end of that playback -- a snapshot taken before it reads the PREVIOUS turn's
// inference (what looked like "the inference lags a turn behind the log"). Wait for the playback to end
const waitForQueueEnd = async (page, battleId) => page.waitForFunction(
  (roomId) => !!window.app?.rooms?.[roomId]?.battle?.atQueueEnd,
  battleId,
  { timeout: 15000 },
).catch(() => console.log('Queue-end wait timed out; snapshotting mid-playback'));

// a forced-switch decision (after a faint) is a separate replacement phase from a normal simultaneous
// move turn, and can take longer than the standard progress-wait to be server-confirmed. Submitting
// another action while `requestType` is still 'switch' re-sends an already-in-flight decision, which
// crashes Showdown's own client-side UI code (getPlayerChoicesHTML) -- so explicitly wait for the
// request type to move on before letting the planned-turn loop continue
const waitForSwitchResolved = async (page, battleId) => page.waitForFunction(
  (roomId) => window.app?.rooms?.[roomId]?.request?.requestType !== 'switch',
  battleId,
  { timeout: 10000 },
).catch(() => null);

const normalizeMoveName = (value) => (
  (value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
);

const choosePlannedAction = async (page, moveName) => {
  const attempt = async () => page.evaluate((expectedMoveName) => {
    const roomId = Object.keys(window.app?.rooms || {}).find((id) => {
      const room = window.app.rooms[id];

      return id.startsWith('battle-') && room?.battle;
    });

    if (!roomId) {
      return {
        handled: false,
        reason: `missing battle room; rooms=${Object.keys(window.app?.rooms || {}).filter((id) => id.startsWith('battle-')).join(',')}`,
      };
    }

    const room = window.app.rooms[roomId];
    const requestType = room?.request?.requestType;

    if (requestType === 'teampreview' || requestType === 'team') {
      window.app.send('/choose team 1', roomId);
      return { handled: true, action: 'choose-team:1' };
    }

    if (requestType === 'wait') {
      return { handled: true, action: 'wait' };
    }

    if (requestType === 'switch') {
      const requestPokemon = room?.request?.side?.pokemon || [];
      const legalSwitches = requestPokemon
        .map((pokemon, index) => ({
          index: index + 1,
          disabled: !!pokemon?.active || /\bfnt\b/i.test(pokemon?.condition || ''),
        }))
        .filter((pokemon) => !pokemon.disabled);

      const selectedSwitch = legalSwitches[0];

      if (!selectedSwitch) {
        return { handled: false, reason: 'no legal switches' };
      }

      // send the choice over the wire directly rather than via room.chooseSwitch(): the latter also
      // synchronously re-renders the client's own battle controls, and in this client build that
      // re-render (getPlayerChoicesHTML) throws on a fainted-mon replacement, aborting the whole run.
      // The move branch below already uses this same `/choose` send for the same reason
      window.app.send(`/choose switch ${selectedSwitch.index}`, roomId);

      return { handled: true, action: `switch:${selectedSwitch.index}` };
    }

    // a planned action of 'Switch' means "voluntarily switch out this turn" (a normal move-phase
    // request, not a forced post-faint replacement) -- used to deterministically move the viewer's
    // own attacker off the field without depending on it fainting to a damage roll
    if (requestType === 'move' && expectedMoveName === 'Switch') {
      const benchPokemon = room?.request?.side?.pokemon || [];
      const target = benchPokemon
        .map((pokemon, index) => ({
          index: index + 1,
          disabled: !!pokemon?.active || /\bfnt\b/i.test(pokemon?.condition || ''),
        }))
        .find((pokemon) => !pokemon.disabled);

      if (!target) {
        return { handled: false, reason: 'no legal voluntary switch target' };
      }

      window.app.send(`/choose switch ${target.index}`, roomId);

      return { handled: true, action: `switch:${target.index}` };
    }

    return {
      handled: false,
      reason: `requestType=${requestType}; expected=${expectedMoveName}`,
    };
  }, moveName);

  let handled = await attempt();

  if (!handled?.handled && /(missing (battle room|legal move)|chooseMove error|requestType=move|move button not visible)/.test(handled?.reason || '')) {
    for (let retry = 0; retry < 2 && !handled?.handled; retry++) {
      await page.waitForTimeout(battleUiSettleMs);
      handled = await attempt();
    }
  }

  if (!handled?.handled && /requestType=move/.test(handled?.reason || '')) {
    for (let retry = 0; retry < 10; retry++) {
      const moveButton = page.getByRole('button', { name: moveName }).first();

      try {
        await moveButton.waitFor({ state: 'visible', timeout: 1000 });
        await moveButton.click({ force: true });
        return { handled: true, action: `click:${moveName}` };
      } catch {}

      await page.waitForTimeout(battleUiSettleMs);
    }

    const moveHandled = await page.evaluate((expectedMoveName) => {
      const roomId = Object.keys(window.app?.rooms || {}).find((id) => {
        const room = window.app.rooms[id];

        return id.startsWith('battle-') && room?.battle;
      });

      const room = roomId ? window.app.rooms[roomId] : null;
      const requestMoves = room?.request?.active?.[0]?.moves || [];
      const wantedId = expectedMoveName.toLowerCase().replace(/[^a-z0-9]+/g, '');
      const selectedMove = requestMoves
        .map((move, index) => ({
          index: index + 1,
          name: move?.move || move?.name || '',
          disabled: !!move?.disabled || !!move?.disabledSource || move?.pp === 0,
        }))
        .find((move) => !move.disabled && move.name.toLowerCase().replace(/[^a-z0-9]+/g, '') === wantedId)
        || requestMoves
          .map((move, index) => ({
            index: index + 1,
            name: move?.move || move?.name || '',
            disabled: !!move?.disabled || !!move?.disabledSource || move?.pp === 0,
          }))
          .find((move) => !move.disabled);

      if (!room || !selectedMove) {
        return false;
      }

      if (typeof room.chooseMove === 'function') {
        room.chooseMove(selectedMove.index);
      }

      window.app.send(`/choose move ${selectedMove.index}`, roomId);

      return true;
    }, moveName).catch(() => false);

    if (moveHandled) {
      return { handled: true, action: `choose:${moveName}` };
    }

    const moveState = await page.evaluate((expectedMoveName) => {
      const roomId = Object.keys(window.app?.rooms || {}).find((id) => {
        const room = window.app.rooms[id];

        return id.startsWith('battle-') && room?.battle;
      });

      const room = roomId ? window.app.rooms[roomId] : null;
      const requestMoves = room?.request?.active?.[0]?.moves || [];

      return {
        requestType: room?.request?.requestType || null,
        moves: requestMoves.map((move, index) => ({
          index: index + 1,
          move: move?.move || move?.name || null,
          pp: move?.pp ?? null,
          disabled: !!move?.disabled || !!move?.disabledSource || move?.pp === 0,
          expected: expectedMoveName,
        })),
      };
    }, moveName).catch(() => null);

    return {
      handled: false,
      reason: `move wait failed; state=${JSON.stringify(moveState)}`,
    };
  }

  if (!handled?.handled) {
    throw new Error(handled?.reason || `Could not submit planned move ${moveName}.`);
  }

  return handled;
};

const snapshotBattle = async (page, battleId) => page.evaluate(({ roomId, realSpread, realStats, baseStats, natureMods, scenarioName }) => {
  const room = window.app?.rooms?.[roomId];
  const stepQueue = room?.battle?.stepQueue || [];
  const bodyText = document.body.innerText || '';
  const estimatedSpreadIndex = bodyText.indexOf('Estimated Spread');
  const estimateExcerpt = estimatedSpreadIndex > -1
    ? bodyText.slice(estimatedSpreadIndex, estimatedSpreadIndex + 1600)
    : null;
  const estimateNode = document.querySelector('[data-hackmons-estimate-events]');
  const parseJsonAttr = (name, fallback) => {
    try {
      return JSON.parse(estimateNode?.getAttribute(name) || '') || fallback;
    } catch {
      return fallback;
    }
  };
  const backendEstimateEvents = parseJsonAttr('data-hackmons-estimate-events', []);
  const backendSpeedNotes = parseJsonAttr('data-hackmons-speed-notes', []);
  const backendModifiers = parseJsonAttr('data-hackmons-modifiers', []);
  const backendEventCount = Number(estimateNode?.getAttribute('data-hackmons-event-count')) || 0;
  const backendMatchCount = Number(estimateNode?.getAttribute('data-hackmons-match-count')) || 0;
  const backendIgnoredCount = Number(estimateNode?.getAttribute('data-hackmons-ignored-count')) || 0;
  const parsePokemonId = (token) => {
    const [side, ...nameParts] = (token || '').split(':');
    return `${side || ''}:${nameParts.join(':').trim() || side || ''}`.toLowerCase().replace(/[^a-z0-9:]+/g, '');
  };
  const parseHp = (token) => {
    const [value] = (token || '').split(' ');
    const [hp, maxHp] = value.split('/').map((part) => Number(part));

    return {
      hp: Number.isFinite(hp) ? hp : null,
      maxHp: Number.isFinite(maxHp) ? maxHp : null,
    };
  };
  const hpByPokemon = new Map();
  const realDamageEvents = [];
  let currentTurn = 0;
  let pendingMove = null;
  // tracks the in-progress multi-hit damage event so consecutive hits from the same move onto the
  // same target are aggregated into one total (matching how the inference reports multi-hit damage)
  let lastDamageKey = null;

  stepQueue.forEach((line) => {
    const parts = line.split('|');
    const type = parts[1];

    if (type === 'turn') {
      currentTurn = Number(parts[2]) || currentTurn;
      lastDamageKey = null;
      return;
    }

    if (type === 'move') {
      pendingMove = {
        turn: currentTurn,
        moveName: parts[3],
      };
      lastDamageKey = null;
      return;
    }

    if (['switch', 'drag', 'replace', '-heal'].includes(type)) {
      const pokemonId = parsePokemonId(parts[2]);
      const hp = parseHp(type === '-heal' ? parts[3] : parts[4]);

      if (pokemonId && typeof hp.hp === 'number') {
        hpByPokemon.set(pokemonId, hp.hp);
      }

      lastDamageKey = null;
      return;
    }

    if (type !== '-damage' || line.includes('|[from]') || !pendingMove) {
      return;
    }

    const pokemonId = parsePokemonId(parts[2]);
    const hp = parseHp(parts[3]);
    const startHp = hpByPokemon.get(pokemonId) ?? hp.maxHp;
    const damage = typeof startHp === 'number' && typeof hp.hp === 'number'
      ? startHp - hp.hp
      : null;

    if (pokemonId && typeof hp.hp === 'number') {
      hpByPokemon.set(pokemonId, hp.hp);
    }

    if (typeof damage !== 'number' || damage <= 0 || !hp.maxHp) {
      return;
    }

    const damageKey = `${pokemonId}:${pendingMove.moveName}`;
    const lastEvent = realDamageEvents[realDamageEvents.length - 1];

    if (lastDamageKey === damageKey && lastEvent) {
      lastEvent.rawDamage += damage;
      lastEvent.maxHp = hp.maxHp;
      lastEvent.observedDamage = Math.round((lastEvent.rawDamage / hp.maxHp) * 100);
      lastEvent.line = line;
      return;
    }

    lastDamageKey = damageKey;

    realDamageEvents.push({
      turn: pendingMove.turn,
      moveName: pendingMove.moveName,
      observedDamage: Math.round((damage / hp.maxHp) * 100),
      rawDamage: damage,
      maxHp: hp.maxHp,
      line,
    });
  });
  const estimateDamageEvents = (backendEstimateEvents.length ? backendEstimateEvents : [...(estimateExcerpt || '').matchAll(/Turn (\d+) ([^:]+): observed ([\d.]+)%/g)])
    .map((match) => ({
      turn: Number(match.turn ?? match[1]),
      moveName: match.moveName ?? match[2],
      observedDamage: Number(match.observedDamage ?? match[3]),
      outlier: match.outlier,
      explainedBy: match.explainedBy,
    }));
  const defaultStats = () => ({ hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 });
  const parseSpread = (text, label) => {
    const match = text?.match(new RegExp(`${label}\\n([^\\n]+)`, 'i'));
    const spread = defaultStats();

    for (const [, stat, value] of (match?.[1] || '').matchAll(/(HP|ATK|DEF|SPA|SPD|SPE)\s+(\d+)/gi)) {
      spread[stat.toLowerCase()] = Number(value);
    }

    return spread;
  };
  const estimateNature = estimateExcerpt?.match(/\nNature\n([A-Za-z]+)/)?.[1] || null;
  const estimateSpread = estimateExcerpt ? {
    species: realSpread.species,
    level: realSpread.level,
    nature: estimateNature,
    ivs: parseSpread(estimateExcerpt, 'IVs'),
    evs: parseSpread(estimateExcerpt, 'EVs'),
  } : null;
  const calcEstimateStat = (stat) => {
    const base = baseStats[realSpread.species]?.[stat];

    if (!estimateSpread || typeof base !== 'number') {
      return null;
    }

    const iv = estimateSpread.ivs[stat] ?? 0;
    const ev = estimateSpread.evs[stat] ?? 0;

    if (stat === 'hp') {
      return Math.floor(((2 * base + iv + Math.floor(ev / 4)) * estimateSpread.level) / 100) + estimateSpread.level + 10;
    }

    const neutral = Math.floor(((2 * base + iv + Math.floor(ev / 4)) * estimateSpread.level) / 100) + 5;
    const modifier = natureMods[estimateSpread.nature]?.plus === stat
      ? 1.1
      : natureMods[estimateSpread.nature]?.minus === stat
        ? 0.9
        : 1;

    return Math.floor(neutral * modifier);
  };
  const estimateStats = estimateSpread ? Object.keys(defaultStats()).reduce((stats, stat) => {
    stats[stat] = calcEstimateStat(stat);
    return stats;
  }, {}) : null;
  const percentDelta = (estimate, real) => (
    typeof estimate === 'number' && typeof real === 'number' && real
      ? Number((((estimate - real) / real) * 100).toFixed(2))
      : null
  );
  const pickStats = (stats, names) => names.reduce((output, stat) => {
    output[stat] = stats?.[stat] ?? null;
    return output;
  }, {});
  const attackingStats = ['atk', 'spa', 'spe'];
  const spreadVerification = estimateStats ? {
    expected: {
      spread: realSpread,
      stats: realStats,
      physicalBulk: realStats.hp * realStats.def,
      specialBulk: realStats.hp * realStats.spd,
      attackingStats: pickStats(realStats, attackingStats),
    },
    estimate: {
      spread: estimateSpread,
      stats: estimateStats,
      physicalBulk: estimateStats.hp * estimateStats.def,
      specialBulk: estimateStats.hp * estimateStats.spd,
      attackingStats: pickStats(estimateStats, attackingStats),
    },
    deltas: {
      stats: Object.keys(defaultStats()).reduce((deltas, stat) => {
        deltas[stat] = percentDelta(estimateStats[stat], realStats[stat]);
        return deltas;
      }, {}),
      physicalBulk: percentDelta(estimateStats.hp * estimateStats.def, realStats.hp * realStats.def),
      specialBulk: percentDelta(estimateStats.hp * estimateStats.spd, realStats.hp * realStats.spd),
      attackingStats: attackingStats.reduce((deltas, stat) => {
        deltas[stat] = percentDelta(estimateStats[stat], realStats[stat]);
        return deltas;
      }, {}),
    },
  } : null;
  const damageMismatches = estimateDamageEvents
    .map((estimate) => {
      const real = realDamageEvents.find((event) => (
        event.turn === estimate.turn
          && event.moveName === estimate.moveName
      ));

      if (!real || real.observedDamage === estimate.observedDamage) {
        return null;
      }

      return {
        turn: estimate.turn,
        moveName: estimate.moveName,
        estimateObserved: estimate.observedDamage,
        realObserved: real.observedDamage,
        rawDamage: real.rawDamage,
        maxHp: real.maxHp,
        line: real.line,
      };
    })
    .filter(Boolean);
  const temporaryEventChecks = scenarioName === 'temporary'
    ? ['Weather Ball', 'Terrain Pulse'].map((moveName) => {
      const realEvents = realDamageEvents.filter((event) => event.moveName === moveName);
      const estimatedEvents = estimateDamageEvents.filter((event) => event.moveName === moveName);
      const missingEstimatedEvents = realEvents.filter((real) => !estimatedEvents.some((estimate) => (
        estimate.turn === real.turn
          && estimate.observedDamage === real.observedDamage
      )));
      const realDamageValues = [...new Set(realEvents.map((event) => event.observedDamage))];

      return {
        moveName,
        realEventCount: realEvents.length,
        estimatedEventCount: estimatedEvents.length,
        realDamageValues,
        missingEstimatedEvents,
        ok: realEvents.length >= 2
          && estimatedEvents.length >= 2
          && realDamageValues.length >= 2
          && !missingEstimatedEvents.length,
      };
    })
    : [];

  const allPanels = [...document.querySelectorAll('[data-hackmons-estimate-events]')].map((node) => {
    let label = null;
    let el = node;
    for (let i = 0; i < 8 && el; i++) {
      const forme = el.querySelector?.('[class*="forme"], [class*="Forme"], [class*="speciesForme"]');
      if (forme?.textContent) { label = forme.textContent.trim(); break; }
      el = el.parentElement;
    }
    let events = [];
    try { events = JSON.parse(node.getAttribute('data-hackmons-estimate-events') || '[]'); } catch { events = []; }
    return {
      label,
      eventCount: Number(node.getAttribute('data-hackmons-event-count')) || 0,
      ignoredCount: Number(node.getAttribute('data-hackmons-ignored-count')) || 0,
      moves: events.map((event) => event.moveName),
    };
  });

  // dump the OPPONENT player's Calcdex roster (pokemon[]) so the Illusion "ghost" duplicate is
  // observable. The roster lives in redux/react state, not on window: reach it via React-fiber
  // traversal from a Calcdex panel node -- walk up the `.return` chain to the CalcdexContext.Provider
  // fiber, whose memoizedProps.value.state is the CalcdexBattleState (state.opponentKey names the
  // inferred/opponent side, state[opponentKey].pokemon[] carries speciesForme + calcdexId per mon).
  let opponentRoster = null;
  let authRoster = null;
  let opponentRosterError = null;
  let calcdexField = null;
  try {
    const anchor = document.querySelector('[data-hackmons-estimate-events]')
      || document.querySelector('[class*="Calcdex"]');
    if (!anchor) {
      opponentRosterError = 'no Calcdex anchor node found';
    } else {
      const fiberKey = Object.keys(anchor).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
      if (!fiberKey) {
        opponentRosterError = 'no react fiber key on anchor node';
      } else {
        let fiber = anchor[fiberKey];
        let calcdexState = null;
        for (let i = 0; i < 200 && fiber; i++) {
          const value = fiber.memoizedProps?.value;
          if (value?.state && value.state.opponentKey && value.state[value.state.opponentKey]?.pokemon) {
            calcdexState = value.state;
            break;
          }
          fiber = fiber.return;
        }
        if (!calcdexState) {
          opponentRosterError = 'walked fiber chain without finding CalcdexContext state';
        } else {
          const opponentKey = calcdexState.opponentKey;
          const opponentPlayer = calcdexState[opponentKey];
          opponentRoster = (opponentPlayer?.pokemon || []).map((mon) => ({
            speciesForme: mon?.speciesForme ?? null,
            calcdexId: mon?.calcdexId ?? null,
            inferenceMoves: (calcdexState.hackmonsInference?.[mon?.calcdexId]?.estimate?.matches || [])
              .map(({ turn, moveName }) => [turn, moveName]),
            // slice 8 probe: what the panel ASSERTS about a Hackmons mon whose ability/item nothing
            // has revealed. `ability`/`item` are the game-revealed values; `dirtyAbility`/`dirtyItem`
            // are the guesses (sanitizePokemon()'s first-dex-ability default, or a preset's).
            ability: mon?.ability ?? null,
            dirtyAbility: mon?.dirtyAbility ?? null,
            abilities: mon?.abilities ?? [],
            item: mon?.item ?? null,
            dirtyItem: mon?.dirtyItem ?? null,
            prevItem: mon?.prevItem ?? null,
            nature: mon?.nature ?? null,
            ivs: mon?.ivs ?? null,
            evs: mon?.evs ?? null,
            // positive evidence that the PRESET path actually ran on this mon this run -- without it
            // a clean roster proves only that presets never loaded, not that they were suppressed
            transformedForme: mon?.transformedForme ?? null,
            moves: mon?.moves ?? [],
            spreadStats: mon?.spreadStats ?? null,
            presetId: mon?.presetId ?? null,
            altAbilityCount: (mon?.altAbilities || []).length,
            altItemCount: (mon?.altItems || []).length,
            presetCount: (mon?.presets || []).length,
          }));

          authRoster = (calcdexState[calcdexState.authPlayerKey]?.pokemon || []).map((mon) => ({
            speciesForme: mon?.speciesForme ?? null,
            ability: mon?.ability ?? null,
            moves: mon?.moves ?? [],
            serverStats: mon?.serverStats ?? null,
          }));

          calcdexField = {
            weather: calcdexState.field?.weather ?? null,
            autoWeather: calcdexState.field?.autoWeather ?? null,
            dirtyWeather: calcdexState.field?.dirtyWeather ?? null,
            terrain: calcdexState.field?.terrain ?? null,
            autoTerrain: calcdexState.field?.autoTerrain ?? null,
            dirtyTerrain: calcdexState.field?.dirtyTerrain ?? null,
          };
        }
      }
    }
  } catch (error) {
    opponentRosterError = String(error?.message || error);
  }

  return {
    battleId: roomId,
    title: room?.title || null,
    turn: room?.battle?.turn || null,
    allPanels,
    opponentRoster,
    authRoster,
    opponentRosterError,
    calcdexField,
    requestType: room?.request?.requestType || null,
    stepQueueTail: stepQueue.slice(-40),
    stepQueueLength: stepQueue.length,
    damageLines: stepQueue.filter((line) => line.startsWith('|-damage|')).slice(-16),
    ended: stepQueue.some((line) => line.startsWith('|win|') || line.startsWith('|tie|')),
    estimateVisible: bodyText.includes('Estimated Spread'),
    estimateExcerpt,
    estimateDamageEvents,
    backendEventCount,
    backendMatchCount,
    backendIgnoredCount,
    backendSpeedNotes,
    backendModifiers,
    damageMismatches,
    temporaryEventChecks,
    spreadVerification,
  };
}, {
  roomId: battleId,
  realSpread: realOpponentSpread,
  realStats: realOpponentStats,
  baseStats: speciesBaseStats,
  natureMods: natureModifiers,
  scenarioName,
});

// slice 8: read the OPPONENT's currently-selected Calcdex mon straight out of the CalcdexContext
// state (same react-fiber route the roster probe uses), plus the estimate section's selection
// attributes. Used to prove what a suggestion chip click actually wrote into redux.
const readSelectedOpponentState = async (page) => page.evaluate(() => {
  const anchorNode = document.querySelector('[data-hackmons-estimate-events]')
    || document.querySelector('[class*="Calcdex"]');

  if (!anchorNode) {
    return { error: 'no Calcdex anchor node found' };
  }

  const fiberKey = Object.keys(anchorNode).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));

  if (!fiberKey) {
    return { error: 'no react fiber key on anchor node' };
  }

  let fiber = anchorNode[fiberKey];
  let calcdexState = null;

  for (let i = 0; i < 200 && fiber; i++) {
    const value = fiber.memoizedProps?.value;

    if (value?.state && value.state.opponentKey && value.state[value.state.opponentKey]?.pokemon) {
      calcdexState = value.state;
      break;
    }

    fiber = fiber.return;
  }

  if (!calcdexState) {
    return { error: 'walked fiber chain without finding CalcdexContext state' };
  }

  const player = calcdexState[calcdexState.opponentKey];
  const mon = (player?.pokemon || [])[player?.selectionIndex] || null;
  const section = document.querySelector('[data-hackmons-estimate-events]');
  const parseAttr = (name) => {
    try {
      return JSON.parse(section?.getAttribute(name) || 'null');
    } catch {
      return null;
    }
  };

  return {
    speciesForme: mon?.speciesForme ?? null,
    ability: mon?.ability ?? null,
    dirtyAbility: mon?.dirtyAbility ?? null,
    item: mon?.item ?? null,
    dirtyItem: mon?.dirtyItem ?? null,
    nature: mon?.nature ?? null,
    ivs: mon?.ivs ?? null,
    evs: mon?.evs ?? null,
    selectedModifier: section?.getAttribute('data-hackmons-selected-modifier') ?? null,
    selectedEvents: parseAttr('data-hackmons-selected-events'),
    estimateSelection: parseAttr('data-hackmons-estimate-selection'),
    estimateEvents: parseAttr('data-hackmons-estimate-events'),
    modifiers: parseAttr('data-hackmons-modifiers') || [],
    field: {
      autoWeather: calcdexState.field?.autoWeather ?? null,
      dirtyWeather: calcdexState.field?.dirtyWeather ?? null,
      autoTerrain: calcdexState.field?.autoTerrain ?? null,
      dirtyTerrain: calcdexState.field?.dirtyTerrain ?? null,
    },
  };
});

// slice 8: click every suggestion chip in turn (and then the FIRST one again, when there is more
// than one) and record the resulting Calcdex state after each click. The re-click is what proves a
// selection OVERRIDES the previous one rather than accumulating with it: state after the third
// click must be identical to state after the first.
const probeModifierChipSelections = async (page) => {
  const chipIds = await page.evaluate(() => [...document.querySelectorAll('[data-hackmons-modifier-id]')]
    .map((node) => node.getAttribute('data-hackmons-modifier-id'))
    .filter(Boolean));

  const clickOrder = chipIds.length > 1 ? [...chipIds, chipIds[0]] : [...chipIds];
  const selections = [];

  for (const chipId of clickOrder) {
    const selector = `[data-hackmons-modifier-id="${chipId}"]`;

    await page.click(selector, { force: true }).catch(() => null);

    // wait on the VALUE we are about to read, not on the node existing
    const settled = await page.waitForFunction(
      (id) => document.querySelector('[data-hackmons-estimate-events]')?.getAttribute('data-hackmons-selected-modifier') === id,
      chipId,
      { timeout: 5000 },
    ).then(() => true).catch(() => false);

    selections.push({ chipId, settled, state: await readSelectedOpponentState(page) });
  }

  return { chipIds, selections };
};

const applyVisibleEstimate = async (page) => {
  const applyButton = page.getByRole('button', { name: 'Apply' }).first();

  if (!await applyButton.isVisible().catch(() => false)) {
    return false;
  }

  await applyButton.click({ force: true });
  await page.waitForTimeout(500);

  return true;
};

const installLatencyTrace = async (page) => page.evaluate(() => {
  const root = document.documentElement;
  const trace = {
    samples: [],
    ignoredTransitions: [],
    progressTimeoutCount: 0,
    directDamageCount: 0,
    transitionIndex: null,
    pending: null,
  };

  root.setAttribute('data-showdex-hackmons-latency-trace', '');
  root.setAttribute('data-showdex-hackmons-suppress-estimate-apply', '');
  window.__showdexHackmonsLatencyTrace = trace;

  document.addEventListener('showdex-hackmons-latency-trace', ({ detail }) => {
    if (detail.stage === 'bootstrapScheduled') {
      if (detail.directDamageCount > trace.directDamageCount) {
        trace.directDamageCount = detail.directDamageCount;
        trace.pending = {
          transitionIndex: trace.transitionIndex,
          opponentCalcdexId: null,
          inputStepQueueLength: detail.stepQueueLength,
          inputEventSequence: detail.directDamageCount,
          stageTimestamps: { damageObserved: detail.time, bootstrapScheduled: detail.time },
        };
        const pending = trace.pending;
        setTimeout(() => {
          if (trace.pending !== pending) return;
          trace.progressTimeoutCount++;
          trace.ignoredTransitions.push({ ...pending, progressTimedOut: true });
          trace.pending = null;
        }, 10000);
      } else if (detail.stepQueueLength) {
        trace.ignoredTransitions.push({ stepQueueLength: detail.stepQueueLength, time: detail.time });
      }
    }

    if (trace.pending && detail.stage !== 'estimateRendered') {
      trace.pending.stageTimestamps[detail.stage] = detail.time;
      return;
    }

    if (!trace.pending || detail.stage !== 'estimateRendered' || detail.eventCount < trace.pending.inputEventSequence) {
      return;
    }

    const pending = trace.pending;
    pending.opponentCalcdexId = detail.calcdexId;
    pending.resultingEstimateEventCount = detail.eventCount;
    pending.finalPayloadSignature = detail.payloadSignature;
    pending.modifiers = detail.modifiers;
    pending.stageTimestamps.finalPayloadObserved = detail.time;
    const signature = detail.payloadSignature;

    setTimeout(() => {
      if (trace.pending !== pending || pending.finalPayloadSignature !== signature) return;
      pending.stageTimestamps.finalPayloadStable = performance.now();
      pending.stableForMs = pending.stageTimestamps.finalPayloadStable - pending.stageTimestamps.finalPayloadObserved;
      pending.totalDurationMs = pending.stageTimestamps.finalPayloadObserved - pending.stageTimestamps.damageObserved;
      pending.estimateVisible = true;
      pending.progressTimedOut = false;
      trace.samples.push(pending);
      trace.pending = null;
    }, 250);
  });
});

const setLatencyTransition = async (page, transitionIndex) => page.evaluate((index) => {
  window.__showdexHackmonsLatencyTrace.transitionIndex = index;
}, transitionIndex);

const readLatencyTrace = async (page) => page.evaluate(() => window.__showdexHackmonsLatencyTrace);

const snapshotClient = async (page) => safePageEvaluate(page, () => ({
  username: window.app?.user?.get?.('name') || window.app?.user?.attributes?.name || null,
  currentRoom: window.app?.curRoom?.id || null,
  rooms: Object.keys(window.app?.rooms || {}),
  location: window.location.href,
  bodySnippet: document.body.innerText.slice(0, 1500),
}));

const dismissPopup = async (page) => {
  const okButton = page.getByRole('button', { name: 'OK' });

  if (await okButton.isVisible().catch(() => false)) {
    await okButton.click({ force: true });
    await page.waitForTimeout(300);
  }
};

const contexts = [];

try {
  console.log('Using extension dir:', extensionDir);

  for (const label of ['a', 'b']) {
    contexts.push(await createContext(label));
  }

  const pages = await Promise.all(contexts.map((context) => createClientPage(context)));

  await Promise.all([
    chooseName(pages[0], playerNames[0]),
    chooseName(pages[1], playerNames[1]),
  ]);

  console.log('Named clients:', playerNames.join(', '));

  const existingBattleIds = [];
  existingBattleIds[0] = await resetClientState(pages[0], true);
  await pages[0].waitForTimeout(1000);
  existingBattleIds[1] = await resetClientState(pages[1], false);
  await pages[0].waitForTimeout(1000);
  await pages[1].waitForTimeout(1000);

  const seededTeams = await Promise.all([
    seedCustomTeam(pages[0], customTeamImports.a, 'Showdex Custom A'),
    seedCustomTeam(pages[1], customTeamImports.b, 'Showdex Custom B'),
  ]);

  console.log('Seeded custom teams:');
  console.log(JSON.stringify(seededTeams, null, 2));

  await Promise.all([
    useTeamForNextBattle(pages[0], 'Showdex Custom A'),
    useTeamForNextBattle(pages[1], 'Showdex Custom B'),
  ]);

  // VIEW_AS_P2=1: page 1 challenges, so page 0 (the viewer whose Calcdex is read) is p2 -- the challenger is p1
  const challenger = process.env.VIEW_AS_P2 ? 1 : 0;
  const challenged = 1 - challenger;

  await pages[challenger].evaluate(
    ({ opponent, format }) => window.app.send(`/challenge ${opponent}, ${format}`),
    { opponent: playerNames[challenged], format: scenario.formatSuffix ? `${formatId} ${scenario.formatSuffix}` : formatId },
  );

  let battleIds = await Promise.all(pages.map((page) => waitForAnyBattleRoom(page)));

  if (!battleIds[0] || !battleIds[1]) {
    try {
      const acceptButton = pages[challenged].locator('button').filter({ hasText: /^Accept$/ }).last();
      await acceptButton.waitFor({ timeout: 10000 });
      await useTeamForNextBattle(pages[challenged], challenged ? 'Showdex Custom B' : 'Showdex Custom A');
      await acceptButton.click({ force: true });
    } catch (error) {
      battleIds = await Promise.all(pages.map((page) => waitForAnyBattleRoom(page, 3000)));

      if (!battleIds[0] || !battleIds[1]) {
        console.log('Challenge wait failed. Client snapshots:');
        console.log(JSON.stringify({
          challenger: await snapshotClient(pages[0]),
          challenged: await snapshotClient(pages[1]),
        }, null, 2));

        throw error;
      }
    }

    battleIds = await Promise.all(pages.map((page, index) => waitForBattleRoom(page, existingBattleIds[index])));
  }

  await Promise.all(pages.map((page, index) => focusBattleRoom(page, battleIds[index])));

  // TRACE_SYNC=1: record every sync stage on the viewer's page (no apply suppression), printed after
  // each planned turn -- to see when (and on how much of the log) the inference actually ran
  if (process.env.TRACE_SYNC) {
    await pages[0].evaluate(() => {
      document.documentElement.setAttribute('data-showdex-hackmons-latency-trace', '');
      window.__showdexSyncTrace = [];
      document.addEventListener('showdex-hackmons-latency-trace', ({ detail }) => {
        window.__showdexSyncTrace.push([Math.round(detail.time), detail.stage, detail.stepQueueLength ?? '', detail.eventCount ?? '', detail.directDamageCount ?? '']);
      });
    });
  }

  if (scenario.suppressEstimateApply) {
    await installLatencyTrace(pages[0]);
    await pages[1].evaluate(() => document.documentElement.setAttribute('data-showdex-hackmons-suppress-estimate-apply', ''));
  }

  // slice 8: suppress ONLY the first-load auto-apply (no latency trace), so the probe measures the
  // panel's DEFAULT state rather than the post-apply one. applyEstimate() already nulls
  // dirtyAbility/dirtyItem, which masks the defaults defect on whichever mon happens to have been
  // auto-applied -- measured 2026-08-23: Tyranitar (auto-applied) read clean while Tapu Koko (not)
  // carried a fabricated Electric Surge + Choice Specs in the same run.
  if (scenario.suppressEstimateAutoApply) {
    await Promise.all(pages.map((page) => page.evaluate(() => (
      document.documentElement.setAttribute('data-showdex-hackmons-suppress-estimate-apply', '')
    ))));
  }

  console.log('Battle rooms:', battleIds);

  // resolve team preview for both sides directly -- the planned-turn loop below (which normally sends
  // this choice) hasn't started yet, and nothing else will ever leave team preview on its own.
  // Scenarios that remove Team Preview (scenario.skipTeamPreview) have no teampreview request at all,
  // so both the wait and the submit are skipped -- otherwise the wait would block for its full timeout.
  if (!scenario.skipTeamPreview) {
    await Promise.all(pages.map((page, index) => waitForRequestPresent(page, battleIds[index])));
    await Promise.all(pages.map((page, index) => submitTeamPreview(page, battleIds[index])));
  }

  // captured right as turn 1 begins (after team preview resolves, before any planned move is
  // submitted) -- this is the "battle just started, zero events observed" moment the blank
  // neutral-prior estimate should already be visible for. Team preview itself is too early: Calcdex's
  // per-Pokemon battle UI isn't mounted until the battle proper begins, so waiting is expected there
  await waitForMoveRequest(pages[0], battleIds[0]).catch(() => null);
  // the switch-ins still play out after the move request arrives; the Calcdex syncs at the end
  await waitForQueueEnd(pages[0], battleIds[0]);
  await pages[0].waitForTimeout(1000);
  const initialSnapshot = await snapshotBattle(pages[0], battleIds[0]);

  console.log('Initial snapshot (before any planned turn):');
  console.log(JSON.stringify(initialSnapshot, null, 2));

  const appliedEstimates = new Set();
  const snapshots = [];

  for (let turnIndex = 0; turnIndex < plannedTurns.length; turnIndex++) {
    const plan = plannedTurns[turnIndex];
    await Promise.all(pages.map((page, index) => focusBattleRoom(page, battleIds[index])));
    const previousStepQueueLength = await pages[0].evaluate((roomId) => (
      window.app?.rooms?.[roomId]?.battle?.stepQueue?.length || 0
    ), battleIds[0]);

    // request briefly goes missing during phase transitions (e.g. right after the previous turn's
    // switch/faint resolves) -- wait for it to be back before submitting the next planned choice,
    // rather than racing it and crashing with requestType=undefined
    await Promise.all(pages.map((page, index) => waitForRequestPresent(page, battleIds[index])));

    if (scenarioName === 'latency') {
      await setLatencyTransition(pages[0], turnIndex + 1);
    }

    const actions = await Promise.all([
      choosePlannedAction(pages[0], plan.a),
      choosePlannedAction(pages[1], plan.b),
    ]);

    console.log(`Submitted planned turn ${turnIndex + 1}:`);
    console.log(JSON.stringify({
      turn: turnIndex + 1,
      plan,
      actions,
    }, null, 2));

    if (actions.some((action) => action?.action?.startsWith('switch:'))) {
      await waitForSwitchResolved(pages[0], battleIds[0]);
    }

    if (turnIndex > 0) {
      await waitForBattleProgress(pages[0], battleIds[0], previousStepQueueLength).catch((error) => {
        console.log(`Progress wait timed out after submitting planned turn ${turnIndex + 1}:`, error?.message || error);
      });
    }

    await waitForBattleProgress(pages[0], battleIds[0], previousStepQueueLength).catch(() => null);
    await waitForQueueEnd(pages[0], battleIds[0]);
    // the queue-end sync, then React's render
    await pages[0].waitForTimeout(1000);

    const snapshot = await snapshotBattle(pages[0], battleIds[0]);
    snapshots.push(snapshot);

    console.log(`After planned turn ${turnIndex + 1}:`);
    console.log(JSON.stringify(snapshot, null, 2));

    if (process.env.TRACE_SYNC) {
      console.log(`syncTrace after turn ${turnIndex + 1}: ${JSON.stringify(await pages[0].evaluate((id) => {
        const battle = window.app?.rooms?.[id]?.battle;

        return {
          now: Math.round(performance.now()),
          atQueueEnd: battle?.atQueueEnd,
          stepQueueLength: battle?.stepQueue?.length,
          currentStep: battle?.currentStep,
          trace: window.__showdexSyncTrace.splice(0),
        };
      }, battleIds[0]))}`);
    }

    if (!scenario.suppressEstimateApply && snapshot.estimateVisible && snapshot.estimateExcerpt && !appliedEstimates.has(snapshot.estimateExcerpt)) {
      const applied = await applyVisibleEstimate(pages[0]);

      if (applied) {
        appliedEstimates.add(snapshot.estimateExcerpt);

        const appliedSnapshot = await snapshotBattle(pages[0], battleIds[0]);
        snapshots.push(appliedSnapshot);

        console.log(`After applying estimate on turn ${turnIndex + 1}:`);
        console.log(JSON.stringify(appliedSnapshot, null, 2));
      }
    }

    if (scenario.reloadAfterTurn === turnIndex) {
      console.log(`Reloading ${playerNames[0]} and rejoining the battle after planned turn ${turnIndex + 1}...`);
      await reloadAndRejoinBattle(pages[0], playerNames[0], battleIds[0]);

      // best-effort attempt to catch the transient window: this snapshot is taken as soon as the
      // rejoined room has a populated stepQueue, which may be BEFORE Showdown re-sends the `|request|`
      // that repopulates the auth player's roster -- exactly when a switched-out attacker lookup can
      // fail. It's timing-dependent, so a clean result here doesn't prove the bug is absent
      const postReloadSnapshot = await snapshotBattle(pages[0], battleIds[0]);
      snapshots.push(postReloadSnapshot);

      console.log(`Snapshot immediately after reload (after planned turn ${turnIndex + 1}):`);
      console.log(JSON.stringify(postReloadSnapshot, null, 2));

      // now let the client fully restore (wait for the move request to come back), then submit one
      // more harmless turn (Blissey Recover / Mew Recover) to force a fresh inference sync tick with
      // the now-complete roster. This is the reliable check: after this, Mew's Waterfall events must
      // resolve without an attacker-lookup failure (i.e. the fix's "don't cache a tainted result"
      // let it self-heal). Submitting a move without waiting for the request is what previously
      // crashed with requestType=undefined, so gate on the request being present first
      await pages[0].waitForFunction(
        (roomId) => !!(window.app?.rooms?.[roomId]?.request),
        battleIds[0],
        { timeout: 20000 },
      ).catch(() => null);
      await pages[0].waitForTimeout(1000);

      const resyncPrevLength = await pages[0].evaluate((roomId) => (
        window.app?.rooms?.[roomId]?.battle?.stepQueue?.length || 0
      ), battleIds[0]);
      const resyncActions = await Promise.all([
        choosePlannedAction(pages[0], 'Recover'),
        choosePlannedAction(pages[1], 'Recover'),
      ]);

      console.log('Post-reload re-sync turn actions:');
      console.log(JSON.stringify(resyncActions, null, 2));

      await waitForBattleProgress(pages[0], battleIds[0], resyncPrevLength).catch(() => null);
      await pages[0].waitForTimeout(500);

      const healedSnapshot = await snapshotBattle(pages[0], battleIds[0]);
      snapshots.push(healedSnapshot);

      console.log('Snapshot after post-reload re-sync (self-heal / correctness check):');
      console.log(JSON.stringify(healedSnapshot, null, 2));

      // the reload IS the end of this scenario -- don't fall through to more scripted move turns
      // (Vaporeon is now benched; there are no further planned turns that make sense)
      break;
    }

    if ((snapshots.at(-1) || snapshot).ended) {
      console.log(`Battle ended after planned turn ${turnIndex + 1}; stopping planned move loop.`);
      break;
    }
  }

  await pages[0].waitForTimeout(1000);
  const finalSnapshot = await snapshotBattle(pages[0], battleIds[0]);

  console.log('Final custom Hackmons debug snapshot:');
  console.log(JSON.stringify(finalSnapshot, null, 2));

  if (scenarioName === 'latency') {
    const latencyTrace = await readLatencyTrace(pages[0]);
    console.log(`eventToEstimateLatencyRun ${JSON.stringify({
      samples: latencyTrace.samples,
      ignoredTransitions: latencyTrace.ignoredTransitions,
      progressTimeoutCount: latencyTrace.progressTimeoutCount,
      finalSnapshot: {
        estimateVisible: finalSnapshot.estimateVisible,
        modifiers: finalSnapshot.backendModifiers,
        damageMismatches: finalSnapshot.damageMismatches,
      },
    })}`);
  }

  if (scenarioName === 'hackmonsdefaults') {
    // Slice 8 D-clauses. Neither opponent mon ever reveals an ability (Illuminate has no onStart
    // message) or an item (they hold none), so every value below must stay empty -- while their
    // first dex ability is a field setter, which is exactly what the old first-dex-ability default
    // would have written in.
    // D5 needs POSITIVE evidence that the preset path -- the second source of a fabricated
    // ability/item -- actually executed this run. Preset application is async (it waits on the
    // preset API + a usage nonce), so a roster that reads clean immediately after the last turn may
    // simply mean presets never arrived. Poll until at least one opponent mon carries a presetId.
    let defaultsSnapshot = finalSnapshot;

    for (let attempt = 0; attempt < 15; attempt++) {
      if ((defaultsSnapshot.opponentRoster || []).some((mon) => !!mon.presetId)) {
        break;
      }

      await pages[0].waitForTimeout(1000);
      defaultsSnapshot = await snapshotBattle(pages[0], battleIds[0]);
    }

    const roster = defaultsSnapshot.opponentRoster || [];
    const field = defaultsSnapshot.calcdexField || {};
    const failures = [];

    if (defaultsSnapshot.opponentRosterError) {
      failures.push(`opponentRoster probe failed: ${defaultsSnapshot.opponentRosterError}`);
    }

    // D5 -- the preset path ran. Without this the whole gate can pass because presets never loaded,
    // which would leave applyPreset()'s ability/item guess completely unexercised.
    if (!roster.some((mon) => !!mon.presetId)) {
      failures.push(`D5 no opponent mon carries a presetId after 15s -- preset application never ran, so this run cannot certify it was suppressed (roster: ${JSON.stringify(roster.map((mon) => ({ forme: mon.speciesForme, presetId: mon.presetId, presetCount: mon.presetCount })))})`);
    }

    // D6 -- the option lists the dropdowns render are NOT how D1 was made to pass: a mon that had a
    // preset applied must still carry that preset's ability/item alternatives.
    roster.filter((mon) => !!mon.presetId).forEach((mon) => {
      if (!mon.altAbilityCount) {
        failures.push(`D6 ${mon.speciesForme}: presetId set but altAbilities is empty (option list was cleared instead of the guess suppressed)`);
      }
    });

    if (roster.length !== 2) {
      failures.push(`expected 2 opponent mons in the Calcdex roster, got ${roster.length}`);
    }

    roster.forEach((mon) => {
      const label = mon.speciesForme || '(unknown)';

      if (mon.ability) {
        failures.push(`D1 ${label}: ability = ${mon.ability} (nothing revealed one; expected empty)`);
      }

      if (mon.dirtyAbility) {
        failures.push(`D1 ${label}: dirtyAbility = ${mon.dirtyAbility} (expected empty in a Hackmons format)`);
      }

      if (mon.item) {
        failures.push(`D1 ${label}: item = ${mon.item} (holds none; expected empty)`);
      }

      if (mon.dirtyItem) {
        failures.push(`D1 ${label}: dirtyItem = ${mon.dirtyItem} (expected empty in a Hackmons format)`);
      }
    });

    // D2 -- the probe is capable of catching the defect: both species must still publish their real
    // dex ability list (first entry = the field setter), so a blanked-out `abilities` can't pass D1
    const firstAbilities = roster.map((mon) => (mon.abilities || [])[0] || null);

    if (!firstAbilities.includes('Sand Stream') || !firstAbilities.includes('Electric Surge')) {
      failures.push(`D2 first dex abilities = ${JSON.stringify(firstAbilities)} (expected Sand Stream + Electric Surge)`);
    }

    // D3 -- no field effect may be derived from an ability nothing revealed
    ['weather', 'autoWeather', 'dirtyWeather', 'terrain', 'autoTerrain', 'dirtyTerrain'].forEach((key) => {
      if (field[key]) {
        failures.push(`D3 field.${key} = ${field[key]} (expected empty; no weather/terrain was ever set in-battle)`);
      }
    });

    // D4 -- the damage model itself is unaffected
    if ((defaultsSnapshot.damageMismatches || []).length) {
      failures.push(`D4 damageMismatches = ${JSON.stringify(defaultsSnapshot.damageMismatches)}`);
    }

    console.log(`hackmonsDefaultsCheck ${JSON.stringify({ ok: !failures.length, failures, roster, field }, null, 2)}`);

    if (failures.length) {
      throw new Error(`Hackmons defaults checks failed:\n${failures.join('\n')}`);
    }
  }

  if (scenario.probeModifierChips) {
    // Slice 8 S-clauses. Click every suggestion chip and prove the Calcdex state it writes is
    // WHOLLY that chip's hypothesis: its own slot set to the class representative, the other slot
    // cleared, the spread exactly the chip's own candidateSpread, and the debug rows switched to
    // that hypothesis's own per-event matches.
    const chipProbe = await probeModifierChipSelections(pages[0]);
    const failures = [];
    const statKeys = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'];

    console.log(`modifierChipProbe ${JSON.stringify(chipProbe, null, 2)}`);

    if (!chipProbe.chipIds.length) {
      failures.push('S1 no [data-hackmons-modifier-id] suggestion chips rendered');
    }

    chipProbe.selections.forEach(({ chipId, settled, state }, index) => {
      const at = `S2 click ${index + 1} (${chipId})`;

      if (!settled) {
        failures.push(`${at}: data-hackmons-selected-modifier never became "${chipId}"`);
      }

      const chip = (state.modifiers || []).find((entry) => entry?.modifier?.id === chipId);

      if (!chip) {
        failures.push(`${at}: chip id absent from data-hackmons-modifiers`);
        return;
      }

      // the chip publishes the COMPLETE slot state its spread was fitted under; the panel must end
      // up in exactly that state -- both slots, not just the chip's own one
      const selection = chip.selection;

      if (!selection || typeof selection !== 'object') {
        failures.push(`${at}: chip published no selection {dirtyAbility, dirtyItem}`);
      } else {
        const ownSlot = chip.modifier.slot === 'ability' ? 'dirtyAbility' : 'dirtyItem';

        if (selection[ownSlot] !== chip.modifier.representative) {
          failures.push(`${at}: selection.${ownSlot} = ${selection[ownSlot]} (expected the class representative ${chip.modifier.representative})`);
        }

        if ((state.dirtyAbility ?? null) !== (selection.dirtyAbility ?? null)) {
          failures.push(`${at}: dirtyAbility = ${state.dirtyAbility} (expected ${selection.dirtyAbility})`);
        }

        if ((state.dirtyItem ?? null) !== (selection.dirtyItem ?? null)) {
          failures.push(`${at}: dirtyItem = ${state.dirtyItem} (expected ${selection.dirtyItem})`);
        }
      }

      // R5 payload guard: the DOM attribute (and the latency trace built from the same array) must
      // NOT carry per-hypothesis matches -- that grows O(hypotheses x events) on every render
      if ('candidateMatches' in chip) {
        failures.push(`${at}: data-hackmons-modifiers carries candidateMatches (expected it stripped from the DOM projection)`);
      }

      if (!chip.candidateSpread) {
        failures.push(`${at}: chip published no candidateSpread`);
      } else {
        if (state.nature !== chip.candidateSpread.nature) {
          failures.push(`${at}: nature = ${state.nature} (expected ${chip.candidateSpread.nature})`);
        }

        statKeys.forEach((stat) => {
          if (state.ivs?.[stat] !== chip.candidateSpread.ivs?.[stat]) {
            failures.push(`${at}: ivs.${stat} = ${state.ivs?.[stat]} (expected ${chip.candidateSpread.ivs?.[stat]})`);
          }

          if (state.evs?.[stat] !== chip.candidateSpread.evs?.[stat]) {
            failures.push(`${at}: evs.${stat} = ${state.evs?.[stat]} (expected ${chip.candidateSpread.evs?.[stat]})`);
          }
        });
      }

      if (!Array.isArray(state.selectedEvents) || !state.selectedEvents.length) {
        failures.push(`${at}: data-hackmons-selected-events = ${JSON.stringify(state.selectedEvents)} (expected this hypothesis's own per-event matches)`);
      }
    });

    // S3 -- reported when a run happens to render more than one chip (an adopted modifier renders
    // exactly one, so this is not a standing clause): re-clicking the first chip must restore its
    // own state byte-for-byte, i.e. selecting is an override, not an accumulation.
    const selectionKey = (state) => JSON.stringify({
      dirtyAbility: state.dirtyAbility ?? null,
      dirtyItem: state.dirtyItem ?? null,
      nature: state.nature ?? null,
      ivs: state.ivs ?? null,
      evs: state.evs ?? null,
      selectedEvents: state.selectedEvents ?? null,
    });

    if (chipProbe.chipIds.length > 1) {
      const first = selectionKey(chipProbe.selections[0].state);
      const last = selectionKey(chipProbe.selections[chipProbe.selections.length - 1].state);

      if (first !== last) {
        failures.push(`S3 re-clicking the first chip did not restore its own state\nfirst: ${first}\nlast:  ${last}`);
      }
    }

    // S5 -- DECISIVE for "the debug lines show THIS hypothesis's damage consistency" (clause
    // CORRECTED 2026-08-24). Every UNADOPTED chip must render rows that differ from the published
    // estimate's rows: an unadopted hypothesis exists precisely because the published neutral fit
    // could NOT explain the observation, so a panel that keeps rendering `estimate.matches` is
    // caught with certainty. (The clause first frozen here compared two chips against EACH OTHER on
    // the grounds that different multipliers imply different modelled ranges -- arithmetically
    // false: modelled damage depends on the effective attack stat, so two hypotheses explaining one
    // observation converge on the same effective value from different raw spreads. Measured
    // offline: Huge Power fits raw Atk 207 x2 = 414 and Choice Band fits raw 276 x1.5 = 414, giving
    // both the identical range [106,125]. An ADOPTED chip's rows legitimately DO equal the
    // published ones, because the published spread IS that modifier's own fit.)
    chipProbe.selections.forEach(({ chipId, state }, index) => {
      const chip = (state.modifiers || []).find((entry) => entry?.modifier?.id === chipId);

      if (!chip || chip.adopted) {
        return;
      }

      if (JSON.stringify(state.selectedEvents) === JSON.stringify(state.estimateEvents)) {
        failures.push(`S5 click ${index + 1} (${chipId}, unadopted): debug rows are byte-identical to the published estimate's rows (expected this hypothesis's own matches)`);
      }
    });

    console.log(`modifierChipDiscrimination ${JSON.stringify({
      chipIds: chipProbe.chipIds,
      unadoptedChips: chipProbe.selections
        .map(({ chipId, state }) => ((state.modifiers || []).find((entry) => entry?.modifier?.id === chipId)?.adopted === false ? chipId : null))
        .filter(Boolean),
    })}`);

    // S4 -- pressing Apply returns the panel to the neutral published estimate: the selection is
    // cleared and both hypothesis slots are blank again. Discriminating because the chip clicks
    // above have just set one of them.
    if (chipProbe.chipIds.length) {
      const applied = await applyVisibleEstimate(pages[0]);

      if (!applied) {
        failures.push('S4 Apply button was not visible after selecting a suggestion');
      } else {
        await pages[0].waitForTimeout(500);

        const afterApply = await readSelectedOpponentState(pages[0]);

        console.log(`modifierChipAfterApply ${JSON.stringify(afterApply, null, 2)}`);

        if (afterApply.selectedModifier) {
          failures.push(`S4 data-hackmons-selected-modifier = ${afterApply.selectedModifier} after Apply (expected cleared)`);
        }

        // Apply must leave the panel in the slot state the PUBLISHED spread was fitted under -- which
        // is both slots empty when nothing was adopted, but the adopted modifier's own slot when one
        // WAS adopted (the published `best` is that modifier's candidate). Blanking both slots there
        // would apply a Huge-Power-fitted spread with no Huge Power.
        const published = afterApply.estimateSelection;

        if (!published || typeof published !== 'object') {
          failures.push(`S4 data-hackmons-estimate-selection = ${JSON.stringify(published)} (expected {dirtyAbility, dirtyItem})`);
        } else {
          if ((afterApply.dirtyAbility ?? null) !== (published.dirtyAbility ?? null)) {
            failures.push(`S4 dirtyAbility = ${afterApply.dirtyAbility} after Apply (expected ${published.dirtyAbility})`);
          }

          if ((afterApply.dirtyItem ?? null) !== (published.dirtyItem ?? null)) {
            failures.push(`S4 dirtyItem = ${afterApply.dirtyItem} after Apply (expected ${published.dirtyItem})`);
          }
        }

        // with no chip selected the debug rows are the published estimate's again
        if (JSON.stringify(afterApply.selectedEvents) !== JSON.stringify(afterApply.estimateEvents)) {
          failures.push('S4 data-hackmons-selected-events != data-hackmons-estimate-events after Apply (expected the debug rows back on the published estimate)');
        }
      }
    }

    console.log(`modifierChipCheck ${JSON.stringify({ ok: !failures.length, chipCount: chipProbe.chipIds.length, failures }, null, 2)}`);

    if (failures.length) {
      throw new Error(`Modifier chip selection checks failed:\n${failures.join('\n')}`);
    }
  }

  if (scenarioName === 'temporary') {
    const failedChecks = finalSnapshot.temporaryEventChecks.filter((check) => !check.ok);

    if (failedChecks.length) {
      throw new Error(`Temporary state repeated-move checks failed: ${JSON.stringify(failedChecks, null, 2)}`);
    }
  }

  if (scenarioName === 'sandstormspeed') {
    const expected = 'Outsped Vaporeon (Spe ≥ 166) via Sandstorm';

    const { backendSpeedNotes, backendMatchCount, backendIgnoredCount } = finalSnapshot;

    if (!backendSpeedNotes.includes(expected) || backendMatchCount || backendIgnoredCount) {
      throw new Error(`Unexpected Sandstorm evidence: ${JSON.stringify({ backendSpeedNotes, backendMatchCount, backendIgnoredCount })}`);
    }
  }

  // private ledger build only (`BAYESDEX_LEDGER=true pnpm build:chrome`): press Flag in the real UI and
  // read back what reached localStorage
  if (process.env.LEDGER_CHECK) {
    const page = pages[0];

    // the page guard already auto-accepts dialogs (with no text), so answer the prompt in the page itself
    await page.evaluate(() => { window.prompt = () => 'e2e flag note'; });
    await page.getByRole('button', { name: 'Flag', exact: true }).first().click();
    await page.waitForTimeout(500);

    const stored = await page.evaluate(() => JSON.parse(window.localStorage.getItem('bayesdex-ledger-v1') || 'null'));
    const battles = Object.values(stored?.battles || {});

    console.log('Ledger check:');
    console.log(JSON.stringify(battles.map((battle) => ({
      battleId: battle.battleId,
      format: battle.format,
      logLines: battle.stepQueue.length,
      entries: battle.entries.map(({ key, kind, note, resolvedAt }) => ({ key, kind, note, resolvedAt })),
    })), null, 2));

    if (!battles.some((battle) => battle.stepQueue.length > 10 && battle.entries.some((entry) => entry.kind === 'manual' && entry.note === 'e2e flag note'))) {
      throw new Error('The ledger holds no manual flag with the battle log attached.');
    }
  }

  if (scenarioName === 'transformtheirs') {
    const mew = (finalSnapshot.opponentRoster || []).find((mon) => mon.speciesForme === 'Mew');
    const observed = { moves: [...(mew?.moves || [])].sort(), ability: mew?.ability };
    const expected = { moves: ['Ice Beam', 'Recover', 'Scald', 'Toxic'], ability: 'Magic Bounce' };

    console.log('Transform theirs check:');
    console.log(JSON.stringify({ observed, expected }, null, 2));

    if (JSON.stringify(observed) !== JSON.stringify(expected)) {
      throw new Error('The opponent Mew we copied does not list the moves and ability our transformed mon now has.');
    }
  }

  if (scenarioName === 'transformcopy') {
    const copier = (finalSnapshot.opponentRoster || []).find((mon) => mon.transformedForme);
    const own = (finalSnapshot.authRoster || []).find((mon) => mon.speciesForme === 'Vaporeon');
    const statsOf = (stats) => ['atk', 'def', 'spa', 'spd', 'spe'].map((stat) => stats?.[stat]);
    const observed = {
      transformedForme: copier?.transformedForme,
      moves: [...(copier?.moves || [])].sort(),
      ability: copier?.ability,
      stats: statsOf(copier?.spreadStats),
    };
    const expected = {
      transformedForme: 'Vaporeon',
      moves: [...(own?.moves || [])].sort(),
      ability: own?.ability,
      stats: statsOf(own?.serverStats),
    };

    console.log('Transform copy check:');
    console.log(JSON.stringify({ observed, expected }, null, 2));

    if (!copier || !own || expected.moves.length !== 4 || !expected.stats.every(Number.isFinite)
      || JSON.stringify(observed) !== JSON.stringify(expected)) {
      throw new Error('The opponent mon that transformed into ours does not carry our mon\'s moves, ability and stats.');
    }
  }

  if (scenarioName === 'illusion') {
    const roster = finalSnapshot.opponentRoster || [];
    const evidence = roster.map(({ speciesForme, inferenceMoves }) => [speciesForme, inferenceMoves])
      .sort(([first], [second]) => first.localeCompare(second));
    const expected = [['Mew', [[3, 'Water Gun']]], ['Zoroark', [[1, 'Night Slash'], [5, 'Scald']]]];

    console.log('Illusion attribution check:');
    console.log(JSON.stringify(evidence, null, 2));

    if (finalSnapshot.opponentRosterError || JSON.stringify(evidence) !== JSON.stringify(expected)) {
      throw new Error(`Unexpected Illusion attribution: ${finalSnapshot.opponentRosterError || JSON.stringify(evidence)}`);
    }
  }
} finally {
  await Promise.all(contexts.map((context) => context.close().catch(() => null)));
  // profiles are per run (runId), so without this every run left two Chrome profiles behind in .tmp
  Object.values(profileDirs).forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
}
