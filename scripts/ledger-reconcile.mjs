/**
 * Reconciles the private build's field ledger.
 *
 *   node scripts/ledger-reconcile.mjs [export.json ...] [--mark] [--all]
 *
 * With no files it ingests `~/Downloads/bayesdex-ledger-*.json`. Everything is merged idempotently into
 * `.ledger/ledger.json` (per battle the newest log wins; entries union by key), so re-ingesting an export
 * changes nothing. The report lists, for each battle, what is still unreconciled:
 *   - manual flags, with your note and the log lines around the event they concern;
 *   - automatic entries still unexplained when the battle was last synced, grouped by signature
 *     (kind, move, direction, needed multiplier, suspects) so one missing mechanic shows as one row;
 *   - automatic entries a later sync explained (`resolved`), counted only: the system worked there.
 * Each battle's log is written to `.ledger/logs/<battleId>.log` (one protocol line per line) for replay.
 * `--mark` records every listed entry as reviewed so the next run shows only new ones; `--all` ignores that.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = process.env.LEDGER_DIR || path.join(root, '.ledger');
const masterPath = path.join(dir, 'ledger.json');
const reviewedPath = path.join(dir, 'reviewed.json');

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const files = args.filter((a) => !a.startsWith('--'));

mkdirSync(path.join(dir, 'logs'), { recursive: true });

const readJson = (p, fallback) => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : fallback);

if (!files.length) {
  const downloads = path.join(os.homedir(), 'Downloads');

  if (existsSync(downloads)) {
    readdirSync(downloads)
      .filter((f) => /^bayesdex-ledger-.*\.json$/.test(f))
      .sort()
      .forEach((f) => files.push(path.join(downloads, f)));
  }
}

const master = readJson(masterPath, { version: 1, battles: {} });

for (const file of files) {
  const incoming = readJson(file, null);

  if (incoming?.version !== 1 || !incoming.battles) {
    console.error(`skipping ${file}: not a ledger export`);
    continue;
  }

  for (const [id, theirs] of Object.entries(incoming.battles)) {
    const ours = master.battles[id];

    if (!ours) {
      master.battles[id] = theirs;
      continue;
    }

    const [older, newer] = ours.updated <= theirs.updated ? [ours, theirs] : [theirs, ours];
    const byKey = new Map(older.entries.map((e) => [e.key, e]));

    newer.entries.forEach((e) => byKey.set(e.key, e));
    master.battles[id] = { ...newer, firstSeen: Math.min(ours.firstSeen, theirs.firstSeen), entries: [...byKey.values()] };
  }
}

writeFileSync(masterPath, JSON.stringify(master));

const reviewed = new Set(readJson(reviewedPath, []));
const showAll = flags.has('--all');
const fmt = (n) => (typeof n === 'number' ? Number(n.toFixed(2)) : n);
const when = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');

const signature = (e) => {
  const d = e.detail;

  if (e.kind === 'match-error') {
    return `error | ${d.moveName} | ${String(d.error).slice(0, 80)}`;
  }

  const needed = (d.neededMultiplier || []).map(fmt).join('–');

  return `outlier ${d.outlier} | ${d.moveName} | ${d.relation} | x${needed} | ${d.reachableAlone ? 'fits alone' : (d.suspects || []).join(', ') || 'no suspect'}`;
};

const context = (stepQueue, rawLine, radius = 5) => {
  const at = rawLine ? stepQueue.indexOf(rawLine) : -1;

  if (at < 0) {
    return rawLine ? [`(line not found in log) ${rawLine}`] : [];
  }

  return stepQueue.slice(Math.max(0, at - radius), at + radius + 1).map((l, i) => `${i + Math.max(0, at - radius) === at ? '>' : ' '} ${l}`);
};

const out = [];
const listed = [];
let resolvedCount = 0;
const groups = new Map();

for (const battle of Object.values(master.battles).sort((a, b) => a.updated - b.updated)) {
  writeFileSync(path.join(dir, 'logs', `${battle.battleId}.log`), `${battle.stepQueue.join('\n')}\n`);
  if (battle.ownTeam?.length) {
    writeFileSync(path.join(dir, 'logs', `${battle.battleId}.team.json`), `${JSON.stringify(battle.ownTeam, null, 2)}\n`);
  }

  const fresh = battle.entries.filter((e) => showAll || !reviewed.has(`${battle.battleId}|${e.key}`));
  const manual = fresh.filter((e) => e.kind === 'manual');
  const auto = fresh.filter((e) => e.kind !== 'manual');

  resolvedCount += auto.filter((e) => e.resolvedAt).length;

  const open = auto.filter((e) => !e.resolvedAt);

  open.forEach((e) => {
    const sig = signature(e);

    groups.set(sig, [...(groups.get(sig) || []), `${battle.battleId} t${e.turn} ${e.species || ''}`.trim()]);
  });

  if (!manual.length && !open.length) {
    continue;
  }

  out.push(`## ${battle.battleId} (${battle.format}, ${when(battle.updated)})`, '');
  out.push(`Log: .ledger/logs/${battle.battleId}.log (${battle.stepQueue.length} lines)`, '');

  manual.forEach((e) => {
    out.push(`### Flag, turn ${e.turn ?? '?'}, ${e.species || '?'}: ${e.note}`, '');
    const d = e.detail;

    if (d.estimate) {
      out.push(`Estimate then: ${d.estimate.nature}, confidence ${d.estimate.confidence}, evs ${JSON.stringify(d.estimate.evs)}`);
    }

    if (d.speedNotes?.length) {
      out.push(`Speed notes then: ${d.speedNotes.join('; ')}`);
    }

    if (d.unexplainedOutliers?.length) {
      out.push(`Unexplained then: ${d.unexplainedOutliers.map((o) => `${o.moveName} t${o.turn}`).join(', ')}`);
    }

    const outliers = (d.matches || []).filter((m) => m.outlier);

    if (outliers.length) {
      out.push(`Outliers then: ${outliers.map((m) => `${m.moveName} t${m.turn} saw ${m.observedDamage} vs ${JSON.stringify(m.rollRange)}`).join('; ')}`);
    }

    const tail = battle.stepQueue.slice(-12);

    out.push('', 'Last log lines when flagged (the log keeps growing, so see the file for what followed):', '```', ...tail, '```', '');
    listed.push(`${battle.battleId}|${e.key}`);
  });

  open.forEach((e) => {
    out.push(`### ${signature(e)} (turn ${e.turn}, ${e.species || '?'})`, '', '```', ...context(battle.stepQueue, e.detail.rawLine), '```', '');
    listed.push(`${battle.battleId}|${e.key}`);
  });
}

const header = [
  `# Ledger reconcile ${when(Date.now())}`,
  '',
  `${Object.keys(master.battles).length} battles in the master ledger; ${listed.length} unreviewed entries listed; ${resolvedCount} automatic entries were explained by later evidence and are not listed.`,
  '',
];

if (groups.size) {
  header.push('## Open automatic entries by signature', '');
  [...groups.entries()].sort((a, b) => b[1].length - a[1].length).forEach(([sig, where]) => {
    header.push(`- ${where.length}x ${sig}  <- ${where.slice(0, 4).join('; ')}${where.length > 4 ? '; ...' : ''}`);
  });
  header.push('');
}

const report = [...header, ...out].join('\n');

writeFileSync(path.join(dir, 'report.md'), report);
console.log(report);

if (flags.has('--mark')) {
  writeFileSync(reviewedPath, JSON.stringify([...new Set([...reviewed, ...listed])]));
  console.error(`marked ${listed.length} entries reviewed`);
}
