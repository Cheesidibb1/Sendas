'use strict';
// Finds where a traced route shape sits on the road network: a chamfer-matching search over
// translation, a small rotation and scale, coarse first then refined by hill-climbing.
const CELL = 12;          // metres per grid cell
const CAP_M = 40;         // distances beyond this all count the same (robust to missing roads)
const CAP = CAP_M / CELL;

function buildDistanceField(roads, center, half) {
  const kx = 111320 * Math.cos((center[0] * Math.PI) / 180), ky = 111320;
  const N = Math.ceil((2 * half) / CELL);
  const d = new Float32Array(N * N).fill(1e9);
  for (const way of roads) {
    let px = null, py = null;
    for (const [lat, lon] of way) {
      const x = ((lon - center[1]) * kx + half) / CELL, y = ((lat - center[0]) * ky + half) / CELL;
      if (px !== null) {
        const len = Math.hypot(x - px, y - py), n = Math.max(1, Math.ceil(len / 0.5));
        for (let k = 0; k <= n; k++) {
          const cx = Math.round(px + ((x - px) * k) / n), cy = Math.round(py + ((y - py) * k) / n);
          if (cx >= 0 && cy >= 0 && cx < N && cy < N) d[cy * N + cx] = 0;
        }
      }
      px = x; py = y;
    }
  }
  // two-pass chamfer distance transform
  const S2 = Math.SQRT2;
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const i = y * N + x; let v = d[i];
    if (x > 0) v = Math.min(v, d[i - 1] + 1);
    if (y > 0) {
      v = Math.min(v, d[i - N] + 1);
      if (x > 0) v = Math.min(v, d[i - N - 1] + S2);
      if (x < N - 1) v = Math.min(v, d[i - N + 1] + S2);
    }
    d[i] = v;
  }
  for (let y = N - 1; y >= 0; y--) for (let x = N - 1; x >= 0; x--) {
    const i = y * N + x; let v = d[i];
    if (x < N - 1) v = Math.min(v, d[i + 1] + 1);
    if (y < N - 1) {
      v = Math.min(v, d[i + N] + 1);
      if (x < N - 1) v = Math.min(v, d[i + N + 1] + S2);
      if (x > 0) v = Math.min(v, d[i + N - 1] + S2);
    }
    d[i] = v;
  }
  return { d, N, kx, ky };
}

// Resample a polyline (metres) to ~equal spacing.
function resample(pts, n) {
  let L = 0; const cum = [0];
  for (let i = 1; i < pts.length; i++) { L += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); cum.push(L); }
  const out = []; let j = 1;
  for (let k = 0; k < n; k++) {
    const t = (L * k) / (n - 1);
    while (j < pts.length - 1 && cum[j] < t) j++;
    const seg = cum[j] - cum[j - 1] || 1, u = Math.min(1, Math.max(0, (t - cum[j - 1]) / seg));
    out.push([pts[j - 1][0] + (pts[j][0] - pts[j - 1][0]) * u, pts[j - 1][1] + (pts[j][1] - pts[j - 1][1]) * u]);
  }
  return out;
}

