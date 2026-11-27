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

// ---------- passwords ----------
// config.json: { password, shares: { user: token } }
// `password` is the admin password (all users). Each share token opens one user only,
// and is random, so it tells nothing about the admin password.
function readConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return {}; }
}
function writeConfig(cfg) {
  const tmp = CONFIG_FILE + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_FILE);
}
const config = readConfig();
config.shares = config.shares || {};
if (!process.env.LM_PASSWORD && !config.password) {
  config.password = crypto.randomBytes(32).toString('base64url');
  writeConfig(config);
}
const PASSWORD = process.env.LM_PASSWORD || config.password;

const newToken = () => crypto.randomBytes(32).toString('base64url');
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest();
const ADMIN_HASH = hashToken(PASSWORD);
let shareByHash = new Map(); // sha256(token) hex -> user
function indexShares() {
  shareByHash = new Map(Object.entries(config.shares).map(([u, t]) => [hashToken(t).toString('hex'), u]));
}
indexShares();

// -> { admin: true } | { admin: false, user } | null
function authenticate(token) {
  if (!token) return null;
  const h = hashToken(token);
  if (crypto.timingSafeEqual(h, ADMIN_HASH)) return { admin: true, user: null };
  const user = shareByHash.get(h.toString('hex'));
  return user ? { admin: false, user } : null;
}

function shareToken(user, reset) {
  if (reset || !config.shares[user]) {
    config.shares[user] = newToken();
    writeConfig(config);
    indexShares();
  }
  return config.shares[user];
}

// ---------- name validation ----------
const USER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const FILE_RE = /^[A-Za-z0-9_][A-Za-z0-9 _.()-]{0,127}$/;

function validUser(u) { return typeof u === 'string' && USER_RE.test(u) && !u.includes('..'); }
function validName(f) { return typeof f === 'string' && FILE_RE.test(f) && !f.includes('..'); }
// a file or folder inside the user's folder: "notes.md", "reviews/paper-1/rebuttal.md"
function validFile(p) {
  if (typeof p !== 'string' || p.length > 512) return false;
  const parts = p.split('/');
  return parts.length <= 10 && parts.every(validName);
}

function userDir(u) { return path.join(DATA_DIR, u); }
function savedPath(u, f) { return path.join(DATA_DIR, u, ...f.split('/')); }
function draftPath(u, f) { return path.join(TMP_DIR, u, ...f.split('/')); }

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
// Plain "Locked." page. At "/" (the app hides its password from the address bar)
// it reopens the app with the last password used in this browser, if there is one.
const LOCKED_HTML = '<!doctype html><html><head><meta charset="utf-8"><title>Locked</title>' +
  '<meta name="robots" content="noindex"><script>(function(){try{' +
  'var t=localStorage.getItem("lm:token");if(!t)return;' +
  'if(location.pathname==="/")location.replace("/"+encodeURIComponent(t)+"/"+location.hash);' +
  'else if(location.pathname.indexOf("/"+encodeURIComponent(t)+"/")===0){localStorage.removeItem("lm:token");history.replaceState(null,"","/");}' +
  '}catch(e){}})()</script></head><body>Locked.</body></html>';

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

