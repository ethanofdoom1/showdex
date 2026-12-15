/**
 * Receives the private ledger build's battles live, so nothing has to be exported by hand.
 *
 *   pnpm ledger:serve            (http://127.0.0.1:7788; LEDGER_PORT / LEDGER_DIR override)
 *
 * The build POSTs the same JSON an Export would download (`{ version: 1, battles: { <id>: ... } }`) to
 * `/ledger`; it is merged into `.ledger/ledger.json` and the battle's log written to `.ledger/logs/`, exactly
 * as `ledger-reconcile.mjs` does for an export. Run reconcile any time to read the report.
 *
 * Listens on loopback only. Anything a web page can send is untrusted, so a payload is accepted only from a
 * Showdown origin, capped in size, and each battle id must look like a Showdown battle id (it names a file).
 * If this is not running the build keeps everything in the browser and retries -- nothing is lost.
 */
import http from 'node:http';
import {
  defaultDir,
  mergeBattles,
  openLedger,
  saveLedger,
  writeBattleFiles,
} from './lib/ledger-files.mjs';

const MAX_BYTES = 8 * 1024 * 1024;
const allowedOrigin = (origin) => /^https?:\/\/(play\.pokemonshowdown\.com|[a-z0-9-]+\.psim\.us|localhost\.psim\.us|localhost(:\d+)?|127\.0\.0\.1(:\d+)?)$/.test(origin || '');

export const createSink = (dir = defaultDir) => {
  const ledger = openLedger(dir);

  return http.createServer((req, res) => {
    const origin = req.headers.origin;
    const cors = allowedOrigin(origin) ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {};
    const send = (status, body) => {
      res.writeHead(status, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...cors, 'Access-Control-Allow-Methods': 'POST, GET', 'Access-Control-Allow-Headers': 'Content-Type' });
      res.end();
      return;
    }

    if (req.method === 'GET' && req.url === '/health') {
      send(200, { ok: true, battles: Object.keys(ledger.master.battles).length });
      return;
    }

    if (req.method !== 'POST' || req.url !== '/ledger') {
      send(404, { ok: false, error: 'not found' });
      return;
    }

    if (origin && !allowedOrigin(origin)) {
      send(403, { ok: false, error: 'origin not allowed' });
      return;
    }

    const chunks = [];
    let size = 0;

    req.on('data', (chunk) => {
      size += chunk.length;

      if (size > MAX_BYTES) {
        send(413, { ok: false, error: 'too large' });
        req.destroy();
        return;
      }

      chunks.push(chunk);
    });
    req.on('end', () => {
      if (size > MAX_BYTES) return;

      try {
        const incoming = JSON.parse(Buffer.concat(chunks).toString('utf8'));

        if (incoming?.version !== 1 || typeof incoming.battles !== 'object') {
          send(400, { ok: false, error: 'not a ledger payload' });
          return;
        }

        const accepted = mergeBattles(ledger.master, incoming);

        Object.keys(incoming.battles).forEach((id) => {
          if (ledger.master.battles[id]) writeBattleFiles(ledger.dir, ledger.master.battles[id]);
        });
        saveLedger(ledger);
        send(200, { ok: true, accepted, battles: Object.keys(ledger.master.battles).length });
      } catch (error) {
        send(400, { ok: false, error: String(error.message || error) });
      }
    });
  });
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.LEDGER_PORT) || 7788;
  const server = createSink(process.env.LEDGER_DIR || defaultDir);

  server.listen(port, '127.0.0.1', () => {
    console.log(`ledger sink on http://127.0.0.1:${port} -> ${process.env.LEDGER_DIR || defaultDir}`);
  });
}
