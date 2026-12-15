import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { type HackmonsInferenceMap } from '../types';

// The build's ledger store talking to the real sink server over real HTTP on loopback (only the port differs
// from production's), writing into a temporary directory.
const scripts = path.resolve(__dirname, '../../../../scripts');
const BATTLE = 'battle-gen9hackmonscup-1234567890-abcdefghijklmnopqrstuvwxyz0123';

describe('the live ledger sink', () => {
  const storage = new Map<string, string>();
  const realFetch = globalThis.fetch;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ledger-sink-'));
  let server: Server;
  let port = 0;
  let store: typeof import('./ledgerStore');
  let sinkUp = true;

  const post = (body: unknown, headers: Record<string, string> = {}) => realFetch(`http://127.0.0.1:${port}/ledger`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', ...headers },
    body: JSON.stringify(body),
  });
  const battle = (id: string, extra: Record<string, unknown> = {}) => ({
    version: 1,
    battles: {
      [id]: {
        battleId: id,
        format: 'gen9hackmonscup',
        firstSeen: 1,
        updated: 2,
        stepQueue: ['|gen|9', '|turn|1'],
        entries: [],
        ...extra,
      },
    },
  });

  beforeAll(async () => {
    const { createSink } = await import(/* @vite-ignore */ pathToFileURL(path.join(scripts, 'ledger-sink.mjs')).href);

    server = createSink(dir);
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    port = (server.address() as AddressInfo).port;

    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => { storage.set(key, value); },
      },
    });
    // production posts to 127.0.0.1:7788; the stand-in only moves the port, and can be switched off
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => (
      sinkUp ? realFetch(url.replace(':7788', `:${port}`), init) : Promise.reject(new TypeError('connection refused'))
    ));
    vi.stubEnv('BAYESDEX_LEDGER', 'true');
    store = await import('./ledgerStore');
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await new Promise((resolve) => { server.close(resolve); });
    rmSync(dir, { recursive: true, force: true });
  });

  const settle = () => new Promise((resolve) => { setTimeout(resolve, 150); });

  it('saves a flagged battle to disk as it happens: ledger, log and our team', async () => {
    store.observeLedger(
      BATTLE,
      'gen9hackmonscup',
      ['|gen|9', '|turn|1'],
      {} as HackmonsInferenceMap,
      [{ ident: 'p2: Nuzleaf', stats: { spe: 141 } }],
    );
    store.flagLedger(BATTLE, {
      turn: 1,
      species: 'Conkeldurr',
      note: 'why is it faster',
      detail: {},
    });
    await settle();

    const saved = JSON.parse(readFileSync(path.join(dir, 'ledger.json'), 'utf8'));

    expect(store.getLedgerSinkStatus()).toBe('synced');
    expect(saved.battles[BATTLE].entries.map((entry: { note: string; }) => entry.note)).toEqual(['why is it faster']);
    expect(readFileSync(path.join(dir, 'logs', `${BATTLE}.log`), 'utf8')).toBe('|gen|9\n|turn|1\n');
    expect(JSON.parse(readFileSync(path.join(dir, 'logs', `${BATTLE}.team.json`), 'utf8'))).toEqual([{ ident: 'p2: Nuzleaf', stats: { spe: 141 } }]);
  });

  it('keeps what a stopped sink missed and delivers it on the next flag', async () => {
    sinkUp = false;
    store.flagLedger(BATTLE, {
      turn: 2,
      species: 'Conkeldurr',
      note: 'second flag, sink off',
      detail: {},
    });
    await settle();
    expect(store.getLedgerSinkStatus()).toBe('offline');
    expect(JSON.parse(readFileSync(path.join(dir, 'ledger.json'), 'utf8')).battles[BATTLE].entries).toHaveLength(1);

    sinkUp = true;
    store.flagLedger(BATTLE, {
      turn: 3,
      species: 'Conkeldurr',
      note: 'third flag, sink back',
      detail: {},
    });
    await settle();
    expect(store.getLedgerSinkStatus()).toBe('synced');
    expect(JSON.parse(readFileSync(path.join(dir, 'ledger.json'), 'utf8')).battles[BATTLE].entries).toHaveLength(3);
  });

  it('refuses a battle id that is not a Showdown battle id, a foreign origin, and junk', async () => {
    const before = readFileSync(path.join(dir, 'ledger.json'), 'utf8');
    const escaping = '../../escaped';

    await post(battle(escaping));
    expect((await post(battle(BATTLE), { Origin: 'https://example.com' })).status).toBe(403);
    expect((await post({ nonsense: true })).status).toBe(400);
    expect(existsSync(path.join(dir, '..', 'escaped.log'))).toBe(false);
    expect(readFileSync(path.join(dir, 'ledger.json'), 'utf8')).toBe(before);
  });
});

