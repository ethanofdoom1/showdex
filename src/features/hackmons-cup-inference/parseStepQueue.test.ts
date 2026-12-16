import {
  describe, expect, it, vi,
} from 'vitest';
import { parseHackmonsInferenceEvents } from './parseStepQueue';

describe('parseHackmonsInferenceEvents()', () => {
  it('ignores Shed Tail self-damage while preserving the user HP for later hits', () => {
    const { events, ignoredEventCount } = parseHackmonsInferenceEvents([
      '|switch|p1a: Basculegion|Basculegion, L50|100/100',
      '|switch|p2a: Gengar|Gengar, L50|100/100',
      '|turn|1',
      '|move|p1a: Basculegion|Shed Tail',
      '|-damage|p1a: Basculegion|50/100',
      '|-start|p1a: Basculegion|Substitute',
      '|move|p2a: Gengar|Shadow Ball',
      '|-damage|p1a: Basculegion|25/100',
    ], 'shed-tail-self-damage');

    const damageEvents = events.filter((event) => event.eventType !== 'speed');

    expect(ignoredEventCount).toBe(0);
    expect(damageEvents).toHaveLength(1);
    expect(damageEvents[0]).toMatchObject({
      moveName: 'Shadow Ball',
      attackerName: 'Gengar',
      defenderName: 'Basculegion',
      startHp: 50,
      endHp: 25,
      damage: 25,
    });
  });

  it('drops fixed-damage hits from inference but still tracks their HP and Rage Fist hits', () => {
    const { events, ignoredEventCount } = parseHackmonsInferenceEvents([
      '|switch|p1a: Annihilape|Annihilape, L50|100/100',
      '|switch|p2a: Gengar|Gengar, L50|100/100',
      '|turn|1',
      '|move|p2a: Gengar|Seismic Toss|p1a: Annihilape',
      '|-damage|p1a: Annihilape|70/100',
      '|move|p1a: Annihilape|Super Fang|p2a: Gengar',
      '|-damage|p2a: Gengar|50/100',
      '|turn|2',
      '|move|p2a: Gengar|Shadow Ball|p1a: Annihilape',
      '|-supereffective|p1a: Annihilape',
      '|-damage|p1a: Annihilape|40/100',
      '|move|p1a: Annihilape|Rage Fist|p2a: Gengar',
      '|-supereffective|p2a: Gengar',
      '|-damage|p2a: Gengar|10/100',
    ], 'fixed-damage');

    const damageEvents = events.filter((event) => event.eventType !== 'speed');

    expect(ignoredEventCount).toBe(2);
    expect(damageEvents.map((event) => event.moveName)).toEqual(['Shadow Ball', 'Rage Fist']);
    expect(damageEvents[0]).toMatchObject({ startHp: 70, endHp: 40, effectiveness: 'super' });
    expect(damageEvents[1]).toMatchObject({ startHp: 50, endHp: 10, attackerHitCounter: 2 });
  });

  it('records no effectiveness for typeless Struggle, and neutral for an unmarked typed hit', () => {
    const { events } = parseHackmonsInferenceEvents([
      '|switch|p1a: Skarmory|Skarmory, L50|100/100',
      '|switch|p2a: Blissey|Blissey, L50|100/100',
      '|turn|1',
      '|move|p2a: Blissey|Struggle|p1a: Skarmory',
      '|-damage|p1a: Skarmory|90/100',
      '|turn|2',
      '|move|p2a: Blissey|Body Slam|p1a: Skarmory',
      '|-resisted|p1a: Skarmory',
      '|-damage|p1a: Skarmory|85/100',
      '|turn|3',
      '|move|p2a: Blissey|Flamethrower|p1a: Skarmory',
      '|-damage|p1a: Skarmory|70/100',
    ], 'struggle-typeless');

    const damageEvents = events.filter((event) => event.eventType !== 'speed');

    expect(damageEvents.map((event) => [event.moveName, event.effectiveness])).toEqual([
      ['Struggle', undefined],
      ['Body Slam', 'resisted'],
      ['Flamethrower', 'neutral'],
    ]);
  });

  it('marks a Roosting defender for the rest of that turn only', () => {
    const { events } = parseHackmonsInferenceEvents([
      '|switch|p1a: Skarmory|Skarmory, L50|100/100',
      '|switch|p2a: Garchomp|Garchomp, L50|100/100',
      '|turn|1',
      '|move|p1a: Skarmory|Roost|p1a: Skarmory',
      '|-singleturn|p1a: Skarmory|move: Roost',
      '|move|p2a: Garchomp|Earthquake|p1a: Skarmory',
      '|-damage|p1a: Skarmory|80/100',
      '|upkeep',
      '|turn|2',
      '|move|p2a: Garchomp|Fire Fang|p1a: Skarmory',
      '|-supereffective|p1a: Skarmory',
      '|-damage|p1a: Skarmory|50/100',
    ], 'roost');

    const damageEvents = events.filter((event) => event.eventType !== 'speed');

    expect(damageEvents.map((event) => [event.moveName, !!event.defenderSnapshot?.roosted])).toEqual([
      ['Earthquake', true],
      ['Fire Fang', false],
    ]);
  });

  it('keeps hits between a transformed mon and the mon it copied, and drops any other until it switches out', () => {
    // reported: Transform into Gothitelle, tera Poison, switch out and back, Transform into Decidueye-Hisui
    const { events, ignoredEventCount } = parseHackmonsInferenceEvents([
      '|switch|p1a: Mew|Mew|100/100',
      '|switch|p2a: Gothitelle|Gothitelle, F|100/100',
      '|turn|1',
      '|move|p2a: Gothitelle|Calm Mind|p2a: Gothitelle',
      '|-boost|p2a: Gothitelle|spa|1',
      '|-boost|p2a: Gothitelle|spd|1',
      '|move|p1a: Mew|Transform|p2a: Gothitelle',
      '|-transform|p1a: Mew|p2a: Gothitelle',
      '|turn|2',
      '|move|p2a: Gothitelle|Psychic|p1a: Mew',
      '|-damage|p1a: Mew|90/100',
      '|turn|3',
      '|-terastallize|p1a: Mew|Poison',
      '|move|p1a: Mew|Calm Mind|p1a: Mew',
      '|move|p2a: Gothitelle|Calm Mind|p2a: Gothitelle',
      '|turn|4',
      '|switch|p1a: Vaporeon|Vaporeon|100/100',
      '|switch|p2a: Decidueye|Decidueye-Hisui, M|100/100',
      '|turn|5',
      '|switch|p1a: Mew|Mew, tera:Poison|90/100',
      '|move|p2a: Decidueye|Leaf Blade|p1a: Mew',
      '|-damage|p1a: Mew|70/100',
      '|turn|6',
      '|move|p1a: Mew|Transform|p2a: Decidueye',
      '|-transform|p1a: Mew|p2a: Decidueye',
      '|move|p2a: Decidueye|Spark|p1a: Mew',
      '|-damage|p1a: Mew|50/100',
      '|turn|7',
      '|move|p1a: Mew|Spark|p2a: Decidueye',
      '|-resisted|p2a: Decidueye',
      '|-damage|p2a: Decidueye|80/100',
      '|move|p2a: Decidueye|Spark|p1a: Mew',
      '|-damage|p1a: Mew|30/100',
      '|turn|8',
      '|switch|p2a: Gothitelle|Gothitelle, F|100/100',
      '|move|p2a: Gothitelle|Psychic|p1a: Mew',
      '|-damage|p1a: Mew|20/100',
    ], 'transformed');

    const damageEvents = events.filter((event) => event.eventType !== 'speed');
    const speedEvents = events.filter((event) => event.eventType === 'speed');

    expect(damageEvents.map((event) => [
      event.turn,
      event.moveName,
      event.attackerSnapshot?.transformedInto || null,
      event.defenderSnapshot?.transformedInto || null,
    ])).toEqual([
      [2, 'Psychic', null, 'p2agothitelle'],
      [5, 'Leaf Blade', null, null],
      [6, 'Spark', null, 'p2adecidueye'],
      [7, 'Spark', 'p2adecidueye', null],
      [7, 'Spark', null, 'p2adecidueye'],
    ]);
    // Transform copied Gothitelle's boosts and started a new, unrevealed ability epoch
    expect(damageEvents[0].defenderBoosts).toMatchObject({ spa: 1, spd: 1 });
    expect(damageEvents[0].defenderSnapshot).toMatchObject({ abilityConfirmed: false, abilityEpoch: 1, typeChanged: false });
    expect(damageEvents[1].defenderSnapshot).toMatchObject({ terastallized: true, teraType: 'Poison' });
    // Mew is still Decidueye when Gothitelle comes back in: Gothitelle's hit needs Decidueye's spread
    expect(ignoredEventCount).toBe(1);
    // the Transform itself ran on Mew's own Speed; every later order involves a transformed Mew
    expect(speedEvents.map((event) => [event.turn, !!event.speedOrderSuppressed])).toEqual([
      [1, false],
      [3, true],
      [6, false],
      [7, true],
    ]);
  });

  describe('a mon KO\'d before it could act (a real Hackmons Cup battle)', () => {
    // from a field-ledger export: Nuzleaf (p2) outsped Conkeldurr on turn 10, then Conkeldurr's Horn Attack KO'd
    // Nuzleaf before it moved on turn 11. The second order has no Nuzleaf move to pair with, yet it is Speed
    // evidence: Conkeldurr was not behind. Together the two turns are an exact tie.
    const header = ['|gametype|singles', '|gen|9', '|tier|[Gen 9] Hackmons Cup', '|player|p1|miltanks son|whitney|1131', '|player|p2|Night of Al Zutt|marlon|1362'];
    const turn10 = [
      '|switch|p1a: Wattrel|Wattrel, L84, F|100/100',
      '|switch|p2a: Nuzleaf|Nuzleaf, L85, F|246/246',
      '|switch|p1a: Conkeldurr|Conkeldurr, L74, M|100/100',
      '|turn|10',
      '|move|p2a: Nuzleaf|Thunderbolt|p1a: Conkeldurr',
      '|-damage|p1a: Conkeldurr|77/100',
      '|move|p1a: Conkeldurr|Belly Drum|p1a: Conkeldurr',
      '|-damage|p1a: Conkeldurr|27/100',
      '|-setboost|p1a: Conkeldurr|atk|6|[from] move: Belly Drum',
      '|',
      '|upkeep',
    ];
    const turn11 = [
      '|turn|11',
      '|move|p1a: Conkeldurr|Horn Attack|p2a: Nuzleaf',
      '|-crit|p2a: Nuzleaf',
      '|-damage|p2a: Nuzleaf|0 fnt',
      '|faint|p2a: Nuzleaf',
      '|',
      '|upkeep',
    ];
    const speedEvents = (lines: string[]) => parseHackmonsInferenceEvents([...header, ...lines]).events
      .filter((event) => event.eventType === 'speed')
      .map((event) => `${event.turn}:${event.attackerName}>${event.defenderName}:${event.moveName || ''}/${event.slowerMoveName || ''}`);

    it('reads the order as a speed event with the unseen move left blank', () => {
      expect(speedEvents([...turn10, ...turn11])).toEqual([
        '10:Nuzleaf>Conkeldurr:Thunderbolt/Belly Drum',
        '11:Conkeldurr>Nuzleaf:Horn Attack/',
      ]);
    });

    it('does nothing when the KO\'d mon had already moved (the pair is the usual one)', () => {
      const events = speedEvents([
        ...turn10,
        '|turn|11',
        '|move|p2a: Nuzleaf|Thunderbolt|p1a: Conkeldurr',
        '|-damage|p1a: Conkeldurr|1/100',
        '|move|p1a: Conkeldurr|Horn Attack|p2a: Nuzleaf',
        '|-damage|p2a: Nuzleaf|0 fnt',
        '|faint|p2a: Nuzleaf',
        '|',
        '|upkeep',
      ]);

      expect(events).toEqual([
        '10:Nuzleaf>Conkeldurr:Thunderbolt/Belly Drum',
        '11:Nuzleaf>Conkeldurr:Thunderbolt/Horn Attack',
      ]);
    });

    it('does nothing for a victim that was asleep, was hit by Pursuit, or fainted at the end of the turn', () => {
      const asleep = turn11.slice(0, 1).concat(['|-status|p2a: Nuzleaf|slp'], turn11.slice(1));
      const pursuit = turn11.map((line) => line.replace('Horn Attack', 'Pursuit'));
      const residual = [
        '|turn|11',
        '|move|p1a: Conkeldurr|Swords Dance|p1a: Conkeldurr',
        '|-boost|p1a: Conkeldurr|atk|2',
        '|',
        '|-damage|p2a: Nuzleaf|0 fnt|[from] psn',
        '|faint|p2a: Nuzleaf',
        '|upkeep',
      ];

      [asleep, pursuit, residual].forEach((lines) => {
        expect(speedEvents([...turn10, ...lines])).toEqual(['10:Nuzleaf>Conkeldurr:Thunderbolt/Belly Drum']);
      });
    });

    it('does nothing in doubles, where the victim\'s partner could have been the one that acted', () => {
      const doubles = parseHackmonsInferenceEvents([
        '|gametype|doubles', ...header.slice(1), ...turn10.slice(0, 3), '|turn|10', ...turn11,
      ]).events.filter((event) => event.eventType === 'speed');

      expect(doubles).toEqual([]);
    });
  });

  it('counts a mon\'s consecutive uses of the same move per hit, as the Metronome item needs (a real Hackmons Cup battle)', () => {
    // from a field-ledger export: Drilbur (holding Metronome) uses Vacuum Wave on turns 17-19. Mabosstiff lost
    // 18, 21 then 26 percent: 1.0x, 1.2x, 1.4x of the first
    const { events } = parseHackmonsInferenceEvents([
      '|gametype|singles',
      '|gen|9',
      '|tier|[Gen 9] Hackmons Cup',
      '|player|p1|Victor DeVizio|1|1322',
      '|player|p2|Night of Al Zutt|marlon|1357',
      '|switch|p1a: Mabosstiff|Mabosstiff, L74, F|100/100',
      '|switch|p2a: Drilbur|Drilbur, L86, F|255/255',
      '|-damage|p1a: Mabosstiff|88/100|[from] Stealth Rock',
      '|turn|17',
      '|move|p2a: Drilbur|Vacuum Wave|p1a: Mabosstiff',
      '|-supereffective|p1a: Mabosstiff',
      '|-damage|p1a: Mabosstiff|70/100',
      '|move|p1a: Mabosstiff|Iron Tail|p2a: Drilbur',
      '|-damage|p2a: Drilbur|115/255',
      '|upkeep',
      '|turn|18',
      '|move|p2a: Drilbur|Vacuum Wave|p1a: Mabosstiff',
      '|-supereffective|p1a: Mabosstiff',
      '|-damage|p1a: Mabosstiff|49/100',
      '|move|p1a: Mabosstiff|Iron Tail|p2a: Drilbur',
      '|-damage|p2a: Drilbur|50/255',
      '|upkeep',
      '|turn|19',
      '|move|p2a: Drilbur|Vacuum Wave|p1a: Mabosstiff',
      '|-supereffective|p1a: Mabosstiff',
      '|-damage|p1a: Mabosstiff|23/100',
      '|upkeep',
    ]);
    const waves = events.filter((event) => event.eventType !== 'speed' && event.moveName === 'Vacuum Wave');

    expect(waves.map((event) => event.attackerMoveRepeatCount || 0)).toEqual([0, 1, 2]);
  });

  it('records, per hit, the move types a Stellar Pokemon had already used (a real Hackmons Cup battle)', () => {
    // from a field-ledger export: Stunfisk-Galar terastallizes into Stellar, then Pecks Miltank four times; the
    // first Peck did 20 percent (48 of 238 HP) and the rest 10, because only the first use of a type is boosted
    const { events } = parseHackmonsInferenceEvents([
      '|gen|9',
      '|tier|[Gen 9] Hackmons Cup',
      '|player|p1|W357|266|1173',
      '|player|p2|Night of Al Zutt|marlon|1337',
      '|switch|p2a: Miltank|Miltank, L74, F|238/238',
      '|-damage|p2a: Miltank|199/238|[from] Spikes',
      '|turn|26',
      '|move|p2a: Miltank|Fusion Flare|p1a: Meditite',
      '|-damage|p1a: Meditite|0 fnt',
      '|faint|p1a: Meditite',
      '|upkeep',
      '|switch|p1a: Stunfisk|Stunfisk-Galar, L75, M|100/100',
      '|turn|27',
      '|-terastallize|p1a: Stunfisk|Stellar',
      '|move|p2a: Miltank|Fusion Flare|p1a: Stunfisk',
      '|-supereffective|p1a: Stunfisk',
      '|-damage|p1a: Stunfisk|78/100',
      '|move|p1a: Stunfisk|Iron Defense|p1a: Stunfisk',
      '|-boost|p1a: Stunfisk|def|2',
      '|upkeep',
      '|turn|28',
      '|move|p2a: Miltank|Fusion Flare|p1a: Stunfisk',
      '|-supereffective|p1a: Stunfisk',
      '|-damage|p1a: Stunfisk|58/100',
      '|move|p1a: Stunfisk|Iron Defense|p1a: Stunfisk',
      '|-boost|p1a: Stunfisk|def|2',
      '|upkeep',
      '|turn|29',
      '|move|p2a: Miltank|Fusion Flare|p1a: Stunfisk',
      '|-supereffective|p1a: Stunfisk',
      '|-damage|p1a: Stunfisk|37/100',
      '|move|p1a: Stunfisk|Peck|p2a: Miltank',
      '|-damage|p2a: Miltank|151/238',
      '|upkeep',
      '|turn|30',
      '|move|p2a: Miltank|Ingrain|p2a: Miltank',
      '|-start|p2a: Miltank|move: Ingrain',
      '|move|p1a: Stunfisk|Peck|p2a: Miltank',
      '|-damage|p2a: Miltank|128/238',
      '|-heal|p2a: Miltank|142/238|[from] Ingrain',
      '|upkeep',
      '|turn|31',
      '|move|p2a: Miltank|False Surrender|p1a: Stunfisk',
      '|-damage|p1a: Stunfisk|32/100',
      '|move|p1a: Stunfisk|Peck|p2a: Miltank',
      '|-damage|p2a: Miltank|121/238',
      '|-heal|p2a: Miltank|135/238|[from] Ingrain',
      '|upkeep',
      '|turn|32',
      '|move|p2a: Miltank|False Surrender|p1a: Stunfisk',
      '|-damage|p1a: Stunfisk|27/100',
      '|move|p1a: Stunfisk|Peck|p2a: Miltank',
      '|-damage|p2a: Miltank|112/238',
      '|-heal|p2a: Miltank|126/238|[from] Ingrain',
      '|upkeep',
      '|turn|33',
    ], 'stellar-real-battle');

    const pecks = events.filter((event) => event.eventType !== 'speed' && event.moveName === 'Peck');

    expect(pecks.map((event) => event.attackerSnapshot?.terastallized)).toEqual([true, true, true, true]);
    expect(pecks.map((event) => event.attackerSnapshot?.stellarMoves || [])).toEqual([[], ['Peck'], ['Peck'], ['Peck']]);
    // the other Pokemon never terastallized, so none of its hits carries any
    expect(events.filter((event) => event.attackerName === 'Miltank').every((event) => !event.attackerSnapshot?.stellarMoves)).toBe(true);
  });

  describe('a Transform with one side on our team', () => {
    const ours = [{ details: 'Ditto', ident: 'p1: Ditto', ability: 'Water Absorb' }];
    const log = (extra: string[] = []) => [
      '|switch|p1a: Ditto|Ditto|100/100',
      '|switch|p2a: Vaporeon|Vaporeon|100/100',
      '|turn|1',
      '|move|p2a: Vaporeon|Scald|p1a: Ditto',
      '|-damage|p1a: Ditto|80/100',
      '|move|p1a: Ditto|Transform|p2a: Vaporeon',
      '|-transform|p1a: Ditto|p2a: Vaporeon',
      '|turn|2',
      '|move|p2a: Vaporeon|Scald|p1a: Ditto',
      '|-damage|p1a: Ditto|60/100',
      ...extra,
    ];
    const targetAbility = (steps: string[], team?: typeof ours, id = 'tc') => {
      const hits = parseHackmonsInferenceEvents(steps, id, team).events.filter((e) => e.eventType !== 'speed' && e.attackerName === 'Vaporeon');

      return hits.map((hit) => [hit.attackerSnapshot?.abilityConfirmed, hit.attackerSnapshot?.revealedAbility]);
    };

    it('gives the copied mon the ability our copier now has, including for its hits before the Transform', () => {
      expect(targetAbility(log(), ours)).toEqual([[true, 'Water Absorb'], [true, 'Water Absorb']]);
    });

    it('pins nothing without that team knowledge', () => {
      expect(targetAbility(log())).toEqual([[false, undefined], [false, undefined]]);
    });

    it('pins nothing once our copier has switched out and lost the copy', () => {
      const out = log(['|turn|3', '|switch|p1a: Heracross|Heracross|100/100', '|move|p2a: Vaporeon|Scald|p1a: Heracross', '|-damage|p1a: Heracross|50/100']);

      expect(targetAbility(out, ours).map(([confirmed]) => confirmed)).toEqual([false, false, false]);
    });

    it('pins nothing once our copier\'s ability changed after the Transform', () => {
      const swapped = log(['|-ability|p1a: Ditto|Mummy|[from] move: Skill Swap', '|turn|3', '|move|p2a: Vaporeon|Scald|p1a: Ditto', '|-damage|p1a: Ditto|40/100']);

      expect(targetAbility(swapped, ours).map(([confirmed]) => confirmed)).toEqual([false, false, false]);
    });

    it('gives an opponent copier of our mon our mon\'s ability', () => {
      const steps = [
        '|switch|p1a: Vaporeon|Vaporeon|100/100',
        '|switch|p2a: Ditto|Ditto|100/100',
        '|turn|1',
        '|move|p2a: Ditto|Transform|p1a: Vaporeon',
        '|-transform|p2a: Ditto|p1a: Vaporeon',
        '|turn|2',
        '|move|p2a: Ditto|Scald|p1a: Vaporeon',
        '|-damage|p1a: Vaporeon|70/100',
      ];
      const team = [{ details: 'Vaporeon', ident: 'p1: Vaporeon', ability: 'Water Absorb' }];
      const hit = parseHackmonsInferenceEvents(steps, 'tc-rev', team).events.find((e) => e.eventType !== 'speed' && e.attackerName === 'Ditto');

      expect(hit?.attackerSnapshot).toMatchObject({ abilityConfirmed: true, revealedAbility: 'Water Absorb' });
    });
  });

  it('keeps the status a switch-in line carries, and clears one it no longer shows', () => {
    const { events } = parseHackmonsInferenceEvents([
      '|switch|p1a: Skarmory|Skarmory, L50|100/100',
      '|switch|p2a: Garchomp|Garchomp, L50|100/100',
      '|turn|1',
      '|move|p1a: Skarmory|Will-O-Wisp|p2a: Garchomp',
      '|-status|p2a: Garchomp|brn',
      '|turn|2',
      '|switch|p2a: Blissey|Blissey, L50|100/100',
      '|turn|3',
      '|switch|p2a: Garchomp|Garchomp, L50|94/100 brn',
      '|turn|4',
      '|move|p2a: Garchomp|Fire Fang|p1a: Skarmory',
      '|-supereffective|p1a: Skarmory',
      '|-damage|p1a: Skarmory|80/100',
      '|turn|5',
      '|switch|p2a: Blissey|Blissey, L50|100/100',
      '|turn|6',
      '|switch|p2a: Garchomp|Garchomp, L50|88/100',
      '|turn|7',
      '|move|p2a: Garchomp|Fire Fang|p1a: Skarmory',
      '|-supereffective|p1a: Skarmory',
      '|-damage|p1a: Skarmory|50/100',
    ], 'switch-status');

    const damageEvents = events.filter((event) => event.eventType !== 'speed');

    expect(damageEvents.map((event) => event.attackerStatus)).toEqual(['brn', '']);
  });

  it('keeps moves run outside their own turn slot out of the speed order', () => {
    const head = ['|switch|p1a: Vaporeon|Vaporeon, L50|100/100', '|switch|p2a: Mew|Mew, L50|100/100', '|turn|1'];
    const speedPairs = (lines: string[]) => parseHackmonsInferenceEvents([...head, ...lines], `order-${lines.length}`)
      .events
      .filter((event) => event.eventType === 'speed')
      .map((event) => [event.attackerName, event.defenderName, !!event.speedOrderSuppressed]);

    // Magic Bounce: Mew moved first; the reflected Stealth Rock is not a second Mew turn
    expect(speedPairs([
      '|move|p2a: Mew|Body Slam|p1a: Vaporeon',
      '|-damage|p1a: Vaporeon|80/100',
      '|move|p1a: Vaporeon|Stealth Rock|p2a: Mew',
      '|move|p2a: Mew|Stealth Rock|p1a: Vaporeon|[from] ability: Magic Bounce',
    ])).toEqual([['Mew', 'Vaporeon', false]]);

    // Instruct strips its own [from]; the -singleturn before the instructed move is the tell
    expect(speedPairs([
      '|move|p1a: Vaporeon|Instruct|p2a: Mew',
      '|-singleturn|p2a: Mew|move: Instruct|[of] p1a: Vaporeon',
      '|move|p2a: Mew|Body Slam|p1a: Vaporeon',
      '|-damage|p1a: Vaporeon|80/100',
    ])).toEqual([]);

    // Outrage's continuation is still the mon's own turn
    expect(speedPairs([
      '|move|p2a: Mew|Outrage|p1a: Vaporeon|[from] lockedmove',
      '|-damage|p1a: Vaporeon|80/100',
      '|move|p1a: Vaporeon|Scald|p2a: Mew',
      '|-damage|p2a: Mew|80/100',
    ])).toEqual([['Mew', 'Vaporeon', false]]);

    // Quick Claw put Vaporeon first regardless of Speed
    expect(speedPairs([
      '|-activate|p1a: Vaporeon|item: Quick Claw',
      '|move|p1a: Vaporeon|Scald|p2a: Mew',
      '|-damage|p2a: Mew|80/100',
      '|move|p2a: Mew|Body Slam|p1a: Vaporeon',
      '|-damage|p1a: Vaporeon|80/100',
    ])).toEqual([['Vaporeon', 'Mew', true]]);
  });

  it('attributes a Dancer copy\'s damage to the dancer, not the last new mover', () => {
    const { events } = parseHackmonsInferenceEvents([
      '|switch|p1a: Oricorio|Oricorio, L50|100/100',
      '|switch|p2a: Volcarona|Volcarona, L50|100/100',
      '|turn|1',
      '|move|p1a: Oricorio|Roost|p1a: Oricorio',
      '|move|p2a: Volcarona|Fiery Dance|p1a: Oricorio',
      '|-damage|p1a: Oricorio|70/100',
      '|move|p1a: Oricorio|Fiery Dance|p2a: Volcarona|[from] ability: Dancer',
      '|-damage|p2a: Volcarona|80/100',
    ], 'dancer');

    expect(events.filter((event) => event.eventType !== 'speed').map((event) => [event.attackerName, event.defenderName])).toEqual([
      ['Volcarona', 'Oricorio'],
      ['Oricorio', 'Volcarona'],
    ]);
  });

  it('drops a Future Sight hit instead of merging it into the last move', () => {
    const { events, ignoredEventCount } = parseHackmonsInferenceEvents([
      '|switch|p1a: Vaporeon|Vaporeon, L50|100/100',
      '|switch|p2a: Mew|Mew, L50|100/100',
      '|turn|3',
      '|move|p2a: Mew|Swords Dance|p2a: Mew',
      '|-boost|p2a: Mew|atk|2',
      '|move|p1a: Vaporeon|Scald|p2a: Mew',
      '|-damage|p2a: Mew|80/100',
      '|',
      '|-end|p2a: Mew|move: Future Sight',
      '|-resisted|p2a: Mew',
      '|-damage|p2a: Mew|50/100',
      '|upkeep',
      '|turn|4',
      '|move|p1a: Vaporeon|Scald|p2a: Mew',
      '|-damage|p2a: Mew|30/100',
    ], 'future-sight');

    const damageEvents = events.filter((event) => event.eventType !== 'speed');

    expect(ignoredEventCount).toBe(1);
    expect(damageEvents.map((event) => [event.hitDamages, event.effectiveness, event.startHp])).toEqual([
      [[20], 'neutral', 100],
      [[20], 'neutral', 50],
    ]);
  });

  it('records whether a turn-history move doubled its power', () => {
    const doubled = (lines: string[], name: string) => parseHackmonsInferenceEvents([
      '|switch|p1a: Weavile|Weavile, L50|100/100',
      '|switch|p2a: Mew|Mew, L50|100/100',
      '|turn|1',
      ...lines,
    ], name).events
      .filter((event) => event.eventType !== 'speed')
      .map((event) => [event.moveName, event.powerDoubled]);

    expect(doubled([
      '|move|p2a: Mew|Body Slam|p1a: Weavile', '|-damage|p1a: Weavile|70/100',
      '|move|p1a: Weavile|Avalanche|p2a: Mew', '|-damage|p2a: Mew|80/100',
    ], 'avalanche')).toEqual([['Body Slam', undefined], ['Avalanche', true]]);

    // Bolt Beak doubles only if the target has yet to move; Payback only if it already has
    expect(doubled([
      '|move|p2a: Mew|Bolt Beak|p1a: Weavile', '|-damage|p1a: Weavile|70/100',
      '|move|p1a: Weavile|Payback|p2a: Mew', '|-damage|p2a: Mew|80/100',
    ], 'order')).toEqual([['Bolt Beak', true], ['Payback', true]]);

    // Assurance counts any damage this turn (here Mew's own Life Orb recoil); a fresh switch-in makes
    // Payback plain
    expect(doubled([
      '|move|p2a: Mew|Body Slam|p1a: Weavile', '|-damage|p1a: Weavile|70/100',
      '|-damage|p2a: Mew|90/100|[from] item: Life Orb',
      '|move|p1a: Weavile|Assurance|p2a: Mew', '|-damage|p2a: Mew|60/100',
    ], 'assurance')).toEqual([['Body Slam', undefined], ['Assurance', true]]);
    expect(doubled([
      '|switch|p2a: Blissey|Blissey, L50|100/100',
      '|move|p1a: Weavile|Payback|p2a: Blissey', '|-damage|p2a: Blissey|90/100',
    ], 'payback-switch')).toEqual([['Payback', false]]);

    expect(doubled([
      '|-activate|p2a: Mew|move: Pursuit',
      '|move|p1a: Weavile|Pursuit|p2a: Mew|[from] move: Pursuit', '|-damage|p2a: Mew|70/100',
    ], 'pursuit')).toEqual([['Pursuit', true]]);
  });

  it('marks a hit held at 1 HP as a lower bound', () => {
    const capped = (lines: string[], name: string) => parseHackmonsInferenceEvents([
      '|switch|p1a: Weavile|Weavile, L50|100/100',
      '|switch|p2a: Mew|Mew, L50|100/100',
      '|turn|1',
      ...lines,
    ], name).events
      .filter((event) => event.eventType !== 'speed')
      .map((event) => [event.moveName, event.endHp, !!event.survivalCapped]);

    expect(capped([
      '|move|p2a: Mew|Close Combat|p1a: Weavile',
      '|-enditem|p1a: Weavile|Focus Sash',
      '|-damage|p1a: Weavile|1/100',
      '|move|p1a: Weavile|Knock Off|p2a: Mew',
      '|-damage|p2a: Mew|1/100',
    ], 'sash')).toEqual([['Close Combat', 1, true], ['Knock Off', 1, false]]);

    expect(capped([
      '|move|p2a: Mew|Close Combat|p1a: Weavile',
      '|-ability|p1a: Weavile|Sturdy',
      '|-damage|p1a: Weavile|1/100',
      '|turn|2',
      '|move|p1a: Weavile|False Swipe|p2a: Mew',
      '|-damage|p2a: Mew|1/100',
    ], 'sturdy-false-swipe')).toEqual([['Close Combat', 1, true], ['False Swipe', 1, true]]);
  });

  it('records the item each side held at the time of each hit', () => {
    const { events } = parseHackmonsInferenceEvents([
      '|switch|p1a: Vaporeon|Vaporeon, L50|100/100',
      '|switch|p2a: Mew|Mew, L50|100/100',
      '|turn|1',
      '|move|p2a: Mew|Body Slam|p1a: Vaporeon',
      '|-enditem|p2a: Mew|Normal Gem|[from] gem',
      '|-enditem|p1a: Vaporeon|Chilan Berry|[eat]',
      '|-enditem|p1a: Vaporeon|Chilan Berry|[weaken]',
      '|-damage|p1a: Vaporeon|80/100',
      '|turn|2',
      '|switch|p2a: Blissey|Blissey, L50|100/100',
      '|move|p1a: Vaporeon|Knock Off|p2a: Blissey',
      '|-damage|p2a: Blissey|90/100',
      '|-enditem|p2a: Blissey|Leftovers|[from] move: Knock Off|[of] p1a: Vaporeon',
      '|turn|3',
      '|move|p1a: Vaporeon|Scald|p2a: Blissey',
      '|-damage|p2a: Blissey|80/100',
    ], 'event-items');

    expect(events.filter((event) => event.eventType !== 'speed').map((event) => [
      event.moveName,
      event.attackerSnapshot?.consumedItem,
      !!event.attackerSnapshot?.itemLost,
      event.defenderSnapshot?.consumedItem,
      !!event.defenderSnapshot?.itemLost,
    ])).toEqual([
      ['Body Slam', 'Normal Gem', true, 'Chilan Berry', true],
      // Knock Off's -enditem follows its own hit: Blissey still held the Leftovers when it landed
      ['Knock Off', undefined, true, undefined, false],
      ['Scald', undefined, true, undefined, true],
    ]);
  });

  it('records the move-failure, faint, stat-drop and Fusion history those moves double on', () => {
    const doubled = (lines: string[], name: string) => parseHackmonsInferenceEvents([
      '|switch|p1a: Groudon|Groudon, L50|100/100',
      '|switch|p2a: Mew|Mew, L50|100/100',
      ...lines,
    ], name).events
      .filter((event) => event.eventType !== 'speed')
      .map((event) => [event.turn, event.moveName, event.powerDoubled]);

    // Stomping Tantrum: last turn's move missed (doubled), then last turn's move landed (not)
    expect(doubled([
      '|turn|1',
      '|move|p1a: Groudon|Precipice Blades|p2a: Mew|[miss]', '|-miss|p1a: Groudon|p2a: Mew',
      '|turn|2',
      '|move|p1a: Groudon|Stomping Tantrum|p2a: Mew', '|-damage|p2a: Mew|70/100',
      '|turn|3',
      '|move|p1a: Groudon|Stomping Tantrum|p2a: Mew', '|-damage|p2a: Mew|50/100',
    ], 'stomping')).toEqual([[2, 'Stomping Tantrum', true], [3, 'Stomping Tantrum', false]]);

    // full paralysis is a failure; recharging is not
    expect(doubled([
      '|turn|1', '|cant|p1a: Groudon|par',
      '|turn|2', '|move|p1a: Groudon|Temper Flare|p2a: Mew', '|-damage|p2a: Mew|70/100',
      '|turn|3', '|cant|p1a: Groudon|recharge',
      '|turn|4', '|move|p1a: Groudon|Temper Flare|p2a: Mew', '|-damage|p2a: Mew|40/100',
    ], 'cant')).toEqual([[2, 'Temper Flare', true], [4, 'Temper Flare', false]]);

    // Retaliate: an ally fainted last turn (doubled); not two turns ago
    expect(doubled([
      '|turn|1', '|move|p2a: Mew|Body Slam|p1a: Groudon', '|-damage|p1a: Groudon|0 fnt', '|faint|p1a: Groudon',
      '|switch|p1a: Tauros|Tauros, L50|100/100',
      '|turn|2', '|move|p1a: Tauros|Retaliate|p2a: Mew', '|-damage|p2a: Mew|60/100',
      '|turn|3', '|move|p1a: Tauros|Retaliate|p2a: Mew', '|-damage|p2a: Mew|20/100',
    ], 'retaliate').filter(([, move]) => move === 'Retaliate')).toEqual([[2, 'Retaliate', true], [3, 'Retaliate', false]]);

    // Lash Out: its stats were lowered earlier this turn
    expect(doubled([
      '|turn|1', '|move|p2a: Mew|Charm|p1a: Groudon', '|-unboost|p1a: Groudon|atk|2',
      '|move|p1a: Groudon|Lash Out|p2a: Mew', '|-damage|p2a: Mew|70/100',
      '|turn|2', '|move|p1a: Groudon|Lash Out|p2a: Mew', '|-damage|p2a: Mew|50/100',
    ], 'lashout')).toEqual([[1, 'Lash Out', true], [2, 'Lash Out', false]]);

    // Fusion Flare right after a successful Fusion Bolt, but not after a missed one
    expect(doubled([
      '|turn|1', '|move|p2a: Mew|Fusion Bolt|p1a: Groudon', '|-immune|p1a: Groudon',
      '|move|p1a: Groudon|Fusion Flare|p2a: Mew', '|-damage|p2a: Mew|70/100',
      '|turn|2', '|move|p2a: Mew|Fusion Bolt|p1a: Groudon', '|-damage|p1a: Groudon|80/100',
      '|move|p1a: Groudon|Fusion Flare|p2a: Mew', '|-damage|p2a: Mew|30/100',
    ], 'fusion').filter(([, move]) => move === 'Fusion Flare')).toEqual([[1, 'Fusion Flare', false], [2, 'Fusion Flare', true]]);
  });

  it('tracks abilities the log reveals by activation, and their state at each hit', () => {
    const { events } = parseHackmonsInferenceEvents([
      '|switch|p1a: Terapagos|Terapagos-Terastal, L50|100/100',
      '|switch|p2a: Iron Valiant|Iron Valiant, L50|100/100',
      '|-enditem|p2a: Iron Valiant|Booster Energy',
      '|-activate|p2a: Iron Valiant|ability: Quark Drive|[fromitem]',
      '|-start|p2a: Iron Valiant|quarkdrivespe',
      '|turn|1',
      '|move|p2a: Iron Valiant|Moonblast|p1a: Terapagos',
      '|-activate|p1a: Terapagos|ability: Tera Shell',
      '|-resisted|p1a: Terapagos',
      '|-damage|p1a: Terapagos|80/100',
      '|move|p1a: Terapagos|Tera Starstorm|p2a: Iron Valiant',
      '|-damage|p2a: Iron Valiant|60/100',
      '|turn|2',
      '|-end|p2a: Iron Valiant|Quark Drive',
      '|move|p2a: Iron Valiant|Moonblast|p1a: Terapagos',
      '|-damage|p1a: Terapagos|55/100',
      '|turn|3',
      '|switch|p2a: Regigigas|Regigigas, L50|100/100',
      '|-start|p2a: Regigigas|ability: Slow Start',
      '|move|p2a: Regigigas|Body Slam|p1a: Terapagos',
      '|-damage|p1a: Terapagos|45/100',
    ], 'activations');

    expect(events.filter((event) => event.eventType !== 'speed').map((event) => [
      event.turn,
      event.moveName,
      event.attackerSnapshot?.abilityConfirmed,
      event.attackerSnapshot?.boostedStat,
      event.attackerSnapshot?.slowStart,
      !!event.defenderSnapshot?.teraShell,
    ])).toEqual([
      [1, 'Moonblast', true, 'spe', false, true],
      // Terapagos's Tera Shell was revealed on the hit before, so its ability is known from then on
      [1, 'Tera Starstorm', true, null, false, false],
      [2, 'Moonblast', true, null, false, false],
      [3, 'Body Slam', true, null, true, false],
    ]);
  });

  it('keeps a Smack Down grounding until the grounded mon switches out', () => {
    const { events } = parseHackmonsInferenceEvents([
      '|switch|p1a: Tornadus|Tornadus, L50|100/100',
      '|switch|p2a: Garchomp|Garchomp, L50|100/100',
      '|turn|1',
      '|move|p2a: Garchomp|Smack Down|p1a: Tornadus', '|-damage|p1a: Tornadus|85/100', '|-start|p1a: Tornadus|Smack Down',
      '|turn|2',
      '|move|p2a: Garchomp|Earthquake|p1a: Tornadus', '|-damage|p1a: Tornadus|50/100',
      '|turn|3',
      '|switch|p1a: Tornadus|Tornadus, L50|50/100',
      '|move|p2a: Garchomp|Stone Edge|p1a: Tornadus', '|-supereffective|p1a: Tornadus', '|-damage|p1a: Tornadus|20/100',
    ], 'smack-down');

    expect(events.filter((event) => event.eventType !== 'speed').map((event) => [event.moveName, !!event.defenderSnapshot?.grounded]))
      .toEqual([['Smack Down', false], ['Earthquake', true], ['Stone Edge', false]]);
  });

  it('resolves each hit to the item held then, once a later Trick reveals it', () => {
    const { events } = parseHackmonsInferenceEvents([
      '|switch|p1a: Scizor|Scizor, L50|100/100',
      '|switch|p2a: Mew|Mew, L50|100/100',
      '|turn|1',
      '|move|p1a: Scizor|Bullet Punch|p2a: Mew', '|-damage|p2a: Mew|80/100',
      '|move|p2a: Mew|Body Slam|p1a: Scizor', '|-resisted|p1a: Scizor', '|-damage|p1a: Scizor|90/100',
      '|turn|2',
      '|move|p2a: Mew|Trick|p1a: Scizor',
      '|-activate|p2a: Mew|move: Trick|[of] p1a: Scizor',
      '|-item|p1a: Scizor|Leftovers|[from] move: Trick',
      '|-item|p2a: Mew|Choice Band|[from] move: Trick',
      '|move|p1a: Scizor|Bullet Punch|p2a: Mew', '|-damage|p2a: Mew|65/100',
      '|turn|3',
      '|move|p2a: Mew|Body Slam|p1a: Scizor', '|-resisted|p1a: Scizor', '|-damage|p1a: Scizor|70/100',
    ], 'trick');

    expect(events.filter((event) => event.eventType !== 'speed').map((event) => [
      event.turn,
      event.moveName,
      event.attackerSnapshot?.heldItem,
      event.defenderSnapshot?.heldItem,
    ])).toEqual([
      [1, 'Bullet Punch', 'Choice Band', 'Leftovers'],
      [1, 'Body Slam', 'Leftovers', 'Choice Band'],
      [2, 'Bullet Punch', 'Leftovers', 'Choice Band'],
      [3, 'Body Slam', 'Choice Band', 'Leftovers'],
    ]);
  });

  it('attributes a multi-hit move\'s crit to the hit it actually landed on', () => {
    const { events } = parseHackmonsInferenceEvents([
      '|switch|p1a: Weavile|Weavile, L50|100/100',
      '|switch|p2a: Blissey|Blissey, L50|100/100',
      '|turn|1',
      '|move|p1a: Weavile|Triple Axel|p2a: Blissey',
      '|-damage|p2a: Blissey|90/100',
      '|-crit|p2a: Blissey',
      '|-damage|p2a: Blissey|60/100',
      '|-damage|p2a: Blissey|30/100',
      '|-hitcount|p2a: Blissey|3',
    ], 'triple-axel-partial-crit');

    const [damageEvent] = events.filter((event) => event.eventType !== 'speed');

    expect(damageEvent).toMatchObject({
      moveName: 'Triple Axel',
      hits: 3,
      crit: true,
      hitDamages: [10, 30, 30],
      critHits: [false, true, false],
    });
  });

  describe('speed order context, as of when the order was decided', () => {
    const head = [
      '|switch|p1a: Mew|Mew, L50|100/100',
      '|switch|p2a: Coalossal|Coalossal, L50|100/100',
    ];
    const speedEventsOf = (lines: string[], id: string) => parseHackmonsInferenceEvents([...head, ...lines], id)
      .events
      .filter((event) => event.eventType === 'speed');

    it('reads a Trick Room turn inverted, even when Trick Room ends that turn', () => {
      const [event] = speedEventsOf([
        '|-fieldstart|move: Trick Room|[of] p1a: Mew',
        '|turn|1',
        '|move|p2a: Coalossal|Rock Slide|p1a: Mew',
        '|-damage|p1a: Mew|80/100',
        '|move|p1a: Mew|Psychic|p2a: Coalossal',
        '|-damage|p2a: Coalossal|80/100',
        '|-fieldend|move: Trick Room',
        '|turn|2',
      ], 'trick-room-ends');

      // Coalossal moved first under Trick Room: Mew is the faster one
      expect(event).toMatchObject({ attackerName: 'Mew', defenderName: 'Coalossal', trickRoom: true });
      expect(event.speedOrderSuppressed).toBeFalsy();
    });

    it('keeps a Tailwind turn as evidence with the side marked, even when Tailwind ends that turn', () => {
      const [event] = speedEventsOf([
        '|-sidestart|p2: Opp|move: Tailwind',
        '|turn|1',
        '|move|p2a: Coalossal|Rock Slide|p1a: Mew',
        '|-damage|p1a: Mew|80/100',
        '|move|p1a: Mew|Psychic|p2a: Coalossal',
        '|-damage|p2a: Coalossal|80/100',
        '|-sideend|p2: Opp|move: Tailwind',
        '|turn|2',
      ], 'tailwind-ends');

      expect(event).toMatchObject({ attackerName: 'Coalossal', attackerSide: { isTailwind: true }, defenderSide: { isTailwind: false } });
      expect(event.speedOrderSuppressed).toBeFalsy();
    });

    it("takes the slower mover's boosts and the field from before the faster one moved", () => {
      const [event] = speedEventsOf([
        '|-weather|RainDance',
        '|turn|1',
        '|move|p1a: Mew|Surf|p2a: Coalossal',
        '|-supereffective|p2a: Coalossal',
        '|-damage|p2a: Coalossal|40/100',
        '|-boost|p2a: Coalossal|spe|6|[from] ability: Steam Engine',
        '|move|p2a: Coalossal|Rock Slide|p1a: Mew',
        '|-damage|p1a: Mew|80/100',
        '|-weather|none',
        '|turn|2',
      ], 'steam-engine');

      expect(event).toMatchObject({ attackerName: 'Mew', defenderBoosts: { spe: 0 }, field: { weather: 'Rain' } });
    });
  });

  it('snapshots Power Trick and a lit Flash Fire as of each hit, and drops both on switching out', () => {
    const { events } = parseHackmonsInferenceEvents([
      '|switch|p1a: Heatran|Heatran, L50|100/100',
      '|switch|p2a: Shuckle|Shuckle, L50|100/100',
      '|turn|1',
      '|move|p2a: Shuckle|Power Trick|p2a: Shuckle',
      '|-start|p2a: Shuckle|Power Trick',
      '|move|p1a: Heatran|Flamethrower|p2a: Shuckle',
      '|-damage|p2a: Shuckle|90/100',
      '|turn|2',
      '|move|p2a: Shuckle|Flamethrower|p1a: Heatran',
      '|-start|p1a: Heatran|ability: Flash Fire',
      '|move|p1a: Heatran|Flamethrower|p2a: Shuckle',
      '|-damage|p2a: Shuckle|70/100',
      '|turn|3',
      '|switch|p1a: Skarmory|Skarmory, L50|100/100',
      '|switch|p2a: Mew|Mew, L50|100/100',
      '|turn|4',
      '|switch|p1a: Heatran|Heatran, L50|100/100',
      '|switch|p2a: Shuckle|Shuckle, L50|70/100',
      '|turn|5',
      '|move|p1a: Heatran|Flamethrower|p2a: Shuckle',
      '|-damage|p2a: Shuckle|50/100',
    ], 'power-trick-flash-fire');

    const hits = events.filter((event) => event.eventType !== 'speed').map((event) => [
      event.turn, !!event.defenderSnapshot?.powerTrick, !!event.attackerSnapshot?.flashFire,
    ]);

    expect(hits).toEqual([[1, true, false], [2, true, true], [5, false, false]]);
  });

  it('resolves each hit to the ability its epoch revealed, before or after it, and reverts a change on switching', () => {
    const { events } = parseHackmonsInferenceEvents([
      '|switch|p1a: Ferrothorn|Ferrothorn, L50|100/100',
      '|switch|p2a: Mew|Mew, L50|100/100',
      '|turn|1',
      '|move|p2a: Mew|Body Slam|p1a: Ferrothorn',
      '|-damage|p1a: Ferrothorn|90/100',
      '|turn|2',
      '|move|p1a: Ferrothorn|Power Whip|p2a: Mew',
      '|-damage|p2a: Mew|70/100',
      '|-damage|p1a: Ferrothorn|80/100|[from] ability: Rough Skin|[of] p2a: Mew',
      '|turn|3',
      '|move|p1a: Ferrothorn|Worry Seed|p2a: Mew',
      '|-ability|p2a: Mew|Insomnia|[from] move: Worry Seed',
      '|move|p2a: Mew|Body Slam|p1a: Ferrothorn',
      '|-damage|p1a: Ferrothorn|70/100',
      '|turn|4',
      '|switch|p2a: Snorlax|Snorlax, L50|100/100',
      '|turn|5',
      '|switch|p2a: Mew|Mew, L50|70/100',
      '|turn|6',
      '|move|p2a: Mew|Body Slam|p1a: Ferrothorn',
      '|-damage|p1a: Ferrothorn|60/100',
    ], 'ability-epochs');

    const mewAbilityPerHit = events
      .filter((event) => event.eventType !== 'speed')
      .map((event) => [event.turn, event.attackerName === 'Mew' ? event.attackerSnapshot?.revealedAbility : event.defenderSnapshot?.revealedAbility]);

    expect(mewAbilityPerHit).toEqual([[1, 'Rough Skin'], [2, 'Rough Skin'], [3, 'Insomnia'], [6, 'Rough Skin']]);
  });

  it('reads a pair as of the turn start through gen 7, and as of its first mover from gen 8', () => {
    const pairAfterTailwind = (gen: number) => parseHackmonsInferenceEvents([
      `|gen|${gen}`,
      '|gametype|doubles',
      '|switch|p1a: Whimsicott|Whimsicott, L50|100/100',
      '|switch|p1b: Mew|Mew, L50|100/100',
      '|switch|p2a: Snorlax|Snorlax, L50|100/100',
      '|turn|1',
      '|move|p1a: Whimsicott|Tailwind|p1a: Whimsicott',
      '|-sidestart|p1: Viewer|move: Tailwind',
      '|move|p1b: Mew|Psychic|p2a: Snorlax',
      '|-damage|p2a: Snorlax|80/100',
      '|move|p2a: Snorlax|Body Slam|p1b: Mew',
      '|-damage|p1b: Mew|80/100',
      '|turn|2',
    ], `gen-order-${gen}`).events.find((event) => event.eventType === 'speed' && event.attackerName === 'Mew');

    expect(pairAfterTailwind(9)?.attackerSide?.isTailwind).toBe(true);
    expect(pairAfterTailwind(7)?.attackerSide?.isTailwind).toBe(false);
  });

  it('snapshots Helping Hand on the boosted attacker and a third mon\'s Neutralizing Gas on the field', () => {
    const { events } = parseHackmonsInferenceEvents([
      '|gametype|doubles',
      '|switch|p1a: Mew|Mew, L50|100/100',
      '|switch|p1b: Weezing|Weezing-Galar, L50|100/100',
      '|-ability|p1b: Weezing|Neutralizing Gas',
      '|switch|p2a: Snorlax|Snorlax, L50|100/100',
      '|switch|p2b: Clefable|Clefable, L50|100/100',
      '|turn|1',
      '|move|p2b: Clefable|Helping Hand|p2a: Snorlax',
      '|-singleturn|p2a: Snorlax|Helping Hand|[of] p2b: Clefable',
      '|move|p2a: Snorlax|Body Slam|p1a: Mew',
      '|-damage|p1a: Mew|60/100',
      '|turn|2',
      '|switch|p1b: Blissey|Blissey, L50|100/100',
      '|-end|p1b: Weezing|ability: Neutralizing Gas',
      '|move|p2a: Snorlax|Body Slam|p1a: Mew',
      '|-damage|p1a: Mew|30/100',
    ], 'helping-hand-gas');

    const hits = events.filter((event) => event.eventType !== 'speed').map((event) => [
      event.turn, !!event.attackerSide?.isHelpingHand, event.field?.neutralizingGas || null,
    ]);

    expect(hits).toEqual([[1, true, 'p1bweezing'], [2, false, null]]);
  });
});

