import assert from 'node:assert/strict';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { verifyStaticRecovery, get } from './verify-static-recovery.mjs';

const [root, certFile, keyFile] = process.argv.slice(2);
const cert = readFileSync(certFile);
const hits = [];
let fault = '';
const paths = new Map([
  ['/', ['text/html', 'index.html']], ['/web/', ['text/html', 'web/index.html']],
  ['/web/app.js', ['application/javascript', 'web/app.js']],
  ['/web/pet-engine.js', ['text/javascript', 'web/pet-engine.js']],
  ['/web/style.css', ['text/css', 'web/style.css']],
  ['/web/sw.js', ['application/javascript', 'web/sw.js']],
  ['/web/manifest.webmanifest', ['application/manifest+json', 'web/manifest.webmanifest']],
]);
const server = https.createServer({ cert, key: readFileSync(keyFile) }, (req, res) => {
  hits.push([req.method, req.url]);
  if (req.headers.accept?.includes('farcaster')) {
    const status = fault === 'snap-200' ? 200 : 503;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: fault === 'edge503' ? 'maintenance' : 'relay_unavailable' }));
  }
  if (fault === 'missing-app' && req.url === '/web/app.js') {
    res.writeHead(404); return res.end();
  }
  if (fault === 'wrong-root' && req.url === '/web/') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end('<title>Other project</title>');
  }
  if (fault === 'redirect' && req.url === '/web/') {
    res.writeHead(302, { Location: 'https://example.invalid/' }); return res.end();
  }
  const entry = paths.get(req.url);
  if (!entry) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': entry[0] });
  res.end(readFileSync(join(root, entry[1])));
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'https://127.0.0.1:' + server.address().port;
const run = () => verifyStaticRecovery(origin, { request: (url, options) => get(url, { ...options, ca: cert }) });
try {
  const result = await run();
  assert.deepEqual(result, { origin, static: 'verified', snap: 'deliberately unavailable',
    fullRelease: 'not verified' });
  for (const [name, pattern] of [['missing-app', /app\.js: expected HTTP 200/],
    ['wrong-root', /expected game content missing/], ['redirect', /expected HTTP 200/],
    ['edge503', /unexpected Snap state/], ['snap-200', /expected deliberate Snap recovery response/]]) {
    fault = name;
    await assert.rejects(run, pattern);
  }
  await assert.rejects(verifyStaticRecovery(origin), /certificate/i);
  assert(hits.every(([method]) => method === 'GET'));
  console.log('PASS: actual game files, deliberate Snap outage, rejects bad bytes/redirect/bad status/wrong JSON/untrusted TLS; GET only.');
} finally {
  await new Promise(resolve => server.close(resolve));
}
