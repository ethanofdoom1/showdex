import FileSaver from 'file-saver';
import { env } from '@showdex/utils/core';
import { type HackmonsInferenceMap } from '../types';
import {
  type Ledger,
  type LedgerEntry,
  capBattles,
  collectAutoEntries,
  mergeAutoEntries,
} from './ledger';

/**
 * Private-build only: `BAYESDEX_LEDGER=true pnpm build:chrome`. Every other build dead-codes this out.
 */
export const isLedgerEnabled = (): boolean => process.env.BAYESDEX_LEDGER === 'true';

const STORAGE_KEY = 'bayesdex-ledger-v1';
// `pnpm ledger:serve` (scripts/ledger-sink.mjs): loopback only, and optional -- without it the ledger stays here
const SINK_URL = 'http://127.0.0.1:7788/ledger';
const SINK_RETRY_MS = 30_000;
const MAX_BATTLES = 20;
const PERSIST_DELAY_MS = 1500;

// the newest log per battle, kept in memory even before the battle has an entry: a manual flag needs
// the log from before it existed
const autoExported = new Map<string, number>();

const liveLogs = new Map<string, { format: string; stepQueue: string[]; ownTeam?: Record<string, unknown>[]; }>();

const load = (): Ledger => {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || 'null') as Ledger;

    if (parsed?.version === 1 && parsed.battles) {
      return parsed;
    }
  } catch {
    // an unreadable ledger starts over; it is a diagnostic aid, not data of record
  }

  return { version: 1, battles: {} };
};

let ledger: Ledger = null;
let persistTimer: ReturnType<typeof setTimeout> = null;

const current = (): Ledger => {
  ledger ??= load();

  return ledger;
};

export type LedgerSinkStatus = 'idle' | 'synced' | 'offline';

// battle id -> the `updated` the sink has not yet accepted; a battle changed while a send is in flight stays here
const unsent = new Map<string, number>();
let sinkStatus: LedgerSinkStatus = 'idle';
let sinkSending = false;
let sinkRetryAt = 0;

/** Whether the last attempt to hand battles to the local sink worked, for the panel's label. */
export const getLedgerSinkStatus = (): LedgerSinkStatus => sinkStatus;

const pushToSink = async (force = false): Promise<void> => {
  if (!unsent.size || sinkSending || (!force && Date.now() < sinkRetryAt)) {
    return;
  }

  const sending = new Map(unsent);
  const battles = Object.fromEntries([...sending.keys()].map((id) => [id, current().battles[id]]).filter(([, battle]) => !!battle));

  sinkSending = true;

  try {
    // text/plain keeps this a simple request: no CORS preflight for a page talking to loopback
    const response = await fetch(SINK_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ version: 1, battles }) });

    if (!response.ok) {
      throw new Error(`sink answered ${response.status}`);
    }

    sending.forEach((updated, id) => {
      if (unsent.get(id) === updated) {
        unsent.delete(id);
      }
    });
    sinkStatus = 'synced';
  } catch {
    sinkStatus = 'offline';
    sinkRetryAt = Date.now() + SINK_RETRY_MS;
  } finally {
    sinkSending = false;
  }
};

const persist = (): void => {
  clearTimeout(persistTimer);
  persistTimer = null;

  // localStorage shares a ~5MB origin quota with the Showdown client itself, so shed the oldest
  // battle until the write fits rather than lose the newest
  for (let max = MAX_BATTLES; max >= 1; max--) {
    ledger = capBattles(current(), max);

    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(ledger));
      void pushToSink();

      return;
    } catch {
      // quota: retry with one battle fewer
    }
  }
};

const schedulePersist = (): void => {
  if (persistTimer === null) {
    persistTimer = setTimeout(persist, PERSIST_DELAY_MS);
  }
};

/**
 * Downloads the whole ledger as one JSON file for `scripts/ledger-reconcile.mjs`. The file says what made it
 * (`trigger`: the Export button or the battle ending) and which build, so a stale install can be told apart.
 */
export const exportLedger = (trigger: 'manual' | 'auto' = 'manual'): void => {
  persist();

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const payload = JSON.stringify({
    ...current(),
    exportedAt: Date.now(),
    trigger,
    build: env('build-name') || null,
  });

  FileSaver.saveAs(new Blob([payload], { type: 'application/json' }), `bayesdex-ledger-${stamp}.json`);
};

/**
 * Called after every inference sync. Records the standing unexplained outliers/errors, and keeps the
 * battle's stored log current once it has any entry.
 */
export const observeLedger = (
  battleId: string,
  format: string,
  stepQueue: string[],
  inference: HackmonsInferenceMap,
  ownTeam?: Record<string, unknown>[],
): void => {
  if (!isLedgerEnabled() || !battleId) {
    return;
  }

  liveLogs.set(battleId, { format, stepQueue, ownTeam });

  const now = Date.now();
  const battle = current().battles[battleId];
  const auto = collectAutoEntries(inference, now);

  if (!battle && !auto.length) {
    return;
  }

  current().battles[battleId] = {
    battleId,
    format,
    firstSeen: battle?.firstSeen ?? now,
    updated: now,
    stepQueue,
    ownTeam: ownTeam?.length ? ownTeam : battle?.ownTeam,
    entries: mergeAutoEntries(battle?.entries || [], auto, now),
  };

  unsent.set(battleId, now);
  schedulePersist();

  // the battle just ended with something worth reconciling: hand it over without a click. The file holds the
  // whole ledger, so a missed one is covered by the next (reconcile merges them idempotently)
  const over = stepQueue.some((line) => line.startsWith('|win|') || line.startsWith('|tie'));
  const { entries } = current().battles[battleId];

  if (over && entries.length && autoExported.get(battleId) !== entries.length) {
    autoExported.set(battleId, entries.length);
    exportLedger('auto');
  }
};

/**
 * A hand-made entry: something the user noticed that no automatic check names. `detail` is whatever
 * the caller can see of the current inference.
 */
export const flagLedger = (
  battleId: string,
  entry: Pick<LedgerEntry, 'turn' | 'pokemonId' | 'species' | 'note' | 'detail'>,
  format = '',
): void => {
  if (!isLedgerEnabled() || !battleId) {
    return;
  }

  const now = Date.now();
  const live = liveLogs.get(battleId);
  const battle = current().battles[battleId];

  current().battles[battleId] = {
    battleId,
    format: battle?.format || live?.format || format,
    firstSeen: battle?.firstSeen ?? now,
    updated: now,
    stepQueue: live?.stepQueue || battle?.stepQueue || [],
    ownTeam: live?.ownTeam?.length ? live.ownTeam : battle?.ownTeam,
    entries: [
      ...(battle?.entries || []),
      {
        ...entry, key: `manual:${now}`, kind: 'manual', firstSeen: now,
      },
    ],
  };

  unsent.set(battleId, now);
  persist();
  // a flag is the thing worth having right away, so it does not wait out a failed attempt's pause
  void pushToSink(true);
};
