#!/usr/bin/env node
// Live Markdown editor server. No framework, just node:http.
'use strict';

const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const ROOT = __dirname;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const TMP_DIR = path.resolve(process.env.TMP_DIR || path.join(ROOT, 'tmp'));
const CONFIG_FILE = path.join(ROOT, 'config.json');
const PORT = parseInt(process.env.PORT || '32430', 10);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_BODY = 20 * 1024 * 1024;

// ---------- password ----------
function loadPassword() {
  if (process.env.LM_PASSWORD) return process.env.LM_PASSWORD;
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (cfg.password) return cfg.password;
  } catch (_) { /* create below */ }
  const password = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ password }, null, 2) + '\n', { mode: 0o600 });
  return password;
}
const PASSWORD = loadPassword();
const PASSWORD_BUF = Buffer.from(PASSWORD);

function checkPassword(candidate) {
  const buf = Buffer.from(candidate || '');
  if (buf.length !== PASSWORD_BUF.length) return false;
  return crypto.timingSafeEqual(buf, PASSWORD_BUF);
}

// ---------- name validation ----------
const USER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const FILE_RE = /^[A-Za-z0-9_][A-Za-z0-9 _.()-]{0,127}$/;

function validUser(u) { return typeof u === 'string' && USER_RE.test(u) && !u.includes('..'); }
function validFile(f) { return typeof f === 'string' && FILE_RE.test(f) && !f.includes('..'); }

function userDir(u) { return path.join(DATA_DIR, u); }
function savedPath(u, f) { return path.join(DATA_DIR, u, f); }
function draftPath(u, f) { return path.join(TMP_DIR, u, f); }

async function exists(p) {
  try { await fsp.access(p); return true; } catch { return false; }
}
async function readOrNull(p) {
  try { return await fsp.readFile(p, 'utf8'); } catch { return null; }
}
async function writeAtomic(p, content) {
  await fsp.mkdir(path.dirname(p), { recursive: true });
  const tmp = p + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  await fsp.writeFile(tmp, content, 'utf8');
  await fsp.rename(tmp, p);
}

// ---------- http helpers ----------
const LOCKED_HTML = '<!doctype html><html><head><meta charset="utf-8"><title>Locked</title>' +
  '<meta name="robots" content="noindex"></head><body>Locked.</body></html>';

function send(res, status, body, type = 'text/plain; charset=utf-8', extra = {}) {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    ...extra,
  });
  res.end(body);
}
function sendJSON(res, status, obj) { send(res, status, JSON.stringify(obj), 'application/json; charset=utf-8'); }
function locked(res) { send(res, 200, LOCKED_HTML, 'text/html; charset=utf-8'); }

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.woff': 'font/woff',
  '.ttf': 'font/ttf', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

// URL prefix -> directory on disk
const STATIC_MOUNTS = {
  'static/': path.join(ROOT, 'public'),
  'vendor/marked/': path.join(ROOT, 'node_modules/marked/lib'),
  'vendor/mathjax/': path.join(ROOT, 'node_modules/mathjax/es5'),
  'vendor/dompurify/': path.join(ROOT, 'node_modules/dompurify/dist'),
};

async function serveStatic(res, rel) {
  for (const [prefix, dir] of Object.entries(STATIC_MOUNTS)) {
    if (!rel.startsWith(prefix)) continue;
    const file = path.resolve(dir, rel.slice(prefix.length));
    if (!file.startsWith(dir + path.sep)) return send(res, 404, 'not found');
    try {
      const data = await fsp.readFile(file);
      const type = MIME[path.extname(file)] || 'application/octet-stream';
      // app files always revalidate so edits show up on reload; vendor libs can be cached
      const cache = prefix === 'static/' ? 'no-cache' : 'private, max-age=86400';
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' });
      return res.end(data);
    } catch {
      return send(res, 404, 'not found');
    }
  }
  return send(res, 404, 'not found');
}

// ---------- API ----------
async function listUsers() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  const ents = await fsp.readdir(DATA_DIR, { withFileTypes: true });
  return ents.filter((e) => e.isDirectory() && validUser(e.name)).map((e) => e.name).sort();
}

