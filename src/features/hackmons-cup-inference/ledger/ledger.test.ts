import { describe, expect, it } from 'vitest';
import { type HackmonsInferenceMap } from '../types';
import {
  type Ledger,
  type LedgerEntry,
  capBattles,
  collectAutoEntries,
  mergeAutoEntries,
} from './ledger';

const inference = {
  mew: {
    ignoredEventCount: 0,
    assumptions: {},
    events: [
      {
        id: 'e1', attackerName: 'Garchomp', defenderName: 'Mew', rawLine: '|-damage|p2a: Mew|40/100',
      },
      {
        id: 'e2', attackerName: 'Mew', defenderName: 'Gengar', rawLine: '|-damage|p1a: Gengar|10/100',
      },
    ],
    estimate: {
      nature: 'Adamant',
      evs: {},
      ivs: {},
      confidence: 'low',
      matches: [
        {
          eventId: 'e1', turn: 2, moveName: 'Earthquake', observedDamage: 60,
        },
        {
          eventId: 'e2', turn: 3, moveName: 'Body Slam', observedDamage: 90, error: 'calc threw',
        },
      ],
      unexplainedOutliers: [
        {
          eventId: 'e1', turn: 2, moveName: 'Earthquake', relation: 'defender', outlier: 'too-low', suspects: [],
        },
      ],
    },
  },
} as unknown as HackmonsInferenceMap;

const outlierKey = 'outlier:mew:e1';

describe('collectAutoEntries', () => {
  it('names the mon from the side the outlier is on, and keeps the log line that produced it', () => {
    const entries = collectAutoEntries(inference, 100);
    const outlier = entries.find((e) => e.key === outlierKey);

    expect(outlier.kind).toBe('unexplained-outlier');
    expect(outlier.species).toBe('Mew');
    expect(outlier.detail.rawLine).toBe('|-damage|p2a: Mew|40/100');
  });

  it('records a calc error as its own entry and nothing for clean matches', () => {
    const entries = collectAutoEntries(inference, 100);

    expect(entries.map((e) => e.key).sort()).toEqual(['error:mew:e2', outlierKey]);
  });

  it('records nothing for a mon with no estimate', () => {
    expect(collectAutoEntries({ x: { events: [], estimate: null } } as unknown as HackmonsInferenceMap, 1)).toEqual([]);
  });
});

describe('mergeAutoEntries', () => {
  const manual: LedgerEntry = {
    key: 'manual:5', kind: 'manual', firstSeen: 5, note: 'speed bound wrong', detail: {},
  };

  it('keeps firstSeen and refreshes detail while an entry still stands', () => {
    const [stored] = collectAutoEntries(inference, 100);
    const refreshed = { ...stored, firstSeen: 200, detail: { ...stored.detail, marker: 'new' } };
    const [merged] = mergeAutoEntries([stored], [refreshed], 200);

    expect(merged.firstSeen).toBe(100);
    expect(merged.detail.marker).toBe('new');
    expect(merged.resolvedAt).toBeUndefined();
  });

  it('marks an entry resolved when it vanishes, clears that when it returns, and never touches manual entries', () => {
    const stored = collectAutoEntries(inference, 100);
    const gone = mergeAutoEntries([...stored, manual], [], 300);

    expect(gone.filter((e) => e.kind !== 'manual').every((e) => e.resolvedAt === 300)).toBe(true);
    expect(gone.find((e) => e.kind === 'manual')).toBe(manual);

    // a later sync must not move the resolve time
    expect(mergeAutoEntries(gone, [], 400).find((e) => e.key === outlierKey).resolvedAt).toBe(300);

    const back = mergeAutoEntries(gone, collectAutoEntries(inference, 500), 500);

    expect(back.find((e) => e.key === outlierKey).resolvedAt).toBeUndefined();
    expect(back.find((e) => e.key === outlierKey).firstSeen).toBe(100);
  });

  it('appends an entry it has not seen before', () => {
    expect(mergeAutoEntries([], collectAutoEntries(inference, 100), 100)).toHaveLength(2);
  });
});

describe('capBattles', () => {
  const battle = (id: string, updated: number) => ({
    battleId: id, format: 'f', firstSeen: 0, updated, stepQueue: [], entries: [],
  });
  const ledger: Ledger = { version: 1, battles: { a: battle('a', 1), b: battle('b', 3), c: battle('c', 2) } };

  it('drops the least recently updated battles', () => {
    expect(Object.keys(capBattles(ledger, 2).battles).sort()).toEqual(['b', 'c']);
  });

  it('leaves a ledger within the cap as it is', () => {
    expect(capBattles(ledger, 3)).toBe(ledger);
  });
});