describe('Illusion evidence', () => {
  const hit = (turn: number, attacker: string, move: string, hp: number) => [
    `|turn|${turn}`,
    `|move|p2a: ${attacker}|${move}|p1a: Vaporeon`,
    `|-damage|p1a: Vaporeon|${hp}/100`,
  ];

  it('checks native Hackmons Cup levels even without Team Preview', () => {
    const mew = {
      name: 'Mew',
      baseSpecies: 'Mew',
      baseStats: {
        hp: 100, atk: 100, def: 100, spa: 100, spd: 100, spe: 100,
      },
    };
    vi.stubGlobal('Dex', { forGen: () => ({ species: { get: () => mew } }) });

    try {
      const parseLevel = (tier: string, level: number, rules: string[] = []) => parseHackmonsInferenceEvents([
        `|tier|${tier}`,
        ...rules,
        `|switch|p2a: Mew|Mew, L${level}|100/100`,
      ]).pendingIllusionSlots;

      expect(parseLevel('[Gen 9] Hackmons Cup', 68)).toEqual([]);
      expect(parseLevel('[Gen 9] Hackmons Cup', 74)).toEqual(['p2a']);
      expect(parseLevel('[Gen 9] Pure Hackmons', 74)).toEqual([]);
      expect(parseLevel('[Gen 9] Hackmons Cup', 74, ['|rule|Illusion Level Mod: Illusion masks levels']))
        .toEqual([]);

      const levelOverride = ['|tier|[Gen 9] Hackmons Cup', '|switch|p2a: Mew|Mew, L50|100/100'];

      expect(parseHackmonsInferenceEvents(levelOverride, undefined, [{ details: 'Mew, L50' }]).pendingIllusionSlots)
        .toEqual([]);
      expect(parseHackmonsInferenceEvents([
        ...levelOverride,
        '|switch|p1a: Mew|Mew, L50|100/100',
        '|-ability|p1a: Mew|Pressure',
      ]).pendingIllusionSlots).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('withholds the mismatched preview level and assigns both earlier stints on reveal', () => {
    const original = [
      '|teamsize|p2|2',
      '|poke|p2|Zoroark, L74',
      '|poke|p2|Mew, L68',
      '|switch|p1a: Vaporeon|Vaporeon, L72|100/100',
      '|switch|p2a: Mew|Mew, L74|100/100',
      ...hit(1, 'Mew', 'Night Slash', 85),
    ];
    const before = parseHackmonsInferenceEvents(original, 'different-level-illusion');

    expect(before.events).toHaveLength(0);
    expect(before.pendingIllusionSlots).toEqual(['p2a']);

    const revealed = [
      ...original,
      '|switch|p2a: Mew|Mew, L68|100/100',
      '|-ability|p2a: Mew|Pressure',
      ...hit(2, 'Mew', 'Psyshock', 75),
      '|switch|p2a: Mew|Mew, L74|100/100',
      ...hit(3, 'Mew', 'Night Slash', 55),
      '|-boost|p2a: Mew|atk|2',
      '|move|p1a: Vaporeon|Scald|p2a: Mew',
      '|-damage|p2a: Mew|80/100',
      '|replace|p2a: Zoroark|Zoroark, L74',
      '|-end|p2a: Zoroark|Illusion',
      ...hit(4, 'Zoroark', 'Night Slash', 30),
      '|move|p1a: Vaporeon|Scald|p2a: Zoroark',
      '|-damage|p2a: Zoroark|65/100',
    ];
    const after = parseHackmonsInferenceEvents(revealed, 'different-level-illusion');

    expect(after).toEqual(parseHackmonsInferenceEvents(revealed));
    expect(after.pendingIllusionSlots).toEqual([]);
    expect(after.events.filter((event) => event.eventType !== 'speed')).toMatchObject([
      { attackerName: 'Zoroark', attackerSnapshot: { revealedAbility: 'Illusion' } },
      { attackerName: 'Mew', attackerSnapshot: { revealedAbility: 'Pressure' } },
      { attackerName: 'Zoroark', attackerSnapshot: { revealedAbility: 'Illusion' } },
      {
        defenderName: 'Zoroark', defenderBoosts: { atk: 2 }, startHp: 100, endHp: 80,
      },
      { attackerName: 'Zoroark', attackerBoosts: { atk: 2 } },
      {
        defenderName: 'Zoroark', defenderBoosts: { atk: 2 }, startHp: 80, endHp: 65,
      },
    ]);
    expect(after.events.find((event) => event.eventType === 'speed' && event.turn === 3)).toMatchObject({
      attackerName: 'Zoroark', defenderName: 'Vaporeon',
    });
  });

  it('alternates equal-level identities when two teammates switched directly into one another', () => {
    const { events } = parseHackmonsInferenceEvents([
      '|teamsize|p2|2',
      '|switch|p1a: Vaporeon|Vaporeon|100/100',
      '|switch|p2a: Mew|Mew|100/100',
      ...hit(1, 'Mew', 'Night Slash', 85),
      '|switch|p2a: Mew|Mew|100/100',
      ...hit(2, 'Mew', 'Psyshock', 75),
      '|switch|p2a: Mew|Mew|100/100',
      ...hit(3, 'Mew', 'Night Slash', 55),
      '|replace|p2a: Zoroark|Zoroark',
      '|-end|p2a: Zoroark|Illusion',
    ]);

    expect(events.map((event) => [event.attackerName, event.moveName])).toEqual([
      ['Zoroark', 'Night Slash'], ['Mew', 'Psyshock'], ['Zoroark', 'Night Slash'],
    ]);
  });

  it('keeps confirmed genuine hits and withholds an ambiguous same-level appearance', () => {
    const prefix = [
      '|teamsize|p2|6',
      '|switch|p1a: Vaporeon|Vaporeon|100/100',
      '|switch|p2a: Mew|Mew|100/100',
      ...hit(1, 'Mew', 'Night Slash', 85),
      '|switch|p2a: Raichu|Raichu|100/100',
      '|switch|p2a: Mew|Mew|100/100',
      '|-ability|p2a: Mew|Pressure',
      ...hit(2, 'Mew', 'Psyshock', 75),
      '|switch|p2a: Raichu|Raichu|100/100',
      '|switch|p2a: Mew|Mew|100/100',
      ...hit(3, 'Mew', 'Night Slash', 55),
    ];
    const before = parseHackmonsInferenceEvents(prefix, 'unresolved-illusion');

    expect(before.events.map((event) => event.attackerName)).toEqual(['Mew', 'Mew', 'Mew']);

    const after = parseHackmonsInferenceEvents([
      ...prefix,
      '|replace|p2a: Zoroark|Zoroark',
      '|-end|p2a: Zoroark|Illusion',
    ], 'unresolved-illusion');

    expect(after.events.map((event) => [event.attackerName, event.turn])).toEqual([
      ['Mew', 2], ['Zoroark', 3],
    ]);
    expect(after.ignoredEventCount).toBe(1);
  });
});

describe('residual Speed order', () => {
  const start = [
    '|gen|9',
    '|switch|p1a: Vaporeon|Vaporeon|100/100',
    '|switch|p2a: Mew|Mew|100/100',
    '|turn|1',
    '|',
    '|t:|100',
  ];

  it('uses the start of upkeep for weather order, independently of move order and later boosts', () => {
    const prefix = [
      ...start,
      '|move|p1a: Vaporeon|Sandstorm|p1a: Vaporeon',
      '|-weather|Sandstorm',
      '|move|p2a: Mew|Recover|p2a: Mew',
      '|-sidestart|p1: Player 1|move: Tailwind',
      '|',
      '|-weather|Sandstorm|[upkeep]',
      '|-damage|p2a: Mew|94/100|[from] Sandstorm',
    ];
    const log = [
      ...prefix,
      '|-boost|p1a: Vaporeon|spe|1|[from] item: Salac Berry',
      '|-damage|p1a: Vaporeon|94/100|[from] Sandstorm',
      '|upkeep',
      '|turn|2',
    ];
    const key = 'residual-upkeep-open-chunk';

    expect(parseHackmonsInferenceEvents(prefix, key).events.filter((event) => event.residualEffect)).toHaveLength(0);

    const parsed = parseHackmonsInferenceEvents(log, key);

    expect(parsed).toEqual(parseHackmonsInferenceEvents(log));
    expect(parsed.events).toHaveLength(2);
    expect(parsed.ignoredEventCount).toBe(0);
    expect(parsed.events.find((event) => event.residualEffect)).toMatchObject({
      eventType: 'speed',
      residualEffect: 'Sandstorm',
      attackerName: 'Mew',
      defenderName: 'Vaporeon',
      defenderBoosts: { spe: 0 },
      defenderSide: { isTailwind: true },
      field: { weather: 'Sand' },
      speedOrderSuppressed: false,
    });
  });

  it('reverses Trick Room order, compares matching residual groups, and preserves HP for direct hits', () => {
    const { events } = parseHackmonsInferenceEvents([
      ...start,
      '|-fieldstart|move: Trick Room',
      '|-weather|Hail',
      '|move|p2a: Mew|Water Gun|p1a: Vaporeon',
      '|-damage|p1a: Vaporeon|95/100',
      '|',
      '|-weather|Hail|[upkeep]',
      '|-damage|p1a: Vaporeon|89/100|[from] Hail',
      '|-damage|p2a: Mew|94/100|[from] Hail',
      '|-heal|p1a: Vaporeon|97/100|[from] item: Leftovers',
      '|-damage|p2a: Mew|82/100|[from] item: Black Sludge',
      '|-damage|p1a: Vaporeon|91/100 brn|[from] brn',
      '|-damage|p2a: Mew|76/100 tox|[from] psn',
      '|upkeep',
      '|turn|2',
      '|move|p1a: Vaporeon|Scald|p2a: Mew',
      '|-damage|p2a: Mew|58/100 tox',
    ]);
    const orders = events.filter((event) => event.residualEffect);

    expect(orders.map((event) => [event.residualEffect, event.attackerName, event.defenderName, event.trickRoom]))
      .toEqual([['Hail', 'Mew', 'Vaporeon', true], ['Leftovers / Black Sludge', 'Mew', 'Vaporeon', true]]);
    expect(orders[1].attackerSnapshot.heldItem).toBe('Black Sludge');
    expect(events.filter((event) => event.eventType !== 'speed')).toMatchObject([
      { moveName: 'Water Gun', recoilObserved: false },
      {
        moveName: 'Scald', startHp: 76, endHp: 58, damage: 18,
      },
    ]);
  });
});

describe('Tar Shot', () => {
  it('marks the target until it switches out', () => {
    const { events } = parseHackmonsInferenceEvents([
      '|gametype|singles',
      '|switch|p1a: Palkia|Palkia-Origin, L65|225/225',
      '|switch|p2a: Meltan|Meltan, L89|100/100',
      '|turn|1',
      '|move|p2a: Meltan|Tar Shot|p1a: Palkia',
      '|-unboost|p1a: Palkia|spe|1',
      '|-start|p1a: Palkia|Tar Shot',
      '|turn|2',
      '|move|p2a: Meltan|Fire Blast|p1a: Palkia',
      '|-resisted|p1a: Palkia',
      '|-damage|p1a: Palkia|164/225',
      '|turn|3',
      '|switch|p1a: Porygon|Porygon, L81|265/265',
      '|turn|4',
      '|switch|p1a: Palkia|Palkia-Origin, L65|164/225',
      '|move|p2a: Meltan|Fire Blast|p1a: Palkia',
      '|-resisted|p1a: Palkia',
      '|-damage|p1a: Palkia|140/225',
      '|turn|5',
    ]);

    expect(events.filter((event) => event.eventType !== 'speed').map((event) => !!event.defenderSnapshot?.tarShot)).toEqual([true, false]);
  });
});
