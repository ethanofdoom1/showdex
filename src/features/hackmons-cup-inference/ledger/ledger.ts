import { type HackmonsInferenceMap } from '../types';

/**
 * The private build's field ledger: what the inference could not explain, kept with the battle log
 * that produced it so the case can be replayed offline later.
 */
export type LedgerEntryKind = 'unexplained-outlier' | 'match-error' | 'manual';

export interface LedgerEntry {
  /** Stable identity within a battle, so a re-sync updates an entry instead of duplicating it. */
  key: string;
  kind: LedgerEntryKind;
  firstSeen: number;
  /**
   * Set once a later sync no longer reports an automatic entry (more evidence explained it).
   * Cleared if it comes back. An entry unresolved at battle end is the one worth reconciling.
   */
  resolvedAt?: number;
  turn?: number;
  pokemonId?: string;
  species?: string;
  note?: string;
  detail: Record<string, unknown>;
}

export interface LedgerBattle {
  battleId: string;
  format: string;
  firstSeen: number;
  updated: number;
  /** The whole protocol log as of `updated`: the input the parser replays. */
  stepQueue: string[];
  /**
   * What we knew of our own side as of `updated`: species, level, exact stats, ability, item, moves and spread.
   * The log cannot give these (they come from Showdown's request), and a replay needs them to judge any hit
   * on, or by, one of our Pokemon.
   */
  ownTeam?: Record<string, unknown>[];
  entries: LedgerEntry[];
}

export interface Ledger {
  version: 1;
  battles: Record<string, LedgerBattle>;
}

const autoKinds = new Set<LedgerEntryKind>(['unexplained-outlier', 'match-error']);

/**
 * Every unexplained outlier and every calc error currently standing in `inference`.
 *
 * * An outlier is "unexplained" in the sense of `HackmonsSpreadEstimate.unexplainedOutliers`: no
 *   adopted or possible modifier accounts for it.
 */
export const collectAutoEntries = (
  inference: HackmonsInferenceMap,
  now: number,
): LedgerEntry[] => {
  const entries: LedgerEntry[] = [];

  Object.entries(inference || {}).forEach(([pokemonId, state]) => {
    const { estimate, events = [] } = state || {};

    if (!estimate) {
      return;
    }

    const summary = {
      nature: estimate.nature,
      evs: estimate.evs,
      ivs: estimate.ivs,
      confidence: estimate.confidence,
      eventCount: events.length,
    };

    (estimate.unexplainedOutliers || []).forEach((outlier) => {
      const event = events.find((e) => e.id === outlier.eventId);

      entries.push({
        key: `outlier:${pokemonId}:${outlier.eventId}`,
        kind: 'unexplained-outlier',
        firstSeen: now,
        turn: outlier.turn,
        pokemonId,
        species: outlier.relation === 'attacker' ? event?.attackerName : event?.defenderName,
        detail: {
          ...outlier,
          rawLine: event?.rawLine,
          attackerName: event?.attackerName,
          defenderName: event?.defenderName,
          estimate: summary,
        },
      });
    });

    (estimate.matches || []).filter((match) => !!match.error).forEach((match) => {
      const event = events.find((e) => e.id === match.eventId);

      entries.push({
        key: `error:${pokemonId}:${match.eventId}`,
        kind: 'match-error',
        firstSeen: now,
        turn: match.turn,
        pokemonId,
        detail: {
          moveName: match.moveName,
          observedDamage: match.observedDamage,
          error: match.error,
          rawLine: event?.rawLine,
          attackerName: event?.attackerName,
          defenderName: event?.defenderName,
          estimate: summary,
        },
      });
    });
  });

  return entries;
};

/**
 * Folds the current automatic entries into a battle's stored ones: standing entries get their detail
 * refreshed (keeping `firstSeen`), vanished ones are marked resolved, new ones are appended. Manual
 * entries pass through untouched.
 */
export const mergeAutoEntries = (
  stored: LedgerEntry[],
  current: LedgerEntry[],
  now: number,
): LedgerEntry[] => {
  const standing = new Map(current.map((entry) => [entry.key, entry]));

  const merged = stored.map((entry) => {
    if (!autoKinds.has(entry.kind)) {
      return entry;
    }

    const fresh = standing.get(entry.key);

    if (fresh) {
      standing.delete(entry.key);

      return { ...fresh, firstSeen: entry.firstSeen };
    }

    return entry.resolvedAt ? entry : { ...entry, resolvedAt: now };
  });

  return [...merged, ...standing.values()];
};

/** Drops the least recently updated battles beyond `max`. */
export const capBattles = (
  ledger: Ledger,
  max: number,
): Ledger => {
  const ids = Object.keys(ledger.battles);

  if (ids.length <= max) {
    return ledger;
  }

  const keep = ids
    .sort((a, b) => ledger.battles[b].updated - ledger.battles[a].updated)
    .slice(0, max);

  return {
    ...ledger,
    battles: Object.fromEntries(keep.map((id) => [id, ledger.battles[id]])),
  };
};
