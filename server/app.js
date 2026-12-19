'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { db } = require('./db');
const auth = require('./auth');
const { Pool } = require('./pool');
const { applyBlur, limitPoints, stats: calcStats } = require('./lib/geo');
const { normaliseSport } = require('./lib/parsers');
const { geocode, roadsAround, PlaceError } = require('./lib/places');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const LEAFLET_DIR = path.join(__dirname, '..', 'node_modules', 'leaflet', 'dist');
const MAX_UPLOAD = 15 * 1024 * 1024;
const COOKIE = 'sendas_sid';
const SECURE = process.env.SENDAS_SECURE === '1';

const pool = new Pool({ size: Number(process.env.SENDAS_THREADS) || Math.max(1, Math.min(4, require('node:os').availableParallelism() >> 1)) });

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (m) => new HttpError(400, m);

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };

const SECURITY = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob: https://tile.openstreetmap.org https://*.tile.openstreetmap.org; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
};

function send(res, status, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  const data = isObj ? JSON.stringify(body) : body;
  res.writeHead(status, { ...SECURITY, ...(isObj ? { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } : {}), ...headers });
  res.end(data);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const len = Number(req.headers['content-length']);
    if (len > limit) return reject(new HttpError(413, 'File too large (15 MB max).'));
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new HttpError(413, 'File too large (15 MB max).')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJSON(req, limit = 1024 * 1024) {
  const b = await readBody(req, limit);
  try { return JSON.parse(b.toString('utf8') || '{}'); } catch { throw bad('Invalid JSON.'); }
}

const parseCookies = (h = '') => Object.fromEntries(h.split(/;\s*/).filter(Boolean).map((c) => { const i = c.indexOf('='); return [c.slice(0, i), decodeURIComponent(c.slice(i + 1))]; }));
function setCookie(res, token, maxAge) {
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${SECURE ? '; Secure' : ''}`);
}
const ip = (req) => req.socket.remoteAddress || 'unknown';

// ---- ride shaping -----------------------------------------------------
const RIDE_COLS = 'id,user_id,title,description,sport,started_at,distance_m,moving_s,elapsed_s,elev_gain_m,avg_speed_ms,max_speed_ms,avg_hr,calories,source,visibility,blur_enabled,blur_radius_m,featured,created_at';
function publicPoints(ride, pts) {
  const radius = ride.blur_enabled ? ride.blur_radius_m : 0;
  const b = applyBlur(pts, radius, ride.id);
  return { points: b.points.map((p) => [Math.round(p[0] * 1e5) / 1e5, Math.round(p[1] * 1e5) / 1e5]), hidden: b.hidden, radius: b.radius };
}
function shapeRide(row, viewerId, { full = false } = {}) {
  const owner = viewerId === row.user_id;
  const out = {
    id: row.id, title: row.title, description: row.description, sport: row.sport,
    started_at: row.started_at, distance_m: row.distance_m, moving_s: row.moving_s, elapsed_s: row.elapsed_s,
    elev_gain_m: row.elev_gain_m, avg_speed_ms: row.avg_speed_ms, max_speed_ms: row.max_speed_ms,
    avg_hr: row.avg_hr, calories: row.calories, source: row.source, visibility: row.visibility,
    blur_enabled: !!row.blur_enabled, blur_radius_m: row.blur_radius_m, featured: !!row.featured, created_at: row.created_at,
    username: row.username, owner,
  };
  if (full) {
    const pts = JSON.parse(row.route_json || '[]');
    const pub = publicPoints(row, pts);
    out.route = pub.points; out.route_hidden = pub.hidden; out.blur_applied_m = pub.radius;
    if (owner) out.full_route = pts.map((p) => [p[0], p[1]]);
  }
  return out;
}
function previewFor(ride, pts) {
  const pub = publicPoints(ride, pts);
  return JSON.stringify(limitPoints(pub.points.map((p) => [p[0], p[1], null, null]), 80, 8).map((p) => [p[0], p[1]]));
}

const clampInt = (v, lo, hi, d = null) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };
const clampNum = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
const VIS = new Set(['public', 'unlisted', 'private']);
const cleanText = (s, max) => String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);

// ---- routes -----------------------------------------------------------
const routes = [];
const route = (method, pattern, handler, opts = {}) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), handler, ...opts });

route('POST', '/api/auth/register', async (ctx) => {
  if (!auth.throttle('reg:' + ip(ctx.req), 10, 3600e3)) throw new HttpError(429, 'Too many sign-ups from this address. Try later.');
  const { username, password } = await readJSON(ctx.req, 4096);
  if (!/^[A-Za-z0-9_]{3,24}$/.test(username || '')) throw bad('Username must be 3-24 letters, numbers or underscores.');
  if (typeof password !== 'string' || password.length < 8 || password.length > 200) throw bad('Password must be at least 8 characters.');
  const hash = await auth.hashPassword(password);
  let id;
  try { id = db.prepare('INSERT INTO users(username,pw_hash,created_at) VALUES(?,?,?)').run(username, hash, Date.now()).lastInsertRowid; }
  catch (e) { if (/UNIQUE/.test(e.message)) throw new HttpError(409, 'That username is taken.'); throw e; }
  const token = auth.createSession(Number(id));
  setCookie(ctx.res, token, 30 * 86400);
  send(ctx.res, 201, { user: auth.userForToken(token) });
});

route('POST', '/api/auth/login', async (ctx) => {
  const { username, password } = await readJSON(ctx.req, 4096);
  const key = 'login:' + ip(ctx.req) + ':' + String(username).toLowerCase();
  if (!auth.throttle(key, 8, 15 * 60e3)) throw new HttpError(429, 'Too many attempts. Wait 15 minutes.');
  const u = db.prepare('SELECT id,pw_hash FROM users WHERE username=?').get(String(username || ''));
  const ok = await auth.verifyPassword(String(password || ''), u ? u.pw_hash : await auth.DUMMY);
  if (!u || !ok) throw new HttpError(401, 'Wrong username or password.');
  const token = auth.createSession(u.id);
  setCookie(ctx.res, token, 30 * 86400);
  send(ctx.res, 200, { user: auth.userForToken(token) });
});

route('POST', '/api/auth/logout', async (ctx) => {
  auth.destroySession(ctx.token); setCookie(ctx.res, '', 0); send(ctx.res, 200, { ok: true });
});

route('GET', '/api/me', async (ctx) => send(ctx.res, 200, { user: ctx.user }));

route('PATCH', '/api/me/settings', async (ctx) => {
  const b = await readJSON(ctx.req, 4096);
  const u = ctx.user;
  const blur_enabled = b.blur_enabled === undefined ? u.blur_enabled : b.blur_enabled ? 1 : 0;
  const blur_radius_m = b.blur_radius_m === undefined ? u.blur_radius_m : clampInt(b.blur_radius_m, 50, 2000, u.blur_radius_m);
  const vis = b.default_visibility === undefined ? u.default_visibility : VIS.has(b.default_visibility) ? b.default_visibility : u.default_visibility;
  db.prepare('UPDATE users SET blur_enabled=?,blur_radius_m=?,default_visibility=? WHERE id=?').run(blur_enabled, blur_radius_m, vis, u.id);
  send(ctx.res, 200, { user: { ...u, blur_enabled, blur_radius_m, default_visibility: vis } });
}, { auth: true });

// Parse a workout file (Android/Garmin/Strava/etc.) -> draft. Nothing is stored.
route('POST', '/api/import/file', async (ctx) => {
  if (!auth.throttle('imp:' + ctx.user.id, 60, 3600e3)) throw new HttpError(429, 'Import limit reached for this hour.');
  const name = cleanText(ctx.url.searchParams.get('name') || 'workout', 200);
  const buf = await readBody(ctx.req, MAX_UPLOAD);
  if (!buf.length) throw bad('Empty file.');
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length);
  try { send(ctx.res, 200, { draft: await pool.run('file', { name, buf: ab }, [ab]) }); }
  catch (e) { throw e.status ? e : bad(e.message); }
}, { auth: true });

// Read a workout screenshot (Apple Maps / Fitness, Android apps) -> details + route shape.
route('POST', '/api/import/image', async (ctx) => {
  if (!auth.throttle('img:' + ctx.user.id, 30, 3600e3)) throw new HttpError(429, 'Screenshot import limit reached for this hour.');
  const buf = await readBody(ctx.req, MAX_UPLOAD);
  if (!buf.length) throw bad('Empty file.');
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length);
  try { send(ctx.res, 200, await pool.run('image', { buf: ab }, [ab])); }
  catch (e) { throw e.status ? e : bad(e.message); }
}, { auth: true });

// Auto-place a traced screenshot route: geocode the area the user names, fetch its roads,
// and search for the position/scale/rotation where the route best lies on them.
route('POST', '/api/import/locate', async (ctx) => {
  if (!auth.throttle('loc:' + ctx.user.id, 12, 3600e3)) throw new HttpError(429, 'Auto-placement limit reached for this hour. You can still place the route by hand.');
  const b = await readJSON(ctx.req, 2 * 1024 * 1024);
  const query = cleanText(b.query, 120);
  if (query.length < 3) throw bad('Enter the area the ride was in, such as a neighborhood, park, street or zip code.');
  const distance_m = Number(b.distance_m), lengthPx = Number(b.lengthPx);
  if (!(distance_m >= 500 && distance_m <= 2_000_000) || !(lengthPx > 10)) throw bad('Enter the ride distance first so the route can be sized.');
  if (!Array.isArray(b.px) || b.px.length < 5 || b.px.length > 6000) throw bad('Bad route shape.');
  const px = b.px.map((p) => [Number(p[0]), Number(p[1])]);
  if (px.some((p) => !Number.isFinite(p[0]) || !Number.isFinite(p[1]))) throw bad('Bad route shape.');
  const mpp0 = distance_m / lengthPx;
  const xs = px.map((p) => p[0]), ys = px.map((p) => p[1]);
  const extent = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) * mpp0;
  try {
    const geo = await geocode(query);
    const uncertainty = Math.min(5000, Math.max(2000, geo.span_m / 2)); // how far from the place centre the ride could start
    const roadsRadius = uncertainty + extent * 0.8 + 500;
    const roads = await roadsAround(geo.lat, geo.lon, roadsRadius);
    const candidates = await pool.run('match', { roads, center: [geo.lat, geo.lon], px, mpp0, radiusM: roadsRadius - 1500 });
    send(ctx.res, 200, { place: { name: geo.name, lat: geo.lat, lon: geo.lon }, coarse: geo.span_m > 15000, candidates });
  } catch (e) {
    if (e instanceof PlaceError) throw new HttpError(e.status, e.message);
    throw e.status ? e : bad(e.message);
  }
}, { auth: true });

route('POST', '/api/rides', async (ctx) => {
  const b = await readJSON(ctx.req, 3 * 1024 * 1024);
  if (!Array.isArray(b.points) || b.points.length < 2 || b.points.length > 20000) throw bad('A ride needs a route with at least 2 points.');
  const raw = [];
  for (const p of b.points) {
    if (!Array.isArray(p)) throw bad('Bad route data.');
    const lat = Number(p[0]), lon = Number(p[1]);
    if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) throw bad('Bad coordinates in route.');
    raw.push([lat, lon, p[2] == null ? null : Number(p[2]), p[3] == null ? null : Number(p[3])]);
  }
  const clean = await pool.run('sanitize', { points: raw });
  const source = ['file', 'image'].includes(b.source) ? b.source : 'file';
  // Distance/elevation/time come from the geometry when it has timestamps; screenshots use the (user-confirmed) OCR values.
  const fromGeo = source === 'file';
  const u = ctx.user;
  const id = crypto.randomBytes(8).toString('base64url');
  const blur_enabled = b.blur_enabled === undefined ? u.blur_enabled : b.blur_enabled ? 1 : 0;
  const blur_radius_m = clampInt(b.blur_radius_m, 50, 2000, u.blur_radius_m);
  const row = {
    id, user_id: u.id,
    title: cleanText(b.title, 120) || 'Bike ride',
    description: cleanText(b.description, 2000),
    sport: normaliseSport(b.sport),
    started_at: b.started_at && !isNaN(Date.parse(b.started_at)) ? new Date(b.started_at).toISOString() : null,
    distance_m: fromGeo ? clean.distance_m : clampInt(b.distance_m, 100, 2_000_000, clean.distance_m),
    moving_s: fromGeo && clean.moving_s != null ? clean.moving_s : clampInt(b.moving_s, 1, 7 * 86400),
    elapsed_s: fromGeo && clean.elapsed_s != null ? clean.elapsed_s : clampInt(b.elapsed_s, 1, 7 * 86400),
    elev_gain_m: fromGeo ? clean.elev_gain_m : clampInt(b.elev_gain_m, 0, 20000),
    avg_speed_ms: null, max_speed_ms: fromGeo ? clean.max_speed_ms : null,
    avg_hr: clampInt(b.avg_hr, 30, 250), calories: clampInt(b.calories, 0, 20000),
    source, visibility: VIS.has(b.visibility) ? b.visibility : u.default_visibility, featured: u.is_admin && b.featured ? 1 : 0,
    blur_enabled, blur_radius_m, created_at: Date.now(),
  };
  if (row.featured) row.visibility = 'public'; // featured rides are always public
  if (row.moving_s) row.avg_speed_ms = row.distance_m / row.moving_s;
  row.route_json = JSON.stringify(clean.points.map((p) => [Math.round(p[0] * 1e6) / 1e6, Math.round(p[1] * 1e6) / 1e6, p[2] == null ? null : Math.round(p[2]), p[3] == null ? null : Math.round(p[3])]));
  row.preview_json = previewFor(row, clean.points);
  db.prepare(`INSERT INTO rides(id,user_id,title,description,sport,started_at,distance_m,moving_s,elapsed_s,elev_gain_m,avg_speed_ms,max_speed_ms,avg_hr,calories,source,visibility,featured,blur_enabled,blur_radius_m,route_json,preview_json,created_at)
    VALUES(@id,@user_id,@title,@description,@sport,@started_at,@distance_m,@moving_s,@elapsed_s,@elev_gain_m,@avg_speed_ms,@max_speed_ms,@avg_hr,@calories,@source,@visibility,@featured,@blur_enabled,@blur_radius_m,@route_json,@preview_json,@created_at)`).run(row);
  send(ctx.res, 201, { id });
}, { auth: true });

function listRides(ctx, where, params) {
  const limit = clampInt(ctx.url.searchParams.get('limit'), 1, 50, 20);
  const before = clampInt(ctx.url.searchParams.get('before'), 0, Number.MAX_SAFE_INTEGER, null);
  const rows = db.prepare(`SELECT ${RIDE_COLS.split(',').map((c) => 'r.' + c).join(',')}, r.preview_json, u.username FROM rides r JOIN users u ON u.id=r.user_id
    WHERE ${where} ${before ? 'AND r.created_at < ?' : ''} ORDER BY r.created_at DESC LIMIT ?`).all(...params, ...(before ? [before] : []), limit);
  const viewer = ctx.user?.id;
  const rides = rows.map((r) => ({ ...shapeRide(r, viewer), preview: JSON.parse(r.preview_json || '[]') }));
  return { rides, next: rows.length === limit ? rows[rows.length - 1].created_at : null };
}

route('GET', '/api/rides', async (ctx) => send(ctx.res, 200, listRides(ctx, "r.visibility='public' AND r.featured=0", [])));
route('GET', '/api/featured', async (ctx) => send(ctx.res, 200, listRides(ctx, "r.visibility='public' AND r.featured=1", [])));
route('GET', '/api/users/:name/rides', async (ctx) => {
  const u = db.prepare('SELECT id,username FROM users WHERE username=?').get(ctx.params.name);
  if (!u) throw new HttpError(404, 'No such rider.');
  const mine = ctx.user?.id === u.id;
  const out = listRides(ctx, mine ? 'r.user_id=?' : "r.user_id=? AND r.visibility='public'", [u.id]);
  const t = db.prepare('SELECT COUNT(*) n, COALESCE(SUM(distance_m),0) d, COALESCE(SUM(elev_gain_m),0) e FROM rides WHERE user_id=?' + (mine ? '' : " AND visibility='public'")).get(u.id);
  send(ctx.res, 200, { ...out, rider: { username: u.username, rides: t.n, distance_m: t.d, elev_gain_m: t.e } });
});

function loadRide(id) {
  return db.prepare(`SELECT r.*, u.username FROM rides r JOIN users u ON u.id=r.user_id WHERE r.id=?`).get(id);
}
route('GET', '/api/rides/:id', async (ctx) => {
  const r = loadRide(ctx.params.id);
  if (!r || (r.visibility === 'private' && r.user_id !== ctx.user?.id)) throw new HttpError(404, 'Ride not found.');
  send(ctx.res, 200, { ride: shapeRide(r, ctx.user?.id, { full: true }) });
});
route('PATCH', '/api/rides/:id', async (ctx) => {
  const r = loadRide(ctx.params.id);
  if (!r || r.user_id !== ctx.user.id) throw new HttpError(404, 'Ride not found.');
  const b = await readJSON(ctx.req, 8192);
  const next = {
    title: b.title === undefined ? r.title : cleanText(b.title, 120) || r.title,
    description: b.description === undefined ? r.description : cleanText(b.description, 2000),
    visibility: VIS.has(b.visibility) ? b.visibility : r.visibility,
    blur_enabled: b.blur_enabled === undefined ? r.blur_enabled : b.blur_enabled ? 1 : 0,
    blur_radius_m: b.blur_radius_m === undefined ? r.blur_radius_m : clampInt(b.blur_radius_m, 50, 2000, r.blur_radius_m),
  };
  next.featured = b.featured === undefined || !ctx.user.is_admin ? r.featured : b.featured ? 1 : 0;
  if (next.visibility !== 'public') next.featured = 0;
  const preview = previewFor({ ...r, ...next }, JSON.parse(r.route_json));
  db.prepare('UPDATE rides SET title=?,description=?,visibility=?,featured=?,blur_enabled=?,blur_radius_m=?,preview_json=? WHERE id=?')
    .run(next.title, next.description, next.visibility, next.featured, next.blur_enabled, next.blur_radius_m, preview, r.id);
  send(ctx.res, 200, { ride: shapeRide(loadRide(r.id), ctx.user.id, { full: true }) });
}, { auth: true });
route('DELETE', '/api/rides/:id', async (ctx) => {
  const res = db.prepare('DELETE FROM rides WHERE id=? AND user_id=?').run(ctx.params.id, ctx.user.id);
  if (!res.changes) throw new HttpError(404, 'Ride not found.');
  send(ctx.res, 200, { ok: true });
}, { auth: true });

route('GET', '/api/health', async (ctx) => send(ctx.res, 200, { ok: true, pid: process.pid }));

// ---- static -----------------------------------------------------------
const staticCache = new Map();
function serveStatic(req, res, pathname) {
  let file;
  if (pathname.startsWith('/vendor/leaflet/')) file = path.join(LEAFLET_DIR, pathname.slice('/vendor/leaflet/'.length));
  else if (/^\/(r\/[\w-]+|u\/\w+|new|login|settings|admin)$/.test(pathname) || pathname === '/') file = path.join(PUBLIC_DIR, 'index.html'); // SPA routes
  else file = path.join(PUBLIC_DIR, pathname);
  const base = pathname.startsWith('/vendor/leaflet/') ? LEAFLET_DIR : PUBLIC_DIR;
  const resolved = path.resolve(file);
  if (!resolved.startsWith(base + path.sep)) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain' });
  let entry = staticCache.get(resolved);
  if (!entry) {
    try {
      const st = fs.statSync(resolved);
      if (!st.isFile()) throw 0;
      entry = { data: fs.readFileSync(resolved), type: MIME[path.extname(resolved)] || 'application/octet-stream', etag: `"${st.size}-${st.mtimeMs}"` };
      if (staticCache.size < 200) staticCache.set(resolved, entry);
    } catch { return send(res, 404, 'Not found', { 'Content-Type': 'text/plain' }); }
  }
  if (req.headers['if-none-match'] === entry.etag) { res.writeHead(304, SECURITY); return res.end(); }
  send(res, 200, entry.data, { 'Content-Type': entry.type, ETag: entry.etag, 'Cache-Control': 'no-cache' });
}

function createServer() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
        return serveStatic(req, res, decodeURIComponent(url.pathname));
      }
      const token = parseCookies(req.headers.cookie)[COOKIE];
      const ctx = { req, res, url, token, user: auth.userForToken(token), params: {} };
      if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-sendas'] !== '1') throw new HttpError(403, 'Missing X-Sendas header.');
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.re.exec(url.pathname);
        if (!m) continue;
        ctx.params = m.groups || {};
        if (r.auth && !ctx.user) throw new HttpError(401, 'Please sign in.');
        return await r.handler(ctx);
      }
      throw new HttpError(404, 'Not found.');
    } catch (err) {
      if (res.headersSent) return res.destroy();
      const status = err.status || 500;
      if (status === 500) console.error(`[${process.pid}]`, err);
      send(res, status, { error: status === 500 ? 'Something went wrong.' : err.message });
    }
  });
  server.requestTimeout = 120000;
  server.headersTimeout = 20000;
  server.keepAliveTimeout = 30000;
  return server;
}

module.exports = { createServer, pool };
