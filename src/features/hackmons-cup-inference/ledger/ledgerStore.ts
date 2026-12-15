import FileSaver from 'file-saver';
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
const MAX_BATTLES = 20;
const PERSIST_DELAY_MS = 1500;

// the newest log per battle, kept in memory even before the battle has an entry: a manual flag needs
// the log from before it existed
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

const persist = (): void => {
  clearTimeout(persistTimer);
  persistTimer = null;

  // localStorage shares a ~5MB origin quota with the Showdown client itself, so shed the oldest
  // battle until the write fits rather than lose the newest
  for (let max = MAX_BATTLES; max >= 1; max--) {
    ledger = capBattles(current(), max);

    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(ledger));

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

  schedulePersist();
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

  persist();
};

/** Downloads the whole ledger as one JSON file for `scripts/ledger-reconcile.mjs`. */
export const exportLedger = (): void => {
  persist();

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const payload = JSON.stringify({ ...current(), exportedAt: Date.now() });

  FileSaver.saveAs(new Blob([payload], { type: 'application/json' }), `bayesdex-ledger-${stamp}.json`);
};
