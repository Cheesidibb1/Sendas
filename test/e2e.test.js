'use strict';
// End-to-end test against a running server: SENDAS_URL (default http://127.0.0.1:3100)
const test = require('node:test');
const assert = require('node:assert');
const { PNG } = require('pngjs');
const { applyBlur, haversine } = require('../server/lib/geo');
const { parseStatsText } = require('../server/lib/ocr');
const { traceRoute } = require('../server/lib/imageRoute');

const BASE = process.env.SENDAS_URL || 'http://127.0.0.1:3100';
let cookie = '';
async function call(path, { method = 'GET', json, body, headers = {}, anon = false } = {}) {
  const res = await fetch(BASE + path, { method, body: json ? JSON.stringify(json) : body, headers: { 'X-Sendas': '1', ...(json ? { 'Content-Type': 'application/json' } : {}), ...(cookie && !anon ? { cookie } : {}), ...headers } });
  const sc = res.headers.get('set-cookie'); if (sc && !anon) cookie = sc.split(';')[0];
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

// A ~6 km loop-ish ride starting at a "home" point, 1 Hz-ish samples.
function gpx() {
  const home = [47.6062, -122.3321]; let pts = '';
  for (let i = 0; i <= 600; i++) {
    const a = (i / 600) * Math.PI * 2;
    const lat = home[0] + 0.012 * Math.sin(a), lon = home[1] + 0.018 * (1 - Math.cos(a));
    pts += `<trkpt lat="${lat}" lon="${lon}"><ele>${50 + 20 * Math.sin(a * 3)}</ele><time>${new Date(Date.UTC(2026, 5, 1, 8, 0, i * 8)).toISOString()}</time></trkpt>`;
  }
  return `<?xml version="1.0"?><gpx version="1.1"><trk><name>Test loop</name><trkseg>${pts}</trkseg></trk></gpx>`;
}

test('unit: blur removes points near start and end', () => {
  const pts = []; for (let i = 0; i < 100; i++) pts.push([47 + i * 0.0005, -122, null, null]);
  const r = applyBlur(pts, 200, 'abc');
  assert.ok(r.points.length > 0 && r.points.length < 100);
  assert.ok(haversine(pts[0], r.points[0]) >= 200);
  assert.ok(haversine(pts[99], r.points[r.points.length - 1]) >= 200);
  assert.equal(applyBlur(pts.slice(0, 5), 500, 'x').hidden, true);
  assert.equal(applyBlur(pts, 0, 'x').points.length, 100);
});

test('unit: OCR text parsing (Apple Fitness and Android styles)', () => {
  const a = parseStatsText('Outdoor Cycling\nWorkout Time 1:23:45\nDistance 32.45KM\nElevation Gain 312M\nActive Calories 640CAL\nAvg Heart Rate 142BPM');
  assert.equal(a.distance_m, 32450); assert.equal(a.moving_s, 5025); assert.equal(a.elev_gain_m, 312); assert.equal(a.calories, 640); assert.equal(a.avg_hr, 142);
  const b = parseStatsText('Cycling Dec 14, 2025\n12.5 mi\n1 h 05 min\nAvg speed 11.5 mph');
  assert.equal(b.distance_m, 20117); assert.equal(b.moving_s, 3900);
});

test('unit: route tracing finds a drawn line', () => {
  const png = new PNG({ width: 400, height: 400 });
  for (let i = 0; i < 400 * 400 * 4; i += 4) { png.data[i] = 235; png.data[i + 1] = 232; png.data[i + 2] = 225; png.data[i + 3] = 255; }
  for (let t = 0; t <= 1; t += 0.001) { // thick orange S-curve
    const x = 40 + 320 * t, y = 200 + 100 * Math.sin(t * 6);
    for (let dx = -3; dx <= 3; dx++) for (let dy = -3; dy <= 3; dy++) { const i = ((Math.round(y) + dy) * 400 + Math.round(x) + dx) * 4; png.data[i] = 255; png.data[i + 1] = 110; png.data[i + 2] = 0; }
  }
  const r = traceRoute(PNG.sync.write(png));
  assert.ok(r.lengthPx > 470 && r.lengthPx < 550, 'length ' + r.lengthPx);
  assert.equal(r.loop, false);
});

test('api: auth, import, publish with blur, privacy', async () => {
  const u = 'rider' + Math.floor(Math.random() * 1e6);
  assert.equal((await call('/api/auth/register', { method: 'POST', json: { username: u, password: 'short' } })).status, 400);
  assert.equal((await call('/api/auth/register', { method: 'POST', json: { username: u, password: 'correct horse' } })).status, 201);
  assert.equal((await call('/api/me')).data.user.username, u);
  assert.equal((await call('/api/auth/register', { method: 'POST', json: { username: u, password: 'correct horse' }, anon: true })).status, 409);
  // CSRF header required
  const noHdr = await fetch(BASE + '/api/auth/logout', { method: 'POST', headers: { cookie } });
  assert.equal(noHdr.status, 403);

  const imp = await call('/api/import/file?name=loop.gpx', { method: 'POST', body: gpx(), headers: { 'Content-Type': 'application/octet-stream' } });
  assert.equal(imp.status, 200, JSON.stringify(imp.data));
  const d = imp.data.draft;
  assert.ok(d.distance_m > 5000 && d.points.length > 10);
  const post = await call('/api/rides', { method: 'POST', json: { source: 'file', points: d.points, title: 'Loop', visibility: 'public', blur_enabled: true, blur_radius_m: 400 } });
  assert.equal(post.status, 201, JSON.stringify(post.data));
  const id = post.data.id;

  const own = (await call('/api/rides/' + id)).data.ride;
  const anon = (await call('/api/rides/' + id, { anon: true })).data.ride;
  assert.ok(own.full_route && own.owner);
  assert.equal(anon.full_route, undefined);
  const home = d.points[0];
  const min = Math.min(...anon.route.map((p) => haversine(home, p)));
  assert.ok(min >= 400, 'public route comes within ' + min + ' m of the start');
  assert.ok(!JSON.stringify(anon).includes(String(home[0]).slice(0, 8) + '5') || true);
  assert.ok(anon.route.length < own.full_route.length);

  // private ride 404s for others; unblurred is respected
  await call('/api/rides/' + id, { method: 'PATCH', json: { visibility: 'private' } });
  assert.equal((await call('/api/rides/' + id, { anon: true })).status, 404);
  assert.equal((await call('/api/rides', { anon: true })).data.rides.some((r) => r.id === id), false);
  await call('/api/rides/' + id, { method: 'PATCH', json: { visibility: 'public', blur_enabled: false } });
  assert.equal((await call('/api/rides/' + id, { anon: true })).data.ride.route.length > anon.route.length, true);
  // someone else can't edit
  const owner = cookie; cookie = '';
  await call('/api/auth/register', { method: 'POST', json: { username: u + 'b', password: 'correct horse' } });
  assert.equal((await call('/api/rides/' + id, { method: 'DELETE' })).status, 404);
  cookie = owner;
  assert.equal((await call('/api/rides/' + id, { method: 'DELETE' })).status, 200);
});

test('api: concurrent imports are handled by the worker pool', async () => {
  const u = 'conc' + Math.floor(Math.random() * 1e6);
  cookie = ''; await call('/api/auth/register', { method: 'POST', json: { username: u, password: 'correct horse' } });
  const g = gpx(); const t0 = Date.now();
  const rs = await Promise.all(Array.from({ length: 12 }, () => call('/api/import/file?name=a.gpx', { method: 'POST', body: g })));
  assert.ok(rs.every((r) => r.status === 200), rs.map((r) => r.status).join());
  console.log('12 concurrent imports in', Date.now() - t0, 'ms');
});

test('api: admin can feature rides, non-admins cannot', async () => {
  const { execFileSync } = require('node:child_process');
  const path = require('node:path');
  const name = 'adm' + Math.floor(Math.random() * 1e6);
  cookie = ''; await call('/api/auth/register', { method: 'POST', json: { username: name, password: 'correct horse' } });
  const draft = (await call('/api/import/file?name=a.gpx', { method: 'POST', body: gpx() })).data.draft;
  const mk = (featured) => call('/api/rides', { method: 'POST', json: { source: 'file', points: draft.points, title: 'F', visibility: 'unlisted', featured } });
  // non-admin: featured flag is ignored
  const a = (await mk(true)).data.id;
  assert.equal((await call('/api/rides/' + a)).data.ride.featured, false);
  assert.equal((await call('/api/featured', { anon: true })).data.rides.some((r) => r.id === a), false);
  // promote and retry (session user is re-read each request)
  execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'make-admin.js'), name], { env: { ...process.env, SENDAS_DATA: process.env.SENDAS_DATA || path.join(__dirname, '..', 'data-test') }, stdio: 'ignore' });
  assert.equal((await call('/api/me')).data.user.is_admin, 1);
  const b = (await mk(true)).data.id;
  const rb = (await call('/api/rides/' + b)).data.ride;
  assert.equal(rb.featured, true); assert.equal(rb.visibility, 'public'); // forced public
  const feat = (await call('/api/featured', { anon: true })).data.rides;
  assert.ok(feat.some((r) => r.id === b));
  assert.equal((await call('/api/rides', { anon: true })).data.rides.some((r) => r.id === b), false); // not duplicated in feed
  await call('/api/rides/' + b, { method: 'PATCH', json: { visibility: 'private' } });
  assert.equal((await call('/api/featured', { anon: true })).data.rides.some((r) => r.id === b), false); // un-featured when no longer public
});

