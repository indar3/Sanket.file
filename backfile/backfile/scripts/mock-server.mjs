// Local demo: serves ./public and runs the real Netlify function handlers, with the
// Sorsa API and Wayback Machine replaced by deterministic mocks. No API key or network needed.
//   npm run demo            -> http://localhost:8888   (API key: demo-key)
//   PORT=9000 DELAY_MS=50 npm run demo
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handler as sorsaHandler } from '../netlify/functions/sorsa.mjs';
import { handler as waybackHandler } from '../netlify/functions/wayback.mjs';
import { createUpstreamMock } from '../tests/mocks/upstream-mock.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const PORT = Number(process.env.PORT || 8888);
const DELAY_MS = Number(process.env.DELAY_MS ?? 250);
const mock = createUpstreamMock({ apiKey: 'demo-key' });
globalThis.fetch = mock.fetch; // the handlers' outbound requests go to the mock

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname === '/api/sorsa' || url.pathname === '/api/wayback') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const event = { httpMethod: req.method, headers: req.headers, body: Buffer.concat(chunks).toString('utf8'), isBase64Encoded: false };
    await new Promise((r) => setTimeout(r, url.pathname === '/api/sorsa' ? DELAY_MS : DELAY_MS / 2));
    const out = url.pathname === '/api/sorsa' ? await sorsaHandler(event) : await waybackHandler(event);
    res.writeHead(out.statusCode, out.headers);
    res.end(out.body);
    return;
  }
  const rel = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
  const file = join(root, rel.endsWith('/') ? `${rel}index.html` : rel);
  if (!file.startsWith(root)) { res.writeHead(403); res.end(); return; }
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }
});

server.listen(PORT, () => {
  console.log(`Demo running at http://localhost:${PORT}`);
  console.log(`Mock account: @${mock.cfg.username}   API key: demo-key`);
});
