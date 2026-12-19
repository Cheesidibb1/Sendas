'use strict';
// Extracts a route *shape* from a workout screenshot (Apple Maps / Apple Fitness,
// Google Fit, Samsung Health, Strava...). Screenshots carry no coordinates, so the
// result is in local metres; the client anchors it on the map.
const { PNG } = require('pngjs');
const jpeg = require('jpeg-js');

const MAX_W = 720;

function decode(buf) {
  let w, h, data;
  if (buf[0] === 0x89 && buf[1] === 0x50) {
    const p = PNG.sync.read(buf);
    ({ width: w, height: h, data } = p);
  } else if (buf[0] === 0xff && buf[1] === 0xd8) {
    const j = jpeg.decode(buf, { useTArray: true, maxMemoryUsageInMB: 256, formatAsRGBA: true });
    ({ width: w, height: h, data } = j);
  } else throw new Error('Unsupported image. Use PNG or JPEG (HEIC: export as JPEG first).');
  if (w * h > 40e6) throw new Error('Image is too large.');
  return { w, h, data };
}

function downscale({ w, h, data }) {
  if (w <= MAX_W) return { w, h, data };
  const f = w / MAX_W, nw = MAX_W, nh = Math.max(1, Math.round(h / f));
  const out = new Uint8ClampedArray(nw * nh * 4);
  for (let y = 0; y < nh; y++) {
    const y0 = Math.floor(y * f), y1 = Math.min(h, Math.max(y0 + 1, Math.floor((y + 1) * f)));
    for (let x = 0; x < nw; x++) {
      const x0 = Math.floor(x * f), x1 = Math.min(w, Math.max(x0 + 1, Math.floor((x + 1) * f)));
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) {
        const i = (yy * w + xx) * 4; r += data[i]; g += data[i + 1]; b += data[i + 2]; n++;
      }
      const o = (y * nw + x) * 4;
      out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = 255;
    }
  }
  return { w: nw, h: nh, data: out };
}

// Route lines are drawn in saturated colours; map tiles are pastel and UI text is neutral.
function colourMask({ w, h, data }) {
  const m = new Uint8Array(w * h);
  for (let i = 0, p = 0; p < w * h; p++, i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    const s = mx === 0 ? 0 : (mx - mn) / mx;
    if (s > 0.55 && mx > 140) m[p] = 1;
  }
  return m;
}

function components(mask, w, h) {
  const label = new Int32Array(w * h);
  const comps = [];
  const stack = [];
  for (let s = 0; s < mask.length; s++) {
    if (!mask[s] || label[s]) continue;
    const id = comps.length + 1;
    const px = [];
    stack.push(s); label[s] = id;
    while (stack.length) {
      const p = stack.pop(); px.push(p);
      const x = p % w, y = (p - x) / w;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const q = ny * w + nx;
        if (mask[q] && !label[q]) { label[q] = id; stack.push(q); }
      }
    }
    comps.push(px);
  }
  return comps;
}

// Zhang-Suen thinning on a sub-window.
function thin(px, w, h) {
  let minX = w, minY = h, maxX = 0, maxY = 0;
  for (const p of px) { const x = p % w, y = (p - x) / w; if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
  const W = maxX - minX + 3, H = maxY - minY + 3;
  const g = new Uint8Array(W * H);
  for (const p of px) { const x = p % w, y = (p - x) / w; g[(y - minY + 1) * W + (x - minX + 1)] = 1; }
  // Close 1px holes so thick/gradient lines don't make loops in the skeleton.
  let changed = true, guard = 0;
  while (changed && guard++ < 200) {
    changed = false;
    for (let pass = 0; pass < 2; pass++) {
      const del = [];
      for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
        const i = y * W + x;
        if (!g[i]) continue;
        const p2 = g[i - W], p3 = g[i - W + 1], p4 = g[i + 1], p5 = g[i + W + 1], p6 = g[i + W], p7 = g[i + W - 1], p8 = g[i - 1], p9 = g[i - W - 1];
        const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
        if (B < 2 || B > 6) continue;
        const A = (!p2 && p3) + (!p3 && p4) + (!p4 && p5) + (!p5 && p6) + (!p6 && p7) + (!p7 && p8) + (!p8 && p9) + (!p9 && p2);
        if (A !== 1) continue;
        if (pass === 0 ? (p2 * p4 * p6 === 0 && p4 * p6 * p8 === 0) : (p2 * p4 * p8 === 0 && p2 * p6 * p8 === 0)) del.push(i);
      }
      if (del.length) { changed = true; for (const i of del) g[i] = 0; }
    }
  }
  const out = [];
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) if (g[y * W + x]) out.push([x - 1 + minX, y - 1 + minY]);
  return out;
}

