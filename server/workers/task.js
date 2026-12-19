'use strict';
// Runs inside a worker_thread. All CPU-heavy work (parsing, pixel tracing, OCR) lives here
// so the HTTP event loop never blocks.
const { parentPort } = require('node:worker_threads');
const { parseWorkoutFile } = require('../lib/parsers');
const { traceRoute } = require('../lib/imageRoute');
const { parseStatsText } = require('../lib/ocr');
const { limitPoints, stats } = require('../lib/geo');
const { matchRoute } = require('../lib/matcher');

let ocrWorker = null;
async function getOcr() {
  if (!ocrWorker) {
    const { createWorker } = require('tesseract.js');
    const eng = require('@tesseract.js-data/eng');
    ocrWorker = await createWorker('eng', 1, { langPath: eng.langPath, gzip: eng.gzip, cacheMethod: 'none', logger: () => {} });
  }
  return ocrWorker;
}

async function readImage(buf) {
  const warnings = [];
  // Pixel tracing and OCR are independent: run tracing synchronously, OCR async.
  let trace = null, text = '';
  try { trace = traceRoute(buf); } catch (e) { warnings.push(e.message); }
  try {
    const w = await getOcr();
    const { data } = await w.recognize(buf);
    text = data.text || '';
  } catch (e) { warnings.push('Text recognition failed: ' + e.message); }
  const details = parseStatsText(text);
  let shape = null;
  if (trace) {
    // Metres-per-pixel from the OCR'd distance; null if we couldn't read one.
    const mpp = details.distance_m ? details.distance_m / trace.lengthPx : null;
    const p0 = trace.path[0];
    shape = {
      loop: trace.loop,
      mpp,
      // Local pixel coordinates, y flipped so +y is north; client scales by mpp.
      px: trace.path.map(([x, y]) => [Math.round((x - p0[0]) * 10) / 10, Math.round((p0[1] - y) * 10) / 10]),
      lengthPx: trace.lengthPx,
    };
    if (!mpp) warnings.push('Could not read the distance from the image; enter it to scale the route.');
  }
  if (!Object.keys(details).length) warnings.push('No workout details were recognised in the text.');
  return { details, shape, warnings, ocrText: text.slice(0, 2000) };
}

const handlers = {
  async file({ name, buf }) { return parseWorkoutFile(name, Buffer.from(buf)); },
  async image({ buf }) { return readImage(Buffer.from(buf)); },
  async match(p) { return matchRoute(p); },
  async sanitize({ points }) {
    const pts = limitPoints(points, 4000);
    return { points: pts, ...stats(pts) };
  },
};

parentPort.on('message', async ({ id, type, payload }) => {
  try {
    const result = await handlers[type](payload);
    parentPort.postMessage({ id, ok: true, result });
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: err.message || String(err) });
  }
});
