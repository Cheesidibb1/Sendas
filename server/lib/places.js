'use strict';
// Geocoding (Nominatim) and road data (Overpass) for auto-placing screenshot routes.
// Only the area text the user typed is sent to Nominatim; nothing else about the user is.
const fs = require('node:fs');
const path = require('node:path');
const { DATA_DIR } = require('../db');

const UA = 'Sendas/1.0 (self-hosted bike ride sharing)';
const CACHE_DIR = path.join(DATA_DIR, 'roads-cache');
fs.mkdirSync(CACHE_DIR, { recursive: true });

const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
const TILE = 0.05; // degrees (~5 km)

class PlaceError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

// ---- geocoding, serialised to respect Nominatim's 1 request/second policy ----
const geoCache = new Map();
let geoChain = Promise.resolve();
function geocode(query) {
  const key = query.trim().toLowerCase();
  if (geoCache.has(key)) return Promise.resolve(geoCache.get(key));
  const job = geoChain.then(async () => {
    if (geoCache.has(key)) return geoCache.get(key);
    const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=' + encodeURIComponent(query);
    let res;
    try { res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en' }, signal: AbortSignal.timeout(15000) }); }
    catch { throw new PlaceError(502, 'The place search service could not be reached. Try again in a moment.'); }
    if (!res.ok) throw new PlaceError(502, 'The place search service is unavailable right now.');
    const rows = await res.json();
    await new Promise((r) => setTimeout(r, 1100));
    if (!rows.length) throw new PlaceError(404, `Couldn't find “${query}”. Try a neighborhood, park, street or zip code.`);
    const r = rows[0], [s, n, w, e] = r.boundingbox.map(Number);
    const out = {
      lat: Number(r.lat), lon: Number(r.lon), name: r.display_name,
      span_m: Math.max((n - s) * 111320, (e - w) * 111320 * Math.cos((Number(r.lat) * Math.PI) / 180)),
    };
    if (geoCache.size > 500) geoCache.clear();
    geoCache.set(key, out);
    return out;
  });
  geoChain = job.catch(() => {});
  return job;
}

// ---- road tiles ----
const inflight = new Map();
async function overpassRace(query) {
  // Public Overpass servers are flaky (502s, busy dispatchers), so retry the race a few times.
  let last;
  for (let attempt = 0; attempt < 4; attempt++) {
    try { return await overpassOnce(query); } catch (e) { last = e; await new Promise((r) => setTimeout(r, 2500 * (attempt + 1))); }
  }
  throw last;
}
async function overpassOnce(query) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 110000);
  try {
    return await Promise.any(OVERPASS.map(async (url) => {
      const res = await fetch(url, { method: 'POST', headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'data=' + encodeURIComponent(query), signal: ctl.signal });
      if (!res.ok) throw new Error('overpass ' + res.status);
      const j = await res.json();
      if (!Array.isArray(j.elements)) throw new Error('bad overpass response');
      return j;
    }));
  } finally { clearTimeout(timer); ctl.abort(); }
}

async function loadTile(ix, iy) {
  const file = path.join(CACHE_DIR, `${ix}_${iy}.json`);
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* not cached */ }
  if (inflight.has(file)) return inflight.get(file);
  const p = (async () => {
    const s = iy * TILE, w = ix * TILE, n = s + TILE, e = w + TILE;
    const q = `[out:json][timeout:100];way["highway"~"^(trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|cycleway|footway|path|track|pedestrian)$"]["footway"!~"sidewalk|crossing"]["service"!~"parking_aisle|driveway|drive-through"](${s},${w},${n},${e});out skel geom qt;`;
    let j;
    try { j = await overpassRace(q); }
    catch { throw new PlaceError(502, 'The map data service is busy or unreachable. Try again in a minute.'); }
    const ways = [];
    for (const el of j.elements) if (el.geometry && el.geometry.length > 1) ways.push(el.geometry.map((g) => [Math.round(g.lat * 1e5) / 1e5, Math.round(g.lon * 1e5) / 1e5]));
    fs.writeFileSync(file + '.tmp', JSON.stringify(ways));
    fs.renameSync(file + '.tmp', file);
    return ways;
  })().finally(() => inflight.delete(file));
  inflight.set(file, p);
  return p;
}

async function roadsAround(lat, lon, radiusM) {
  const dLat = radiusM / 111320, dLon = radiusM / (111320 * Math.cos((lat * Math.PI) / 180));
  const tiles = [];
  for (let iy = Math.floor((lat - dLat) / TILE); iy <= Math.floor((lat + dLat) / TILE); iy++)
    for (let ix = Math.floor((lon - dLon) / TILE); ix <= Math.floor((lon + dLon) / TILE); ix++) tiles.push([ix, iy]);
  if (tiles.length > 12) throw new PlaceError(400, 'That search area is too large. Try a more specific place.');
  const out = [];
  for (let i = 0; i < tiles.length; i += 3) { // 3 tiles at a time keeps us polite to the public servers
    const got = await Promise.all(tiles.slice(i, i + 3).map(([x, y]) => loadTile(x, y)));
    for (const g of got) for (const w of g) out.push(w);
  }
  return out;
}

module.exports = { geocode, roadsAround, PlaceError };