// Walks the skeleton like a rider would: keep heading straight through junctions, hop tiny gaps,
// and jump to any big unvisited remainder. Handles crossings, loops and retraced sections.
function walkSkeleton(pts, startHint) {
  pts = pts.slice();
  let minX = Infinity, minY = Infinity, maxX = 0, maxY = 0;
  for (const [x, y] of pts) { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
  const W = maxX - minX + 1, H = maxY - minY + 1;
  const g = new Uint8Array(W * H), vis = new Uint8Array(W * H), cov = new Uint8Array(W * H); // vis: walked; cov: walked or adjacent to walked (needs no revisit)
  const idx = (x, y) => (y - minY) * W + (x - minX);
  for (const [x, y] of pts) g[idx(x, y)] = 1;
  const has = (x, y) => x >= minX && y >= minY && x <= maxX && y <= maxY && g[idx(x, y)] === 1;
  const deg = (x, y) => { let n = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if ((dx || dy) && has(x + dx, y + dy)) n++; return n; };

  // Prune tiny spurs (<= 8 px) that thinning leaves on thick lines; they are artefacts, not roads.
  for (let pass = 0; pass < 2; pass++) {
    for (const [ex, ey] of pts) {
      if (!has(ex, ey) || deg(ex, ey) !== 1) continue;
      const chain = [[ex, ey]]; let px_ = -1, py_ = -1, x = ex, y = ey, junction = false;
      for (let n = 0; n < 9; n++) {
        let next = null, c = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          if ((!dx && !dy) || !has(x + dx, y + dy) || (x + dx === px_ && y + dy === py_)) continue;
          c++; next = [x + dx, y + dy];
        }
        if (c !== 1) { junction = c > 1; break; }
        px_ = x; py_ = y; [x, y] = next;
        if (deg(x, y) >= 3) { junction = true; break; }
        chain.push([x, y]);
      }
      if (junction && chain.length <= 8) for (const [cx_, cy_] of chain) g[idx(cx_, cy_)] = 0;
    }
  }
  pts = pts.filter(([x, y]) => g[idx(x, y)] === 1);

  let start = pts[0];
  if (startHint) {
    let bd = Infinity;
    for (const p of pts) { const d = (p[0] - startHint[0]) ** 2 + (p[1] - startHint[1]) ** 2; if (d < bd) { bd = d; start = p; } }
  } else {
    const ends = pts.filter(([x, y]) => deg(x, y) === 1);
    if (ends.length) start = ends[0];
  }
  let remaining = pts.length;
  const path = [start];
  let [cx, cy] = start;
  const heading = () => {
    const k = Math.min(8, path.length - 1);
    if (k < 1) return null;
    const a = path[path.length - 1 - k], b = path[path.length - 1];
    const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1;
    return [dx / L, dy / L];
  };
  const cover = (x, y) => { const i = idx(x, y); if (!cov[i]) { cov[i] = 1; remaining--; } };
  const step = (x, y) => {
    cx = x; cy = y; path.push([x, y]); vis[idx(x, y)] = 1; cover(x, y);
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if ((dx || dy) && has(x + dx, y + dy)) cover(x + dx, y + dy);
  };
  vis[idx(start[0], start[1])] = 1; cover(start[0], start[1]);
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if ((dx || dy) && has(start[0] + dx, start[1] + dy)) cover(start[0] + dx, start[1] + dy);
  const nearestUnvisited = (r, hd, minCos) => {
    let best = null, bs = Infinity;
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      const x = cx + dx, y = cy + dy;
      if (!has(x, y) || cov[idx(x, y)]) continue;
      const d = Math.hypot(dx, dy);
      if (hd && minCos != null) { const c = (dx * hd[0] + dy * hd[1]) / d; if (c < minCos) continue; }
      if (d < bs) { bs = d; best = [x, y]; }
    }
    return best;
  };
  const shortestToUnvisited = () => {
    const par = new Int32Array(W * H).fill(-2);
    const q = [idx(cx, cy)]; par[q[0]] = -1;
    for (let h = 0; h < q.length; h++) {
      const u = q[h], ux = (u % W) + minX, uy = Math.floor(u / W) + minY;
      if (u !== q[0] && !cov[u]) {
        const out = [];
        for (let k = u; k !== q[0]; k = par[k]) out.push([(k % W) + minX, Math.floor(k / W) + minY]);
        return out.reverse();
      }
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const x = ux + dx, y = uy + dy;
        if (!has(x, y)) continue;
        const v = idx(x, y);
        if (par[v] === -2) { par[v] = u; q.push(v); }
      }
    }
    return null;
  };
  let guard = pts.length * 12;
  while (remaining > 0 && guard-- > 0) {
    const hd = heading();
    let best = null, bc = -2, count = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const x = cx + dx, y = cy + dy;
      if (!has(x, y) || vis[idx(x, y)]) continue;
      count++;
      const c = hd ? (dx * hd[0] + dy * hd[1]) / Math.hypot(dx, dy) : 0;
      if (c > bc) { bc = c; best = [x, y]; }
    }
    if (best && (count === 1 || bc > -0.3)) { step(best[0], best[1]); continue; }
    const hop = nearestUnvisited(7, hd, 0.4);
    if (hop) { step(hop[0], hop[1]); continue; }
    if (remaining < 25) break;
    // Dead end: backtrack along the skeleton (already-ridden road) to the nearest unexplored pixel.
    const route = shortestToUnvisited();
    if (!route) break;
    for (const [x, y] of route) step(x, y);
  }
  return path;
}

