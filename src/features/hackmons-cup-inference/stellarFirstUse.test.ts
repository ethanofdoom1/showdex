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

// The real simulator is the oracle for what Stellar does: a Stunfisk-Galar that terastallized into Stellar
// Pecks (Flying, not one of its types) a bulky target three times. Only the first use of the type is boosted
// (1.2x), and its base power is raised to 60 (Peck is 35); @smogon/calc models both behind `isStellarFirstUse`.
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

const set = (species: string, moves: string[], extra: Record<string, unknown> = {}) => ({
  species,
  level: 75,
  ability: 'Sturdy',
  item: '',
  moves,
  evs: stats(0, 252, 0),
  ivs: stats(31, 31, 31, 31),
  nature: 'Serious',
  ...extra,
});

// p2's HP after each of p1's three Pecks, with the crit flag of each
const peck = async (seed: number[]) => {
  const { BattleStream, getPlayerStreams, Teams } = sim;
  const streams = getPlayerStreams(new BattleStream());
  const lines: string[] = [];

  void (async () => {
    for await (const chunk of streams.p2) {
      lines.push(...String(chunk).split('\n'));
    }
  })();

  const send = (c1: string, c2: string) => {
    streams.p1.write(c1);
    streams.p2.write(c2);

    return new Promise((resolve) => { setTimeout(resolve, 150); });
  };

  streams.omniscient.write(`>start ${JSON.stringify({ formatid: 'gen9hackmonscup', seed })}
>player p1 ${JSON.stringify({ name: 'A', team: Teams.pack([set('Stunfisk-Galar', ['Peck'], { teraType: 'Stellar' })]) })}
>player p2 ${JSON.stringify({
    name: 'B',
    team: Teams.pack([set('Blissey', ['Celebrate'], { level: 100, evs: stats(252, 0, 252) })]),
  })}`);
  await new Promise((resolve) => { setTimeout(resolve, 150); });
  await send('move 1 terastallize', 'move 1');
  await send('move 1', 'move 1');
  await send('move 1', 'move 1');

  const hits: { damage: number; crit: boolean; }[] = [];
  let hp = 714;

  lines.forEach((line, i) => {
    const match = /^\|-damage\|p2a: Blissey\|(\d+)\/714/.exec(line);

    if (match) {
      hits.push({ damage: hp - Number(match[1]), crit: lines[i - 1]?.startsWith('|-crit|') });
      hp = Number(match[1]);
    }
  });

  return hits;
};

describe.skipIf(!sim)('Stellar first use, against the real simulator', () => {
  const gen = Generations.get(9);
  const range = (firstUse: boolean) => {
    const result = calculate(
      gen,
      new Pokemon(gen, 'Stunfisk-Galar', {
        level: 75,
        nature: 'Serious',
        evs: { atk: 252 },
        teraType: 'Stellar',
        ability: 'Sturdy',
      }),
      new Pokemon(gen, 'Blissey', {
        level: 100,
        nature: 'Serious',
        evs: { hp: 252, def: 252 },
        ability: 'Sturdy',
      }),
      new Move(gen, 'Peck', { isStellarFirstUse: firstUse }),
      new Field(),
    );
    const damage = (result.damage as number[]).filter((value) => typeof value === 'number');

    return [Math.min(...damage), Math.max(...damage)];
  };

  it('puts the first Peck inside the boosted range and the later ones inside the plain one, never the other way', async () => {
    const boosted = range(true);
    const plain = range(false);
    const firsts: number[] = [];
    const laters: number[] = [];

    for (let i = 1; i <= 8; i++) {
      // eslint-disable-next-line no-await-in-loop
      const hits = await peck([i, 2, 3, 4]);

      if (hits.length === 3 && hits.every(({ crit }) => !crit)) {
        firsts.push(hits[0].damage);
        laters.push(hits[1].damage, hits[2].damage);
      }
    }

    expect(firsts.length).toBeGreaterThanOrEqual(3);
    expect(firsts.every((damage) => damage >= boosted[0] && damage <= boosted[1])).toBe(true);
    expect(laters.every((damage) => damage >= plain[0] && damage <= plain[1])).toBe(true);
    // and the two ranges really are different ones: the control that makes the checks above mean something
    expect(boosted[0]).toBeGreaterThan(plain[1]);
  }, 60_000);
});