function matchRoute({ roads, center, px, mpp0, radiusM }) {
  if (!roads.length) throw new Error('No roads were found in that area.');
  const half = radiusM + 1500;
  const { d: DT, N, kx, ky } = buildDistanceField(roads, center, half);
  const metres = px.map(([x, y]) => [x * mpp0, y * mpp0]);
  const full = resample(metres, 220), coarse = resample(metres, 80);

  const bil = (x, y) => { // bilinear, out-of-grid counts as CAP
    if (x < 0 || y < 0 || x >= N - 1 || y >= N - 1) return CAP;
    const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = y0 * N + x0;
    const v = DT[i] * (1 - fx) * (1 - fy) + DT[i + 1] * fx * (1 - fy) + DT[i + N] * (1 - fx) * fy + DT[i + N + 1] * fx * fy;
    return v > CAP ? CAP : v;
  };
  const offsets = (pts, s, rotDeg) => {
    const a = (rotDeg * Math.PI) / 180, c = Math.cos(a), si = Math.sin(a), k = s / CELL;
    const ox = new Float64Array(pts.length), oy = new Float64Array(pts.length);
    for (let i = 0; i < pts.length; i++) { ox[i] = (pts[i][0] * c - pts[i][1] * si) * k; oy[i] = (pts[i][0] * si + pts[i][1] * c) * k; }
    return [ox, oy];
  };
  const score = (ax, ay, s, rot, pts) => {
    const [ox, oy] = offsets(pts, s, rot);
    let sum = 0;
    for (let i = 0; i < ox.length; i++) sum += bil(ax + ox[i], ay + oy[i]);
    return sum / ox.length;
  };

  // ---- coarse search ----
  const SCALES = [0.62, 0.7, 0.78, 0.86, 0.94, 1.02, 1.1], ROTS = [-6, -3, 0, 3, 6], STEP = 3;
  let found = [], thr = Infinity;
  for (const s of SCALES) for (const rot of ROTS) {
    const [ox, oy] = offsets(coarse, s, rot), n = ox.length, limit = thr * n;
    for (let ay = 0; ay < N; ay += STEP) for (let ax = 0; ax < N; ax += STEP) {
      let sum = 0, i = 0;
      for (; i < n; i++) {
        const cx = Math.round(ax + ox[i]), cy = Math.round(ay + oy[i]);
        sum += cx < 0 || cy < 0 || cx >= N || cy >= N ? CAP : DT[cy * N + cx] > CAP ? CAP : DT[cy * N + cx];
        if (sum > limit) break;
      }
      if (i === n) {
        found.push({ sc: sum / n, ax, ay, s, rot });
        if (found.length > 400) { found.sort((a, b) => a.sc - b.sc); found.length = 60; thr = found[59].sc; }
      }
    }
  }
  found.sort((a, b) => a.sc - b.sc);

  // distinct starting candidates (> ~200 m apart)
  const seeds = [];
  for (const f of found) {
    if (seeds.length >= 14) break;
    if (seeds.every((q) => Math.hypot(q.ax - f.ax, q.ay - f.ay) > 16)) seeds.push(f);
  }

  // ---- refinement ----
  const refined = seeds.map((c) => {
    let { ax, ay, s, rot } = c, best = score(ax, ay, s, rot, full);
    const levels = [[4, 0.04, 2], [2, 0.02, 1], [1, 0.01, 0.5], [0.5, 0.005, 0.25], [0.25, 0.0025, 0.1]];
    for (const [dt, ds, dr] of levels) {
      let improved = true, guard = 0;
      while (improved && guard++ < 40) {
        improved = false;
        for (const [da, db, dsS, drR] of [[dt, 0, 0, 0], [-dt, 0, 0, 0], [0, dt, 0, 0], [0, -dt, 0, 0], [0, 0, ds, 0], [0, 0, -ds, 0], [0, 0, 0, dr], [0, 0, 0, -dr]]) {
          const ns = Math.min(1.5, Math.max(0.5, s + dsS)), nr = Math.max(-10, Math.min(10, rot + drR));
          const v = score(ax + da, ay + db, ns, nr, full);
          if (v < best - 1e-6) { best = v; ax += da; ay += db; s = ns; rot = nr; improved = true; }
        }
      }
    }
    return { ax, ay, s, rot, sc: best };
  }).sort((a, b) => a.sc - b.sc);

  const out = [];
  for (const r of refined) {
    if (out.length >= 3) break;
    if (out.some((q) => Math.hypot(q._ax - r.ax, q._ay - r.ay) < 30)) continue; // > ~360 m apart
    const [ox, oy] = offsets(full, r.s, r.rot);
    let inl = 0, raw = 0;
    for (let i = 0; i < ox.length; i++) { const v = bil(r.ax + ox[i], r.ay + oy[i]) * CELL; raw += v; if (v <= 15) inl++; }
    const east = r.ax * CELL - half, north = r.ay * CELL - half;
    out.push({
      _ax: r.ax, _ay: r.ay,
      anchor: [center[0] + north / ky, center[1] + east / kx],
      rot: Math.round(r.rot * 100) / 100, scale: Math.round(r.s * 1000) / 1000,
      mean_off_m: Math.round(raw / ox.length * 10) / 10, on_road: Math.round((inl / ox.length) * 100) / 100,
    });
  }
  return out.map(({ _ax, _ay, ...rest }) => rest);
}

module.exports = { matchRoute };
