/**
 * The ledger's files on disk, shared by `ledger-reconcile.mjs` (reads exports, reports) and
 * `ledger-sink.mjs` (receives battles live from the private build).
 *
 *   .ledger/ledger.json        every battle: newest log, entries unioned by key
 *   .ledger/logs/<id>.log      the protocol log, one line per line, for replay
 *   .ledger/logs/<id>.team.json  our own side's stats/ability/item/moves, when the build recorded them
 *   .ledger/reviewed.json      `<battleId>|<entryKey>` pairs already looked at
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const defaultDir = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..'), '.ledger');

// a battle id names a file, so it must be nothing but what Showdown puts in one
export const isBattleId = (id) => typeof id === 'string' && /^battle-[a-z0-9]+-[a-z0-9-]+$/i.test(id) && id.length < 120;

export const readJson = (file, fallback) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback);

// written beside the target and renamed over it, so a reader (or a crash) never sees half a file
export const writeAtomic = (file, text) => {
  const tmp = `${file}.${process.pid}.tmp`;

  writeFileSync(tmp, text);
  renameSync(tmp, file);
};

export const openLedger = (dir = defaultDir) => {
  mkdirSync(path.join(dir, 'logs'), { recursive: true });

  return {
    dir,
    master: readJson(path.join(dir, 'ledger.json'), { version: 1, battles: {} }),
  };
};

/** Per battle the newest log wins and entries union by key, so ingesting the same battle twice changes nothing. */
export const mergeBattles = (master, incoming) => {
  let merged = 0;

  for (const [id, theirs] of Object.entries(incoming?.battles || {})) {
    if (!isBattleId(id) || theirs?.battleId !== id || !Array.isArray(theirs.stepQueue) || !Array.isArray(theirs.entries)) {
      continue;
    }

    const ours = master.battles[id];

    merged += 1;

    if (!ours) {
      master.battles[id] = theirs;
      continue;
    }

    const [older, newer] = ours.updated <= theirs.updated ? [ours, theirs] : [theirs, ours];
    const byKey = new Map(older.entries.map((e) => [e.key, e]));

    newer.entries.forEach((e) => byKey.set(e.key, e));
    master.battles[id] = {
      ...newer,
      firstSeen: Math.min(ours.firstSeen, theirs.firstSeen),
      ownTeam: newer.ownTeam?.length ? newer.ownTeam : older.ownTeam,
      entries: [...byKey.values()],
    };
  }

  return merged;
};

export const writeBattleFiles = (dir, battle) => {
  writeAtomic(path.join(dir, 'logs', `${battle.battleId}.log`), `${battle.stepQueue.join('\n')}\n`);

  if (battle.ownTeam?.length) {
    writeAtomic(path.join(dir, 'logs', `${battle.battleId}.team.json`), `${JSON.stringify(battle.ownTeam, null, 2)}\n`);
  }
};

export const saveLedger = ({ dir, master }) => {
  writeAtomic(path.join(dir, 'ledger.json'), JSON.stringify(master));
};

const DAY_MS = 86_400_000;

/**
 * Drops battles with nothing left to look at -- every entry reviewed or explained by a later sync -- once
 * `days` old, with their files, and any file in `logs/` that no battle owns. A battle with an unreviewed open
 * entry or flag is never dropped, however old. Returns what it removed (and, with `dryRun`, would remove).
 */
export const pruneLedger = ({ dir, master }, { days = 14, now = Date.now(), dryRun = false } = {}) => {
  const reviewed = new Set(readJson(path.join(dir, 'reviewed.json'), []));
  const removed = [];

  for (const battle of Object.values(master.battles)) {
    const pending = battle.entries.some((e) => !reviewed.has(`${battle.battleId}|${e.key}`) && !(e.kind !== 'manual' && e.resolvedAt));

    if (!pending && now - battle.updated >= days * DAY_MS) {
      removed.push(battle.battleId);
    }
  }

  const logsDir = path.join(dir, 'logs');
  const idOf = (file) => file.replace(/\.(team\.json|log)$/, '');
  const orphans = existsSync(logsDir) ? readdirSync(logsDir).filter((f) => !master.battles[idOf(f)]) : [];
  const ownFiles = existsSync(logsDir) ? readdirSync(logsDir).filter((f) => removed.includes(idOf(f))) : [];

  // merged exports filed away by reconcile: kept only as long as the battles they carried could still be asked about
  const importedDir = path.join(dir, 'imported');
  const stale = existsSync(importedDir)
    ? readdirSync(importedDir).filter((f) => now - statSync(path.join(importedDir, f)).mtimeMs >= days * DAY_MS)
    : [];

  if (!dryRun) {
    stale.forEach((f) => rmSync(path.join(importedDir, f)));
    removed.forEach((id) => {
      delete master.battles[id];
    });
    [...orphans, ...ownFiles].forEach((f) => rmSync(path.join(logsDir, f)));
    saveLedger({ dir, master });
  }

  return { battles: removed, files: orphans, imported: stale };
};