describe('pruning the ledger', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ledger-prune-'));
  const DAY = 86_400_000;
  const now = Date.UTC(2026, 11, 20);
  const entry = (key: string, extra: Record<string, unknown> = {}) => ({
    key,
    kind: 'unexplained-outlier',
    firstSeen: 0,
    detail: {},
    ...extra,
  });
  const mk = (id: string, ageDays: number, entries: unknown[]) => ({
    battleId: id,
    format: 'gen9hackmonscup',
    firstSeen: 0,
    updated: now - ageDays * DAY,
    stepQueue: ['|turn|1'],
    entries,
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('drops old battles with nothing left to review, and keeps anything unreviewed however old', async () => {
    const lib = await import(/* @vite-ignore */ pathToFileURL(path.join(scripts, 'lib/ledger-files.mjs')).href);
    const old = 'battle-gen9hackmonscup-1-aaaaaaaaaaaaaaaa';
    const names = {
      explained: `${old}1`,
      reviewed: `${old}2`,
      openOld: `${old}3`,
      flagOld: `${old}4`,
      explainedYoung: `${old}5`,
    };
    const master = {
      version: 1,
      battles: {
        [names.explained]: mk(names.explained, 30, [entry('a', { resolvedAt: 5 })]),
        [names.reviewed]: mk(names.reviewed, 30, [entry('b'), entry('m', { kind: 'manual' })]),
        [names.openOld]: mk(names.openOld, 90, [entry('c')]),
        [names.flagOld]: mk(names.flagOld, 90, [entry('d', { kind: 'manual' })]),
        [names.explainedYoung]: mk(names.explainedYoung, 2, [entry('e', { resolvedAt: 5 })]),
      },
    };
    const ledger = lib.openLedger(dir);

    ledger.master = master;
    writeFileSync(path.join(dir, 'reviewed.json'), JSON.stringify([`${names.reviewed}|b`, `${names.reviewed}|m`]));
    Object.values(master.battles).forEach((b) => lib.writeBattleFiles(dir, b));
    writeFileSync(path.join(dir, 'logs', 'battle-gen9hackmonscup-9-orphan.log'), 'x');

    const dry = lib.pruneLedger(ledger, { days: 14, now, dryRun: true });

    expect(dry.battles.sort()).toEqual([names.explained, names.reviewed].sort());
    expect(Object.keys(ledger.master.battles)).toHaveLength(5);

    lib.pruneLedger(ledger, { days: 14, now });
    expect(Object.keys(ledger.master.battles).sort()).toEqual([names.openOld, names.flagOld, names.explainedYoung].sort());
    expect(existsSync(path.join(dir, 'logs', `${names.explained}.log`))).toBe(false);
    expect(existsSync(path.join(dir, 'logs', `${names.openOld}.log`))).toBe(true);
    expect(existsSync(path.join(dir, 'logs', 'battle-gen9hackmonscup-9-orphan.log'))).toBe(false);
    expect(Object.keys(JSON.parse(readFileSync(path.join(dir, 'ledger.json'), 'utf8')).battles)).toHaveLength(3);
  });
});

describe('reconcile ingesting the exports the build downloads', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ledger-ingest-'));
  const downloads = path.join(root, 'Downloads');
  const dir = path.join(root, 'ledger');
  const run = () => execFileSync('node', [path.join(scripts, 'ledger-reconcile.mjs')], {
    env: { ...process.env, LEDGER_DIR: dir, LEDGER_DOWNLOADS: downloads },
  }).toString();

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('merges them, files them under imported/, leaves other files alone, and has nothing to redo next time', () => {
    mkdirSync(downloads, { recursive: true });

    const id = 'battle-gen9hackmonscup-55-flaggedbattle0000000000';
    const exported = {
      version: 1,
      battles: {
        [id]: {
          battleId: id,
          format: 'gen9hackmonscup',
          firstSeen: 1,
          updated: 2,
          stepQueue: ['|gen|9', '|turn|1'],
          entries: [{
            key: 'manual:1',
            kind: 'manual',
            firstSeen: 1,
            note: 'why is it faster',
            detail: {},
          }],
        },
      },
    };

    writeFileSync(path.join(downloads, 'bayesdex-ledger-2026-12-15T00-00-00-000Z.json'), JSON.stringify(exported));
    writeFileSync(path.join(downloads, 'unrelated.json'), '{}');

    expect(run()).toContain('why is it faster');
    expect(existsSync(path.join(downloads, 'bayesdex-ledger-2026-12-15T00-00-00-000Z.json'))).toBe(false);
    expect(existsSync(path.join(dir, 'imported', 'bayesdex-ledger-2026-12-15T00-00-00-000Z.json'))).toBe(true);
    expect(existsSync(path.join(downloads, 'unrelated.json'))).toBe(true);
    expect(existsSync(path.join(dir, 'logs', `${id}.log`))).toBe(true);

    // the report still lists the flag (it is unreviewed), though nothing was left in Downloads to read
    expect(run()).toContain('why is it faster');
  });
});
