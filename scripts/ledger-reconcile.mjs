/**
 * Reconciles the private build's field ledger.
 *
 *   node scripts/ledger-reconcile.mjs [export.json ...] [--mark] [--all]
 *   node scripts/ledger-reconcile.mjs --prune [--days=14]   (--prune-dry-run lists first)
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
 * `--prune` deletes battles (and their log files) that have nothing left to review -- every entry reviewed or
 * explained by a later sync -- and are at least `--days` old. Anything unreviewed is kept however old.
 * The build downloads the ledger by itself when a battle with entries ends; those files are merged and then moved
 * from Downloads into `.ledger/imported/` (`--prune` clears the old ones). `ledger-sink.mjs` can also receive
 * battles live where the browser lets the page reach it.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import {
  defaultDir,
  mergeBattles,
  openLedger,
  pruneLedger,
  readJson,
  saveLedger,
  writeBattleFiles,
} from './lib/ledger-files.mjs';

const dir = process.env.LEDGER_DIR || defaultDir;
const reviewedPath = path.join(dir, 'reviewed.json');

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--') && !/^--days=/.test(a)));
const files = args.filter((a) => !a.startsWith('--'));
const daysArg = args.find((a) => /^--days=/.test(a))?.split('=')[1];
const days = daysArg !== undefined && Number.isFinite(Number(daysArg)) ? Number(daysArg) : 14;

if (flags.has('--help')) {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]);
  process.exit(0);
}

const ledger = openLedger(dir);
const { master } = ledger;

if (flags.has('--prune') || flags.has('--prune-dry-run')) {
  const result = pruneLedger(ledger, { days, dryRun: flags.has('--prune-dry-run') });

  console.log(`${flags.has('--prune-dry-run') ? 'would remove' : 'removed'} ${result.battles.length} battles older than ${days} days with nothing left to review, ${result.files.length} orphaned log files, and ${result.imported.length} imported exports`);
  result.battles.forEach((id) => console.log(`  ${id}`));
  process.exit(0);
}

// exports the build downloads by itself (and Export clicks) are filed into `.ledger/imported/` once merged,
// so Downloads does not pile up and a later run never has to re-read them
const fromDownloads = !files.length;
const downloads = process.env.LEDGER_DOWNLOADS || path.join(os.homedir(), 'Downloads');

if (fromDownloads) {

  if (existsSync(downloads)) {
    readdirSync(downloads)
      .filter((f) => /^bayesdex-ledger-.*\.json$/.test(f))
      .sort()
      .forEach((f) => files.push(path.join(downloads, f)));
  }
}

const provenance = [];

for (const file of files) {
  const incoming = readJson(file, null);

  if (incoming?.version !== 1 || !incoming.battles) {
    console.error(`skipping ${file}: not a ledger export`);
    continue;
  }

  mergeBattles(master, incoming);
  provenance.push(`${path.basename(file)}: ${incoming.trigger ? `${incoming.trigger} export` : 'no trigger recorded (a build from before exports said)'}, build ${incoming.build || 'unknown'}`);
}

saveLedger(ledger);

if (fromDownloads && files.length) {
  const imported = path.join(dir, 'imported');

  mkdirSync(imported, { recursive: true });
  files.forEach((file) => {
    const target = path.join(imported, path.basename(file));

    try {
      renameSync(file, target);
    } catch {
      // another volume: copy it in, and only then remove the original
      copyFileSync(file, target);
      rmSync(file);
    }
  });
}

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
  writeBattleFiles(dir, battle);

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
  ...(provenance.length ? ['## Files ingested this run', '', ...provenance.map((p) => `- ${p}`), ''] : []),
  ...(() => {
    const battles = Object.values(master.battles);
    const withTeam = battles.filter((b) => b.ownTeam?.length).length;

    return [`Our own side was recorded for ${withTeam} of ${battles.length} battles.`, ''];
  })(),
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
