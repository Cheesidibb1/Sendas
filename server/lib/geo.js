'use strict';
// Geometry helpers. Points are [lat, lon, ele|null, tSeconds|null].
const R = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;

function haversine(a, b) {
  const dLat = rad(b[0] - a[0]);
  const dLon = rad(b[1] - a[1]);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

function pathLength(pts) {
  let d = 0;
  for (let i = 1; i < pts.length; i++) d += haversine(pts[i - 1], pts[i]);
  return d;
}

// Douglas-Peucker on a local equirectangular projection (iterative, no recursion limit).
function simplify(pts, tolM) {
  if (pts.length < 3) return pts.slice();
  const lat0 = rad(pts[0][0]);
  const kx = R * Math.cos(lat0);
  const ky = R;
  const xs = pts.map((p) => rad(p[1]) * kx);
  const ys = pts.map((p) => rad(p[0]) * ky);
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  const tol2 = tolM * tolM;
  while (stack.length) {
    const [a, b] = stack.pop();
    let maxD = 0, idx = -1;
    const dx = xs[b] - xs[a], dy = ys[b] - ys[a];
    const len2 = dx * dx + dy * dy;
    for (let i = a + 1; i < b; i++) {
      let d2;
      if (len2 === 0) d2 = (xs[i] - xs[a]) ** 2 + (ys[i] - ys[a]) ** 2;
      else {
        let t = ((xs[i] - xs[a]) * dx + (ys[i] - ys[a]) * dy) / len2;
        t = Math.max(0, Math.min(1, t));
        d2 = (xs[i] - xs[a] - t * dx) ** 2 + (ys[i] - ys[a] - t * dy) ** 2;
      }
      if (d2 > maxD) { maxD = d2; idx = i; }
    }
    if (idx !== -1 && maxD > tol2) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

// Reduce to at most `max` points, preferring a coarser tolerance over uniform decimation.
function limitPoints(pts, max, startTol = 1.5) {
  let tol = startTol, out = simplify(pts, tol);
  while (out.length > max && tol < 500) { tol *= 1.6; out = simplify(pts, tol); }
  if (out.length > max) {
    const step = out.length / max;
    const dec = [];
    for (let i = 0; i < max - 1; i++) dec.push(out[Math.floor(i * step)]);
    dec.push(out[out.length - 1]);
    out = dec;
  }
  return out;
}

function stats(pts) {
  const out = { distance_m: 0, elapsed_s: null, moving_s: null, elev_gain_m: 0, max_speed_ms: null, avg_speed_ms: null };
  if (pts.length < 2) return out;
  let moving = 0, haveT = true, gain = 0, maxSp = 0;
  let lastEle = null;
  for (let i = 1; i < pts.length; i++) {
    const d = haversine(pts[i - 1], pts[i]);
    out.distance_m += d;
    const t0 = pts[i - 1][3], t1 = pts[i][3];
    if (t0 == null || t1 == null || t1 < t0) haveT = false;
    else {
      const dt = t1 - t0;
      const v = dt > 0 ? d / dt : 0;
      if (v > 0.5 && dt < 60) moving += dt; // >1.8 km/h and no long gap = moving
      if (dt >= 2 && v < 25 && v > maxSp) maxSp = v; // ignore GPS spikes (>90 km/h)
    }
  }
  // Elevation gain with a 3 m hysteresis to suppress barometer/GPS noise.
  for (const p of pts) {
    if (p[2] == null) continue;
    if (lastEle == null) { lastEle = p[2]; continue; }
    if (p[2] - lastEle >= 3) { gain += p[2] - lastEle; lastEle = p[2]; }
    else if (lastEle - p[2] >= 3) lastEle = p[2];
  }
  out.elev_gain_m = Math.round(gain);
  if (haveT) {
    out.elapsed_s = Math.round(pts[pts.length - 1][3] - pts[0][3]);
    out.moving_s = Math.round(moving);
    if (moving > 0) out.avg_speed_ms = out.distance_m / moving;
    if (maxSp > 0) out.max_speed_ms = maxSp;
  }
  out.distance_m = Math.round(out.distance_m);
  return out;
}

// ---- Privacy blur -------------------------------------------------------
// Deterministic jitter in [0,1) from the ride id so the hidden circle's true
// radius can't be recovered by comparing against the nominal setting.
function jitter(seed) {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) { h ^= seed.charCodeAt(i); h = Math.imul(h, 16777619); }
  return ((h >>> 0) % 1000) / 1000;
}

/**
 * Drops every point within the blur radius of the start and of the end.
 * Radius is jittered +0..25% per ride. Returns { points, hidden, radius }.
 * `hidden` is true if the ride is too short to show any route safely.
 */
function applyBlur(pts, radiusM, seed) {
  if (!radiusM || radiusM <= 0 || pts.length === 0) return { points: pts, hidden: false, radius: 0 };
  const r = radiusM * (1 + 0.25 * jitter(seed));
  const start = pts[0], end = pts[pts.length - 1];
  let i = 0;
  while (i < pts.length && haversine(start, pts[i]) < r) i++;
  let j = pts.length - 1;
  while (j >= 0 && haversine(end, pts[j]) < r) j--;
  if (j - i < 1) return { points: [], hidden: true, radius: Math.round(r) };
  return { points: pts.slice(i, j + 1), hidden: false, radius: Math.round(r) };
}

module.exports = { haversine, pathLength, simplify, limitPoints, stats, applyBlur, jitter, R };