async function listFiles(user) {
  const dir = userDir(user);
  const out = new Map();
  const add = async (d, kind) => {
    let ents = [];
    try { ents = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (!e.isFile() || !validFile(e.name) || e.name.endsWith('.tmp')) continue;
      const st = await fsp.stat(path.join(d, e.name));
      const cur = out.get(e.name) || { name: e.name, saved: false, draft: false, mtime: 0, size: 0 };
      cur[kind] = true;
      if (kind === 'saved') { cur.mtime = st.mtimeMs; cur.size = st.size; }
      out.set(e.name, cur);
    }
  };
  await add(dir, 'saved');
  await add(path.join(TMP_DIR, user), 'draft');
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function handleApi(req, res, route, url) {
  const q = url.searchParams;
  const method = req.method;

  if (route === 'users' && method === 'GET') return sendJSON(res, 200, { users: await listUsers() });

  if (route === 'users' && method === 'POST') {
    const { user } = await readBody(req);
    if (!validUser(user)) return sendJSON(res, 400, { error: 'invalid username (letters, digits, _ . -)' });
    await fsp.mkdir(userDir(user), { recursive: true });
    return sendJSON(res, 200, { ok: true, users: await listUsers() });
  }

  // Everything below needs an existing user.
  const body = method === 'GET' || method === 'DELETE' ? {} : await readBody(req);
  const user = q.get('user') || body.user;
  if (!validUser(user) || !(await exists(userDir(user)))) return sendJSON(res, 404, { error: 'unknown user' });

  if (route === 'files' && method === 'GET') {
    // where the files live on disk, for "Copy Path" (relative to the app folder)
    const dir = userDir(user);
    const relDir = path.relative(ROOT, dir).split(path.sep).join('/');
    return sendJSON(res, 200, { files: await listFiles(user), dir, relDir });
  }

  const name = q.get('name') || body.name;
  if (!validFile(name)) return sendJSON(res, 400, { error: 'invalid file name' });

  if (route === 'file' && method === 'GET') {
    const saved = await readOrNull(savedPath(user, name));
    const draft = await readOrNull(draftPath(user, name));
    if (saved === null && draft === null) return sendJSON(res, 404, { error: 'not found' });
    return sendJSON(res, 200, { name, saved, draft });
  }

  if (route === 'file' && method === 'DELETE') {
    await fsp.rm(savedPath(user, name), { force: true });
    await fsp.rm(draftPath(user, name), { force: true });
    return sendJSON(res, 200, { ok: true });
  }

  if (route === 'save' && method === 'POST') {
    if (typeof body.content !== 'string') return sendJSON(res, 400, { error: 'content required' });
    await writeAtomic(savedPath(user, name), body.content);
    await fsp.rm(draftPath(user, name), { force: true });
    return sendJSON(res, 200, { ok: true, savedAt: Date.now() });
  }

  if (route === 'create' && method === 'POST') {
    if (await exists(savedPath(user, name))) return sendJSON(res, 409, { error: 'file already exists' });
    await writeAtomic(savedPath(user, name), typeof body.content === 'string' ? body.content : '');
    return sendJSON(res, 200, { ok: true });
  }

  if (route === 'draft' && method === 'POST') {
    // content === null clears the draft (editor matches the saved file again)
    if (body.content === null) await fsp.rm(draftPath(user, name), { force: true });
    else if (typeof body.content === 'string') await writeAtomic(draftPath(user, name), body.content);
    else return sendJSON(res, 400, { error: 'content required' });
    return sendJSON(res, 200, { ok: true, draftAt: Date.now() });
  }

  if (route === 'rename' && method === 'POST') {
    const to = body.to;
    if (!validFile(to)) return sendJSON(res, 400, { error: 'invalid new name' });
    if (to === name) return sendJSON(res, 200, { ok: true });
    if (await exists(savedPath(user, to)) || await exists(draftPath(user, to))) {
      return sendJSON(res, 409, { error: 'a file with that name already exists' });
    }
    for (const fn of [savedPath, draftPath]) {
      if (await exists(fn(user, name))) {
        await fsp.mkdir(path.dirname(fn(user, to)), { recursive: true });
        await fsp.rename(fn(user, name), fn(user, to));
      }
    }
    return sendJSON(res, 200, { ok: true });
  }

  return sendJSON(res, 404, { error: 'no such endpoint' });
}

// ---------- router ----------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const parts = url.pathname.split('/'); // ['', token, ...rest]
    const token = decodeURIComponent(parts[1] || '');

    if (!checkPassword(token)) return locked(res);

    if (parts.length === 2) {
      // /<token> -> /<token>/ so relative URLs resolve correctly
      res.writeHead(302, { Location: '/' + parts[1] + '/' + url.search });
      return res.end();
    }

    const rel = parts.slice(2).join('/');
    if (rel === '' || rel === 'index.html') {
      const html = await fsp.readFile(path.join(ROOT, 'public', 'index.html'));
      return send(res, 200, html, 'text/html; charset=utf-8');
    }
    if (rel.startsWith('api/')) return await handleApi(req, res, rel.slice(4), url);
    return await serveStatic(res, rel);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) sendJSON(res, 500, { error: String(err.message || err) });
    else res.end();
  }
});

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(TMP_DIR, { recursive: true });
server.listen(PORT, HOST, () => {
  const host = HOST === '0.0.0.0' ? os.hostname() : HOST;
  console.log(`Live Markdown running.`);
  console.log(`  data dir:     ${DATA_DIR}`);
  console.log(`  autosave dir: ${TMP_DIR}`);
  console.log(`  open:         http://${host}:${PORT}/${PASSWORD}/`);
});
