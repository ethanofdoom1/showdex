import { createRequire } from 'node:module';
import path from 'node:path';
import {
  Field,
  Generations,
  Move,
  Pokemon,
  calculate,
} from '@smogon/calc';
import { describe, expect, it } from 'vitest';

// The real simulator is the oracle for the Metronome item: a holder's Nth consecutive use of the same move does
// (1 + 0.2 * (N - 1))x damage, capped at 2x. @smogon/calc takes that as `timesUsedWithMetronome` = the number of
// earlier consecutive uses, which is what the parser records per hit as `attackerMoveRepeatCount`.
const sim = (() => {
  try {
    return createRequire(path.resolve(__dirname, '../../../../pokemon-showdown/package.json'))('./dist/sim');
  } catch {
    return null;
  }
})();

const stats = (hp: number, atk: number, def: number, fill = 0) => ({
  hp,
  atk,
  def,
  spa: fill,
  spd: fill,
  spe: fill,
});

const six = async (seed: number[]) => {
  const { BattleStream, getPlayerStreams, Teams } = sim;
  const streams = getPlayerStreams(new BattleStream());
  const lines: string[] = [];

  void (async () => {
    for await (const chunk of streams.p2) {
      lines.push(...String(chunk).split('\n'));
    }
  })();

  const team = (species: string, move: string, extra: Record<string, unknown>) => Teams.pack([{
    species,
    level: 86,
    ability: 'Sturdy',
    item: '',
    moves: [move],
    nature: 'Serious',
    ivs: stats(31, 31, 31, 31),
    ...extra,
  }]);

  streams.omniscient.write(`>start ${JSON.stringify({ formatid: 'gen9hackmonscup', seed })}
>player p1 ${JSON.stringify({ name: 'A', team: team('Drilbur', 'Hyper Voice', { item: 'Metronome', evs: { ...stats(0, 0, 0), spa: 252 } }) })}
>player p2 ${JSON.stringify({ name: 'B', team: team('Blissey', 'Celebrate', { level: 100, evs: { ...stats(252, 0, 0), spd: 252 } }) })}`);

  const turn = () => new Promise<void>((resolve) => {
    streams.p1.write('move 1');
    streams.p2.write('move 1');
    setTimeout(resolve, 120);
  });

  await new Promise((resolve) => { setTimeout(resolve, 150); });

  for (let i = 0; i < 6; i++) {
    // eslint-disable-next-line no-await-in-loop
    await turn();
  }

  const hits: number[] = [];
  let hp = 714;

  lines.forEach((line) => {
    const match = /^\|-damage\|p2a: Blissey\|(\d+)\/714/.exec(line);

    if (match) {
      hits.push(hp - Number(match[1]));
      hp = Number(match[1]);
    }
  });

  // a critical hit is a different multiplier; those seeds say nothing about the streak
  return lines.some((line) => line.startsWith('|-crit|')) ? [] : hits;
};

describe.skipIf(!sim)('the Metronome item, against the real simulator', () => {
  const gen = Generations.get(9);
  const range = (earlierUses: number) => {
    const { damage } = calculate(
      gen,
      new Pokemon(gen, 'Drilbur', {
        level: 86,
        nature: 'Serious',
        evs: { spa: 252 },
        item: 'Metronome',
        ability: 'Sturdy',
      }),
      new Pokemon(gen, 'Blissey', {
        level: 100,
        nature: 'Serious',
        evs: { hp: 252, spd: 252 },
        ability: 'Sturdy',
      }),
      new Move(gen, 'Hyper Voice', { timesUsedWithMetronome: earlierUses }),
      new Field(),
    );
    const rolls = (damage as number[]).filter((value) => typeof value === 'number');

    return [Math.min(...rolls), Math.max(...rolls)];
  };

  it('puts the hit after n earlier consecutive uses inside the calc\'s range for n, and no other hit inside another n\'s', async () => {
    const ranges = [0, 1, 2, 3, 4, 5].map(range);
    const runs: number[][] = [];

    for (let i = 1; i <= 6; i++) {
      // eslint-disable-next-line no-await-in-loop
      runs.push(await six([i, 2, 3, 4]));
    }

    const complete = runs.filter((hits) => hits.length === 6);

    expect(complete.length).toBeGreaterThanOrEqual(3);

    complete.forEach((hits) => {
      hits.forEach((damage, earlierUses) => {
        expect(damage).toBeGreaterThanOrEqual(ranges[earlierUses][0]);
        expect(damage).toBeLessThanOrEqual(ranges[earlierUses][1]);
      });
    });

    // and the ramp is real: the fifth earlier use's range sits entirely above the first hit's
    expect(ranges[5][0]).toBeGreaterThan(ranges[0][1]);
  }, 90_000);
});