// Files (saved and/or with a draft) and folders, as paths relative to the user's folder.
async function listFiles(user) {
  const out = new Map();
  const folders = new Set();
  const walk = async (root, rel, kind, depth) => {
    let ents = [];
    try { ents = await fsp.readdir(path.join(root, ...rel), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (!validName(e.name)) continue;
      const name = [...rel, e.name].join('/');
      if (e.isDirectory()) {
        if (kind === 'saved') folders.add(name);
        if (depth < 9) await walk(root, [...rel, e.name], kind, depth + 1);
        continue;
      }
      if (!e.isFile() || e.name.endsWith('.tmp')) continue;
      const cur = out.get(name) || { name, saved: false, draft: false, mtime: 0, size: 0 };
      cur[kind] = true;
      if (kind === 'saved') {
        const st = await fsp.stat(path.join(root, ...rel, e.name));
        cur.mtime = st.mtimeMs; cur.size = st.size;
      }
      out.set(name, cur);
      // a draft inside a folder keeps the folder visible
      for (let i = 1; i < rel.length + 1; i++) folders.add(rel.slice(0, i).join('/'));
    }
  };
  await walk(userDir(user), [], 'saved', 0);
  await walk(path.join(TMP_DIR, user), [], 'draft', 0);
  return {
    files: [...out.values()].sort((a, b) => a.name.localeCompare(b.name)),
    folders: [...folders].sort(),
  };
}

// Remove empty folders left in the drafts dir (they are not shown, but keep tmp tidy).
async function pruneEmpty(dir, stop) {
  while (dir !== stop && dir.startsWith(stop + path.sep)) {
    try { await fsp.rmdir(dir); } catch { return; }
    dir = path.dirname(dir);
  }
}

async function handleApi(req, res, route, url, auth) {
  const q = url.searchParams;
  const method = req.method;

  if (route === 'users' && method === 'GET') {
    // a user link only ever sees its own user
    const users = auth.admin ? await listUsers() : [auth.user];
    return sendJSON(res, 200, { users, admin: auth.admin, me: auth.user });
  }

  if (route === 'users' && method === 'POST') {
    if (!auth.admin) return sendJSON(res, 403, { error: 'not allowed' });
    const { user } = await readBody(req);
    if (!validUser(user)) return sendJSON(res, 400, { error: 'invalid username (letters, digits, _ . -)' });
    await fsp.mkdir(userDir(user), { recursive: true });
    return sendJSON(res, 200, { ok: true, users: await listUsers() });
  }

  // Everything below needs an existing user.
  const body = method === 'GET' || method === 'DELETE' ? {} : await readBody(req);
  const user = q.get('user') || body.user;
  if (!auth.admin && user !== auth.user) return sendJSON(res, 403, { error: 'not allowed' });
  if (!validUser(user) || !(await exists(userDir(user)))) return sendJSON(res, 404, { error: 'unknown user' });

  if (route === 'share' && method === 'POST') {
    // a link that opens only this user's project
    if (!auth.admin) return sendJSON(res, 403, { error: 'not allowed' });
    return sendJSON(res, 200, { token: shareToken(user, !!body.reset) });
  }

  if (route === 'users' && method === 'DELETE') {
    // permanently removes the user: saved files, drafts and their share link
    if (!auth.admin) return sendJSON(res, 403, { error: 'not allowed' });
    await fsp.rm(userDir(user), { recursive: true, force: true });
    await fsp.rm(path.join(TMP_DIR, user), { recursive: true, force: true });
    if (config.shares[user]) { delete config.shares[user]; writeConfig(config); indexShares(); }
    return sendJSON(res, 200, { ok: true, users: await listUsers() });
  }

  if (route === 'files' && method === 'GET') {
    // where the files live on disk, for "Copy Path" (relative to the app folder)
    const dir = userDir(user);
    const relDir = path.relative(ROOT, dir).split(path.sep).join('/');
    return sendJSON(res, 200, { ...(await listFiles(user)), dir, relDir });
  }

  const name = q.get('name') || body.name;
  if (!validFile(name)) return sendJSON(res, 400, { error: 'invalid file name' });

  if (route === 'folder' && method === 'POST') {
    if (await exists(savedPath(user, name))) return sendJSON(res, 409, { error: 'already exists' });
    await fsp.mkdir(savedPath(user, name), { recursive: true });
    return sendJSON(res, 200, { ok: true });
  }

  if (route === 'folder' && method === 'DELETE') {
    // the folder and everything in it, saved files and drafts
    await fsp.rm(savedPath(user, name), { recursive: true, force: true });
    await fsp.rm(draftPath(user, name), { recursive: true, force: true });
    return sendJSON(res, 200, { ok: true });
  }

  if (route === 'file' && method === 'GET') {
    const saved = await readOrNull(savedPath(user, name));
    const draft = await readOrNull(draftPath(user, name));
    if (saved === null && draft === null) return sendJSON(res, 404, { error: 'not found' });
    return sendJSON(res, 200, { name, saved, draft });
  }

  if (route === 'file' && method === 'DELETE') {
    await fsp.rm(savedPath(user, name), { force: true });
    await fsp.rm(draftPath(user, name), { force: true });
    await pruneEmpty(path.dirname(draftPath(user, name)), path.join(TMP_DIR, user));
    return sendJSON(res, 200, { ok: true });
  }

  if (route === 'save' && method === 'POST') {
    if (typeof body.content !== 'string') return sendJSON(res, 400, { error: 'content required' });
    await writeAtomic(savedPath(user, name), body.content);
    await fsp.rm(draftPath(user, name), { force: true });
    await pruneEmpty(path.dirname(draftPath(user, name)), path.join(TMP_DIR, user));
    return sendJSON(res, 200, { ok: true, savedAt: Date.now() });
  }

  if (route === 'create' && method === 'POST') {
    if (await exists(savedPath(user, name))) return sendJSON(res, 409, { error: 'file already exists' });
    await writeAtomic(savedPath(user, name), typeof body.content === 'string' ? body.content : '');
    return sendJSON(res, 200, { ok: true });
  }

  if (route === 'draft' && method === 'POST') {
    // content === null clears the draft (editor matches the saved file again)
    if (body.content === null) {
      await fsp.rm(draftPath(user, name), { force: true });
      await pruneEmpty(path.dirname(draftPath(user, name)), path.join(TMP_DIR, user));
    } else if (typeof body.content === 'string') await writeAtomic(draftPath(user, name), body.content);
    else return sendJSON(res, 400, { error: 'content required' });
    return sendJSON(res, 200, { ok: true, draftAt: Date.now() });
  }

  if (route === 'rename' && method === 'POST') {
    const to = body.to;
    if (!validFile(to)) return sendJSON(res, 400, { error: 'invalid new name' });
    if (to === name) return sendJSON(res, 200, { ok: true });
    if (to.startsWith(name + '/')) return sendJSON(res, 400, { error: 'cannot move a folder into itself' });
    if (await exists(savedPath(user, to)) || await exists(draftPath(user, to))) {
      return sendJSON(res, 409, { error: 'a file with that name already exists' });
    }
    for (const fn of [savedPath, draftPath]) {
      if (await exists(fn(user, name))) {
        await fsp.mkdir(path.dirname(fn(user, to)), { recursive: true });
        await fsp.rename(fn(user, name), fn(user, to));
      }
    }
    await pruneEmpty(path.dirname(draftPath(user, name)), path.join(TMP_DIR, user));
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
    const auth = authenticate(token);
    if (!auth) return locked(res);

    if (parts.length === 2) {
      // /<token> -> /<token>/ so relative URLs resolve correctly
      res.writeHead(302, { Location: '/' + parts[1] + '/' + url.search });
      return res.end();
    }

    const rel = parts.slice(2).join('/');
    if (rel === '' || rel === 'index.html') {
      // <base> keeps relative URLs working after the app removes the password from the address bar
      const html = (await fsp.readFile(path.join(ROOT, 'public', 'index.html'), 'utf8'))
        .replace('<head>', `<head>\n  <base href="/${encodeURIComponent(token)}/">`);
      return send(res, 200, html, 'text/html; charset=utf-8');
    }
    if (rel.startsWith('api/')) return await handleApi(req, res, rel.slice(4), url, auth);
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
