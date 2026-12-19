'use strict';
// Parse workout stats out of OCR text. Handles Apple Fitness/Maps and common Android apps.
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function parseStatsText(raw) {
  const text = raw.replace(/[|]/g, ' ').replace(/\u00a0/g, ' ');
  const out = {};
  const f = (s) => parseFloat(String(s).replace(',', '.'));

  const d = text.match(/(\d{1,3}(?:[.,]\d{1,2})?)\s*(km|mi|kilometers?|miles?)\b/i);
  if (d) {
    const v = f(d[1]);
    out.distance_m = Math.round(v * (/^k/i.test(d[2]) ? 1000 : 1609.344));
    out.distance_unit = /^k/i.test(d[2]) ? 'km' : 'mi';
  }

  let t = text.match(/\b(\d{1,2}):(\d{2}):(\d{2})\b/);
  if (t) out.moving_s = +t[1] * 3600 + +t[2] * 60 + +t[3];
  else if ((t = text.match(/(\d{1,2})\s*h(?:ours?|r)?\s*(\d{1,2})\s*m(?:in(?:ute)?s?)?/i))) out.moving_s = +t[1] * 3600 + +t[2] * 60;
  else if ((t = text.match(/\b(\d{1,3}):(\d{2})\b(?!:)/))) out.moving_s = +t[1] * 60 + +t[2];
  else if ((t = text.match(/\b(\d{1,3})\s*min/i))) out.moving_s = +t[1] * 60;

  const e = text.match(/elevation(?:\s*gain)?\D{0,12}(\d[\d,]*)\s*(m|ft)\b/i) || text.match(/(\d[\d,]*)\s*(m|ft)\s*(?:elev|climb|gain)/i);
  const e2 = !e && /elev|gain|climb/i.test(text) ? text.match(/\b(\d{2,5})(M|FT)\b/) : null; // label garbled by OCR; value like "312M"
  const em = e || e2;
  if (em) { const v = +em[1].replace(/,/g, ''); out.elev_gain_m = Math.round(/ft/i.test(em[2]) ? v * 0.3048 : v); }

  const c = text.match(/(\d[\d,]*)\s*(?:kcal|cal)\b/i);
  if (c) out.calories = +c[1].replace(/,/g, '');

  const hr = text.match(/(\d{2,3})\s*bpm/i);
  if (hr) out.avg_hr = +hr[1];

  const sp = text.match(/(\d{1,2}(?:[.,]\d{1,2})?)\s*(km\/h|kph|mph)/i);
  if (sp) out.avg_speed_ms = f(sp[1]) * (/mph/i.test(sp[2]) ? 0.44704 : 1 / 3.6);

  const dt = text.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?/i)
    || null;
  if (dt) {
    const y = dt[3] ? +dt[3] : new Date().getFullYear();
    const dtm = new Date(Date.UTC(y, MONTHS.indexOf(dt[1].toLowerCase()), +dt[2], 12));
    if (!isNaN(dtm)) out.started_at = dtm.toISOString();
  }
  if (out.moving_s && out.distance_m && !out.avg_speed_ms) out.avg_speed_ms = out.distance_m / out.moving_s;
  return out;
}

module.exports = { parseStatsText };