// Locates the white-ringed green "start" marker used by Apple Fitness/Maps workout maps.
function findStartDot({ w, h, data }) {
  const green = new Uint8Array(w * h);
  for (let p = 0, i = 0; p < w * h; p++, i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2], mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    if (g === mx && mx > 150 && (mx - mn) / mx > 0.5 && g - r > 40 && g - b > 40) green[p] = 1;
  }
  let best = null;
  for (const c of components(green, w, h)) {
    if (c.length < 25 || c.length > 700) continue;
    let sx = 0, sy = 0, x0 = w, x1 = 0, y0 = h, y1 = 0;
    for (const p of c) { const x = p % w, y = (p - x) / w; sx += x; sy += y; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    if (Math.max(bw, bh) > 1.4 * Math.min(bw, bh) || c.length / (bw * bh) < 0.6) continue; // must be a compact disc
    const cx = sx / c.length, cy = sy / c.length, r = Math.sqrt(c.length / Math.PI);
    let white = 0, tot = 0;
    for (let a = 0; a < 24; a++) for (const rr of [r + 1.5, r + 2.5, r + 3.5]) {
      const x = Math.round(cx + rr * Math.cos((a / 24) * 2 * Math.PI)), y = Math.round(cy + rr * Math.sin((a / 24) * 2 * Math.PI));
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      const i = (y * w + x) * 4; tot++;
      if (Math.min(data[i], data[i + 1], data[i + 2]) > 165) white++;
    }
    const score = tot ? white / tot : 0;
    if (score > 0.4 && (!best || score > best.score)) best = { x: cx, y: cy, score };
  }
  return best ? [best.x, best.y] : null;
}

function dp(pts, tol) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const st = [[0, pts.length - 1]];
  while (st.length) {
    const [a, b] = st.pop();
    const [ax, ay] = pts[a], [bx, by] = pts[b];
    const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy) || 1;
    let md = 0, mi = -1;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs(dy * pts[i][0] - dx * pts[i][1] + bx * ay - by * ax) / L;
      if (d > md) { md = d; mi = i; }
    }
    if (mi >= 0 && md > tol) { keep[mi] = 1; st.push([a, mi], [mi, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

function traceRoute(buf) {
  const img = downscale(decode(buf));
  const mask = colourMask(img);
  const comps = components(mask, img.w, img.h).filter((c) => c.length >= 40).sort((a, b) => b.length - a.length).slice(0, 5);
  if (!comps.length) throw new Error('Could not find a route line in that image. Crop to the map and try again.');
  const dot = findStartDot(img);
  let best = null;
  for (const c of comps) {
    const sk = thin(c, img.w, img.h);
    if (sk.length < 20) continue;
    // The component holding the start dot is the route; otherwise take the biggest skeleton.
    const near = dot ? sk.some(([x, y]) => Math.hypot(x - dot[0], y - dot[1]) < 20) : false;
    if (!best || (near && !best.near) || (near === best.near && sk.length > best.sk.length)) best = { sk, near };
  }
  if (!best) throw new Error('The route line was too short to trace.');
  const path = walkSkeleton(best.sk, best.near ? dot : null);
  if (path.length < 20) throw new Error('The route line was too short to trace.');
  const smooth = dp(path, 1.2);
  // Unique length: backtracking over already-ridden pixels is not counted twice, and each run is
  // simplified first so the skeleton's staircase zigzag doesn't inflate it.
  let lenPx = 0, run = [path[0]]; const seen = new Set([path[0][1] * 100000 + path[0][0]]);
  const flush = () => { const sp = dp(run, 1.2); for (let i = 1; i < sp.length; i++) lenPx += Math.hypot(sp[i][0] - sp[i - 1][0], sp[i][1] - sp[i - 1][1]); run = []; };
  for (let i = 1; i < path.length; i++) {
    const k = path[i][1] * 100000 + path[i][0];
    if (seen.has(k) || Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]) >= 3) { if (run.length > 1) flush(); run = seen.has(k) ? [] : [path[i]]; if (!seen.has(k)) seen.add(k); continue; }
    seen.add(k); run.push(path[i]);
  }
  if (run.length > 1) flush();
  return { path: smooth, lengthPx: lenPx, loop: false, startFound: !!(best.near), width: img.w, height: img.h, skeleton: best.sk };
}

module.exports = { traceRoute };
