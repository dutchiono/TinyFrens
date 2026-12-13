import assert from 'node:assert/strict';
import https from 'node:https';
import { pathToFileURL } from 'node:url';

const SNAP = 'application/vnd.farcaster.snap+json';
const HOSTS = new Set(['tinyfrens.lol', 'www.tinyfrens.lol']);
const HTML = /^text\/html(?:;|$)/i;
const JS = /^(?:text|application)\/(?:java|ecma)script(?:;|$)/i;
const CSS = /^text\/css(?:;|$)/i;
const JSON_TYPE = /^application\/(?:json|manifest\+json)(?:;|$)/i;
const CAP = 4 * 1024 * 1024;

// Strict TLS, no redirects, no credentials, GET only; CA injection is for loopback tests.
export function get(url, { accept, ca } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      rejectUnauthorized: true, ca,
      headers: accept ? { Accept: accept } : {},
      signal: AbortSignal.timeout(10_000),
    }, res => {
      const chunks = [];
      let size = 0;
      res.on('error', reject);
      res.on('data', chunk => {
        size += chunk.length;
        if (size > CAP) req.destroy(new Error('Response exceeds static verification limit'));
        else chunks.push(chunk);
      });
      res.on('end', () => resolve({
        status: res.statusCode, type: res.headers['content-type'] ?? '',
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
  });
}

export async function verifyStaticRecovery(origin, { request = get } = {}) {
  const base = new URL(origin);
  assert(base.protocol === 'https:' && !base.username && !base.password &&
    base.pathname === '/' && !base.search && !base.hash, 'Expected a bare HTTPS origin');
  async function need(path, type, inside = /[\s\S]/) {
    const res = await request(new URL(path, base));
    assert.equal(res.status, 200, path + ': expected HTTP 200');
    assert.match(res.type, type, path + ': unexpected content type');
    assert.match(res.body, inside, path + ': expected game content missing');
    return res.body;
  }
  await need('/', HTML, /<title[^>]*>\s*TinyFrens\b/i);
  const game = await need('/web/', HTML, /<title[^>]*>\s*TinyFrens\b/i);
  for (const name of ['app.js', 'pet-engine.js', 'style.css', 'manifest.webmanifest']) {
    const escaped = name.replace('.', '\\.');
    assert.match(game, new RegExp('(?:src|href)\\s*=\\s*["\\x27](?:\\./|/web/)?' +
      escaped + '(?:[?#][^"\\x27]*)?["\\x27]', 'i'), 'Missing game entry reference: ' + name);
  }
  for (const path of ['/web/app.js', '/web/pet-engine.js', '/web/sw.js']) {
    await need(path, JS, /\S/);
  }
  await need('/web/style.css', CSS, /\S/);
  const manifest = JSON.parse(await need('/web/manifest.webmanifest', JSON_TYPE));
  assert.match(manifest.name ?? '', /^TinyFrens\b/i, 'Wrong game manifest');
  assert(['./index.html', './', '/web/', '/web/index.html'].includes(manifest.start_url),
    'Manifest must launch the web game');
  for (const path of ['/', '/snap', '/api/snap']) {
    const res = await request(new URL(path, base), { accept: SNAP });
    assert.equal(res.status, 503, path + ': expected deliberate Snap recovery response');
    assert.match(res.type, /^application\/json(?:;|$)/i, path + ': unexpected Snap error type');
    assert.equal(JSON.parse(res.body).error, 'relay_unavailable', path + ': unexpected Snap state');
  }
  return { origin: base.origin, static: 'verified', snap: 'deliberately unavailable',
    fullRelease: 'not verified' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , mode, origin, extra] = process.argv;
  const url = mode === '--recovery-static' && origin && new URL(origin);
  if (!url || extra || url.port || !HOSTS.has(url.hostname)) {
    throw new Error('Usage: node scripts/verify-static-recovery.mjs --recovery-static https://tinyfrens.lol');
  }
  console.log(JSON.stringify(await verifyStaticRecovery(url)));
}
