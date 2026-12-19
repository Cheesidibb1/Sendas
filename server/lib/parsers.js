'use strict';
const { XMLParser } = require('fast-xml-parser');
const { stats, limitPoints } = require('./geo');

const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  removeNSPrefix: true,
  parseTagValue: false,
  processEntities: false, // no entity expansion -> no billion-laughs
  isArray: (name) => ['trkseg', 'trk', 'trkpt', 'rtept', 'Trackpoint', 'Lap', 'Activity', 'Track'].includes(name),
});

const arr = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : null; };
const secs = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? t / 1000 : null; };
const validLL = (lat, lon) => lat != null && lon != null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0);

function parseGPX(text) {
  const doc = xml.parse(text);
  const gpx = doc.gpx;
  if (!gpx) throw new Error('Not a GPX file');
  const pts = [], hr = [];
  const take = (p) => {
    const lat = num(p['@lat']), lon = num(p['@lon']);
    if (!validLL(lat, lon)) return;
    pts.push([lat, lon, num(p.ele), p.time ? secs(p.time) : null]);
    const h = p.extensions && JSON.stringify(p.extensions).match(/"(?:hr|heartrate)":"?(\d+)/i);
    if (h) hr.push(Number(h[1]));
  };
  for (const trk of arr(gpx.trk)) for (const seg of arr(trk.trkseg)) for (const p of arr(seg.trkpt)) take(p);
  if (!pts.length) for (const r of arr(gpx.rte)) for (const p of arr(r.rtept)) take(p);
  const name = arr(gpx.trk)[0]?.name || gpx.metadata?.name || null;
  return { points: pts, hr, title: typeof name === 'string' ? name : null };
}

function parseTCX(text) {
  const doc = xml.parse(text);
  const db = doc.TrainingCenterDatabase;
  if (!db) throw new Error('Not a TCX file');
  const pts = [], hr = [];
  let calories = 0, sport = null;
  for (const act of arr(db.Activities?.Activity)) {
    sport = sport || act['@Sport'];
    for (const lap of arr(act.Lap)) {
      calories += num(lap.Calories) || 0;
      for (const tr of arr(lap.Track)) for (const p of arr(tr.Trackpoint)) {
        const lat = num(p.Position?.LatitudeDegrees), lon = num(p.Position?.LongitudeDegrees);
        if (!validLL(lat, lon)) continue;
        pts.push([lat, lon, num(p.AltitudeMeters), p.Time ? secs(p.Time) : null]);
        const h = num(p.HeartRateBpm?.Value);
        if (h) hr.push(h);
      }
    }
  }
  return { points: pts, hr, calories: calories || null, sport };
}

async function parseFIT(buf) {
  const FitParser = (await import('fit-file-parser')).default;
  const parser = new FitParser({ force: true, mode: 'list', speedUnit: 'm/s', lengthUnit: 'm' });
  const data = await parser.parseAsync(buf);
  const pts = [], hr = [];
  for (const r of data.records || []) {
    const lat = r.position_lat, lon = r.position_long;
    if (!validLL(lat, lon)) continue;
    pts.push([lat, lon, num(r.enhanced_altitude ?? r.altitude), r.timestamp ? new Date(r.timestamp).getTime() / 1000 : null]);
    if (r.heart_rate) hr.push(r.heart_rate);
  }
  const s = (data.sessions || [])[0];
  return { points: pts, hr, calories: s?.total_calories || null, sport: s?.sport || null };
}

function parseGeoJSON(obj) {
  const pts = [];
  const walk = (g, times) => {
    if (!g) return;
    if (g.type === 'FeatureCollection') return g.features.forEach((f) => walk(f.geometry, f.properties?.coordTimes));
    if (g.type === 'Feature') return walk(g.geometry, g.properties?.coordTimes);
    if (g.type === 'LineString') g.coordinates.forEach((c, i) => validLL(c[1], c[0]) && pts.push([c[1], c[0], num(c[2]), times?.[i] ? secs(times[i]) : null]));
    if (g.type === 'MultiLineString') g.coordinates.forEach((l) => walk({ type: 'LineString', coordinates: l }));
  };
  walk(obj);
  return { points: pts, hr: [] };
}

// Generic JSON (Health Connect / Google Fit style exports and our own format):
// accepts {points|route|locations|samples:[{lat|latitude, lon|lng|longitude, ele|altitude, time|timestamp}]}
function parseLooseJSON(obj) {
  if (obj && (obj.type === 'FeatureCollection' || obj.type === 'Feature' || obj.type === 'LineString')) return parseGeoJSON(obj);
  const list = Array.isArray(obj) ? obj : obj.points || obj.route || obj.locations || obj.samples || obj.coordinates;
  if (!Array.isArray(list)) throw new Error('Unrecognised JSON workout');
  const pts = [], hr = [];
  for (const p of list) {
    let lat, lon, ele, t;
    if (Array.isArray(p)) { [lat, lon, ele, t] = p; }
    else {
      lat = p.lat ?? p.latitude; lon = p.lon ?? p.lng ?? p.longitude; ele = p.ele ?? p.altitude ?? p.elevation;
      t = p.time ?? p.timestamp ?? p.t;
      if (p.hr ?? p.heartRate) hr.push(p.hr ?? p.heartRate);
    }
    lat = num(lat); lon = num(lon);
    if (!validLL(lat, lon)) continue;
    let ts = null;
    if (typeof t === 'string') ts = secs(t);
    else if (typeof t === 'number') ts = t > 1e12 ? t / 1000 : t;
    pts.push([lat, lon, num(ele), ts]);
  }
  return { points: pts, hr, title: obj.title || obj.name || null, sport: obj.sport || obj.activityType || null, calories: num(obj.calories) };
}

async function parseWorkoutFile(name, buf) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  const head = buf.subarray(0, 512).toString('utf8').trimStart();
  let r;
  if (ext === 'fit' || buf.subarray(8, 12).toString('ascii') === '.FIT') r = await parseFIT(buf);
  else if (ext === 'gpx' || /<gpx[\s>]/i.test(head)) r = parseGPX(buf.toString('utf8'));
  else if (ext === 'tcx' || /<TrainingCenterDatabase/i.test(head)) r = parseTCX(buf.toString('utf8'));
  else if (ext === 'json' || ext === 'geojson' || head[0] === '{' || head[0] === '[') r = parseLooseJSON(JSON.parse(buf.toString('utf8')));
  else throw new Error('Unsupported file type. Use GPX, TCX, FIT, GeoJSON or JSON.');
  if (r.points.length < 2) throw new Error('No GPS track found in that file.');
  const s = stats(r.points);
  const started = r.points.find((p) => p[3] != null);
  const hr = r.hr || [];
  return {
    title: r.title || null,
    sport: normaliseSport(r.sport),
    started_at: started ? new Date(started[3] * 1000).toISOString() : null,
    ...s,
    avg_hr: hr.length ? Math.round(hr.reduce((a, b) => a + b, 0) / hr.length) : null,
    calories: r.calories ? Math.round(r.calories) : null,
    points: limitPoints(r.points, 4000),
  };
}

function normaliseSport(s) {
  const v = String(s || '').toLowerCase();
  if (/mountain|mtb/.test(v)) return 'mtb';
  if (/gravel/.test(v)) return 'gravel';
  if (/e-?bike|electric/.test(v)) return 'ebike';
  return 'road';
}

module.exports = { parseWorkoutFile, normaliseSport };
