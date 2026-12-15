import { describe, expect, it } from 'vitest';
import {
  Field, Generations, Move, Pokemon, calculate,
} from '@smogon/calc';
import { buildModifierSelectionPayload } from './modifierSelection';
import { HackmonsPlaceholderItem, isItemUnknown, placeholderItemAtEvent } from './placeholderItem';

const hit = (
  gen: number,
  move: string,
  attackerItem: string | undefined,
  defenderItem: string | undefined,
  attacker = 'Garchomp',
  defender = 'Blissey',
): number => {
  const g = Generations.get(gen as 3);
  const result = calculate(
    g,
    new Pokemon(g, attacker, {
      item: attackerItem,
      level: 100,
      evs: {
        hp: 0, atk: 252, def: 0, spa: 252, spd: 0, spe: 0,
      },
    }),
    new Pokemon(g, defender, { item: defenderItem, level: 100 }),
    new Move(g, move),
    new Field(),
  );
  const range = result.range();

  return range[1] || 0;
};

// the Hackmons Cup gens (gen7/8/9hackmonscup)
const gens = [7, 8, 9];

describe('the placeholder item in the calc', () => {
  it.each(gens)('is inert in gen %i: the same damage as holding nothing, as attacker and as defender', (gen) => {
    const item = HackmonsPlaceholderItem;

    const bare = hit(gen, 'Earthquake', undefined, undefined, 'Salamence');

    expect(bare).toBeGreaterThan(0);
    expect(hit(gen, 'Earthquake', item, undefined, 'Salamence')).toBe(bare);
    expect(hit(gen, 'Earthquake', undefined, item, 'Salamence')).toBe(bare);
  });

  it.each(gens)('lets Knock Off take its x1.5 on a holder in gen %i', (gen) => {
    const held = hit(gen, 'Knock Off', undefined, HackmonsPlaceholderItem);
    const bare = hit(gen, 'Knock Off', undefined, undefined);

    expect(held / bare).toBeCloseTo(1.5, 1);
  });

  it.each(gens)('does not double Acrobatics for a holder in gen %i', (gen) => {
    const held = hit(gen, 'Acrobatics', HackmonsPlaceholderItem, undefined, 'Cinccino');
    const bare = hit(gen, 'Acrobatics', undefined, undefined, 'Cinccino');

    expect(bare / held).toBeCloseTo(2, 1);
  });

  it.each([8, 9])('lets Poltergeist land on a holder in gen %i (and not on an empty-handed target)', (gen) => {
    // Mew, not the default Blissey: a Normal type is immune to Ghost whatever it holds
    expect(hit(gen, 'Poltergeist', undefined, undefined, 'Dragapult', 'Mew')).toBe(0);
    expect(hit(gen, 'Poltergeist', undefined, HackmonsPlaceholderItem, 'Dragapult', 'Mew')).toBeGreaterThan(0);
  });
});

describe('when the placeholder applies', () => {
  const unknown = { source: 'client' as const, item: '' as never, prevItem: '' as never };

  it('applies to a client-seen mon with nothing revealed, and only then', () => {
    expect(isItemUnknown(unknown)).toBe(true);
    expect(isItemUnknown({ ...unknown, item: 'Leftovers' as never })).toBe(false);
    expect(isItemUnknown({ ...unknown, prevItem: 'Leftovers' as never })).toBe(false);
    // our own mon's empty item is a fact: it holds nothing
    expect(isItemUnknown({ ...unknown, source: 'server' as const })).toBe(false);
    expect(isItemUnknown(undefined)).toBe(false);
  });

  it('yields to what the event itself says about the item', () => {
    expect(placeholderItemAtEvent(unknown, undefined)).toBe('Bluk Berry');
    expect(placeholderItemAtEvent(unknown, { itemLost: true })).toBeNull();
    expect(placeholderItemAtEvent(unknown, { heldItem: null })).toBeNull();
    expect(placeholderItemAtEvent(unknown, { heldItem: 'Choice Band' })).toBeNull();
    expect(placeholderItemAtEvent(unknown, { consumedItem: 'Occa Berry' })).toBeNull();
  });
});

describe('Apply payload', () => {
  const none = { selection: { dirtyAbility: null, dirtyItem: null }, candidateSpread: { evs: {}, ivs: {}, nature: 'Adamant' } } as never;
  const vest = { selection: { dirtyAbility: null, dirtyItem: 'Assault Vest' }, candidateSpread: { evs: {}, ivs: {}, nature: 'Adamant' } } as never;
  const unknown = { source: 'client' as const, item: '' as never, prevItem: '' as never };

  it('writes the placeholder for a mon whose item is unknown, never over a chosen item hypothesis', () => {
    expect(buildModifierSelectionPayload(none, unknown).dirtyItem).toBe('Bluk Berry');
    expect(buildModifierSelectionPayload(vest, unknown).dirtyItem).toBe('Assault Vest');
  });

  it('writes none for a mon whose item is known', () => {
    expect(buildModifierSelectionPayload(none, { ...unknown, item: 'Leftovers' as never }).dirtyItem).toBeNull();
    expect(buildModifierSelectionPayload(none, undefined).dirtyItem).toBeNull();
  });
});