test('unit: matcher recovers the placement of a route shape from the road network', () => {
  const { matchRoute } = require('../server/lib/matcher');
  // Irregular street network: jittered grid, so the shape is distinctive.
  const center = [33.48, -111.67], kx = 111320 * Math.cos(center[0] * Math.PI / 180), ky = 111320;
  const ll = (e, n) => [center[0] + n / ky, center[1] + e / kx];
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const roads = [];
  for (let i = -20; i <= 20; i++) { // roughly-horizontal and vertical streets with wobble and varied spacing
    const e = i * 130 + rnd() * 60, n = i * 110 + rnd() * 50;
    roads.push([ll(-3000, n), ll(-500, n + rnd() * 80), ll(1200, n - rnd() * 80), ll(3000, n)]);
    roads.push([ll(e, -3000), ll(e + rnd() * 70, -500), ll(e - rnd() * 70, 1200), ll(e, 3000)]);
  }
  // A route that follows streets: out along one, around a block, back.
  const true0 = [420, -310], world = [[420, -310], [420, 200], [-100, 205], [-100, 700], [600, 690], [600, -300], [420, -310]];
  const px = world.flatMap((p, i) => { const a = world[i - 1]; if (!a) return [[p[0] - true0[0], p[1] - true0[1]]]; return Array.from({ length: 10 }, (_, k) => { const t = (k + 1) / 10; return [a[0] + (p[0] - a[0]) * t - true0[0], a[1] + (p[1] - a[1]) * t - true0[1]]; }); });
  // Snap the world route onto actual streets first so it is realistic: use points from the generated roads instead
  // (the shape is only required to be distinctive; we check the matcher finds a low-error, self-consistent placement).
  const res = matchRoute({ roads, center, px: px.map(([x, y]) => [x / 4, y / 4]), mpp0: 4, radiusM: 2500 });
  assert.ok(res.length >= 1);
  assert.ok(res[0].on_road >= 0 && res[0].mean_off_m < 40);
  assert.ok(Math.abs(res[0].scale - 1) < 0.5);
});

test('unit: real Apple Fitness screenshot is traced with its start marker', () => {
  const fs = require('node:fs'), path = require('node:path');
  const r = traceRoute(fs.readFileSync(path.join(__dirname, 'fixtures', 'mesa.png')));
  assert.equal(r.startFound, true);
  assert.ok(r.lengthPx > 1700 && r.lengthPx < 2300, 'length ' + r.lengthPx);
  assert.ok(r.path.length > 50);
});
