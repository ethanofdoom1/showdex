import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { type HackmonsInferenceMap } from '../types';

const saveAs = vi.hoisted(() => vi.fn());

vi.mock('file-saver', () => ({ default: { saveAs } }));

// the store keeps a battle's log in localStorage; a stubbed one is all it needs to run here
describe('the field ledger store', () => {
  const storage = new Map<string, string>();
  let store: typeof import('./ledgerStore');

  beforeAll(async () => {
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => { storage.set(key, value); },
      },
    });
    vi.stubEnv('BAYESDEX_LEDGER', 'true');
    store = await import('./ledgerStore');
  }, 60_000);

  afterAll(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const team = [{
    ident: 'p2: Miltank',
    speciesForme: 'Miltank',
    level: 74,
    stats: { atk: 150, def: 160 },
  }];
  const read = () => JSON.parse(storage.get('bayesdex-ledger-v1') || '{}').battles?.['battle-x'];

  it('keeps our own team with the log, through a hand-made flag', () => {
    store.observeLedger('battle-x', 'gen9hackmonscup', ['|gen|9', '|turn|1'], {} as HackmonsInferenceMap, team);
    store.flagLedger('battle-x', {
      turn: 1,
      species: 'Mew',
      note: 'looks off',
      detail: {},
    });
    // the flag persists immediately
    expect(read()?.entries.map((entry: { kind: string; }) => entry.kind)).toEqual(['manual']);
    expect(read()?.ownTeam).toEqual(team);
    expect(read()?.stepQueue).toEqual(['|gen|9', '|turn|1']);
  });

  it('keeps the last known team when a later sync has none', () => {
    store.observeLedger('battle-x', 'gen9hackmonscup', ['|gen|9', '|turn|1', '|turn|2'], {} as HackmonsInferenceMap);
    store.flagLedger('battle-x', {
      turn: 2,
      species: 'Mew',
      note: 'again',
      detail: {},
    });
    expect(read()?.ownTeam).toEqual(team);
    expect(read()?.entries).toHaveLength(2);
  });

  it('downloads the ledger itself once, when a battle that has entries ends, and says so in the file', async () => {
    const log = ['|gen|9', '|turn|2'];

    saveAs.mockClear();
    store.observeLedger('battle-x', 'gen9hackmonscup', log, {} as HackmonsInferenceMap);
    expect(saveAs).not.toHaveBeenCalled();

    store.observeLedger('battle-x', 'gen9hackmonscup', [...log, '|win|someone'], {} as HackmonsInferenceMap);
    store.observeLedger('battle-x', 'gen9hackmonscup', [...log, '|win|someone', '|raw|rating'], {} as HackmonsInferenceMap);
    expect(saveAs).toHaveBeenCalledTimes(1);
    expect(saveAs.mock.calls[0][1]).toMatch(/^bayesdex-ledger-.*\.json$/);
    expect(JSON.parse(await saveAs.mock.calls[0][0].text()).trigger).toBe('auto');

    store.exportLedger();
    expect(JSON.parse(await saveAs.mock.calls[1][0].text()).trigger).toBe('manual');
    saveAs.mockClear();
    store.observeLedger('battle-x', 'gen9hackmonscup', [...log, '|win|someone', '|raw|rating', '|l|x'], {} as HackmonsInferenceMap);
    expect(saveAs).not.toHaveBeenCalled();

    // a battle that ends with nothing unexplained and no flag leaves no file behind
    store.observeLedger('battle-clean', 'gen9hackmonscup', [...log, '|win|someone'], {} as HackmonsInferenceMap);
    expect(saveAs).not.toHaveBeenCalled();
  });
});
