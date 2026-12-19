'use strict';
// ---------- helpers ----------
const $app = document.getElementById('app');
const $nav = document.getElementById('nav');
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(kid));
  return el;
}
const svgNS = 'http://www.w3.org/2000/svg';
let me = null;
async function api(path, { method = 'GET', json, body, headers } = {}) {
  const res = await fetch(path, {
    method, credentials: 'same-origin',
    headers: { 'X-Sendas': '1', ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: json ? JSON.stringify(json) : body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}
let toastT;
function toast(msg) { const t = document.getElementById('toast'); t.textContent = msg; t.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), 3200); }
const fmtKm = (m) => (m / 1000).toFixed(m >= 100000 ? 0 : 1) + ' km';
const fmtDur = (s) => { if (s == null) return '—'; const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60); return hh ? `${hh}h ${String(mm).padStart(2, '0')}m` : `${mm}m ${String(Math.round(s % 60)).padStart(2, '0')}s`; };
const fmtSpeed = (v) => (v == null ? '—' : (v * 3.6).toFixed(1) + ' km/h');
const fmtDate = (iso, ms) => { const d = iso ? new Date(iso) : new Date(ms); return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); };
const stat = (label, value) => h('div', { class: 'stat' }, h('b', {}, value), h('span', {}, label));
function rideStats(r) {
  return h('div', { class: 'stats' }, stat('Distance', fmtKm(r.distance_m)), stat('Moving', fmtDur(r.moving_s)), stat('Avg speed', fmtSpeed(r.avg_speed_ms)),
    r.elev_gain_m != null ? stat('Climb', r.elev_gain_m + ' m') : null, r.avg_hr ? stat('Avg HR', r.avg_hr + ' bpm') : null, r.calories ? stat('Calories', r.calories) : null);
}

// ---------- router ----------
const routes = [];
const on = (re, fn) => routes.push([re, fn]);
let navToken = 0, activeMaps = [];
async function render(path) {
  const token = ++navToken;
  activeMaps.forEach((m) => m.remove()); activeMaps = [];
  for (const [re, fn] of routes) {
    const m = re.exec(path);
    if (!m) continue;
    $app.replaceChildren(h('p', { class: 'meta' }, 'Loading…'));
    try { const view = await fn(...m.slice(1)); if (token === navToken) { $app.replaceChildren(view); $app.focus({ preventScroll: true }); window.scrollTo(0, 0); } }
    catch (e) { if (token === navToken) $app.replaceChildren(h('div', { class: 'card' }, h('h2', {}, 'Something went wrong'), h('p', {}, e.message))); }
    return;
  }
  $app.replaceChildren(h('div', { class: 'card' }, h('h2', {}, 'Page not found'), h('a', { href: '/', 'data-link': '' }, 'Back to the feed')));
}
function go(path) { history.pushState({}, '', path); render(path); }
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-link]');
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
  e.preventDefault(); go(a.getAttribute('href'));
});
window.addEventListener('popstate', () => render(location.pathname));

function renderNav() {
  $nav.replaceChildren(...(me ? [
    h('a', { class: 'btn primary', href: '/new', 'data-link': '' }, 'Add ride'),
    h('a', { class: 'btn', href: '/u/' + me.username, 'data-link': '' }, me.username),
    h('a', { class: 'btn', href: '/settings', 'data-link': '' }, 'Privacy'),
    me.is_admin ? h('a', { class: 'btn', href: '/admin', 'data-link': '' }, 'Admin') : null,
    h('button', { onclick: async () => { await api('/api/auth/logout', { method: 'POST' }); me = null; renderNav(); go('/'); } }, 'Sign out'),
  ] : [h('a', { class: 'btn primary', href: '/login', 'data-link': '' }, 'Sign in')]));
}
const needAuth = () => { if (!me) { go('/login'); return true; } };

// ---------- maps ----------
function newMap(el) {
  const map = L.map(el, { zoomControl: true, attributionControl: true });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, referrerPolicy: 'strict-origin-when-cross-origin', attribution: '© OpenStreetMap contributors' }).addTo(map);
  activeMaps.push(map);
  return map;
}
function thumb(points) {
  const svg = document.createElementNS(svgNS, 'svg'); svg.setAttribute('class', 'thumb'); svg.setAttribute('viewBox', '0 0 300 120'); svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', 'Route outline');
  if (points.length > 1) {
    const lat0 = points[0][0] * Math.PI / 180, xs = points.map((p) => p[1] * Math.cos(lat0)), ys = points.map((p) => -p[0]);
    const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
    const s = Math.min(280 / (maxX - minX || 1), 100 / (maxY - minY || 1)), ox = (300 - (maxX - minX) * s) / 2, oy = (120 - (maxY - minY) * s) / 2;
    const p = document.createElementNS(svgNS, 'path');
    p.setAttribute('d', points.map((_, i) => (i ? 'L' : 'M') + (ox + (xs[i] - minX) * s).toFixed(1) + ' ' + (oy + (ys[i] - minY) * s).toFixed(1)).join(''));
    svg.append(p);
  }
  return svg;
}
const card = (r) => h('a', { class: 'card ride-card', href: '/r/' + r.id, 'data-link': '' },
  r.featured ? h('span', { class: 'badge' }, 'Creator’s ride') : null, thumb(r.preview || []), h('h3', {}, r.title),
  h('div', { class: 'meta' }, `${r.username} · ${fmtDate(r.started_at, r.created_at)}${r.visibility !== 'public' ? ' · ' + r.visibility : ''}`),
  h('div', { class: 'stats' }, stat('Distance', fmtKm(r.distance_m)), stat('Moving', fmtDur(r.moving_s)), r.elev_gain_m != null ? stat('Climb', r.elev_gain_m + ' m') : null));

async function feedList(url, empty) {
  const wrap = h('div', { class: 'stack' }), grid = h('div', { class: 'grid feed' });
  const more = h('button', {}, 'Load more');
  let next = null;
  const load = async (before) => {
    const d = await api(url + (before ? (url.includes('?') ? '&' : '?') + 'before=' + before : ''));
    d.rides.forEach((r) => grid.append(card(r))); next = d.next; more.hidden = !next;
    if (!grid.children.length) grid.replaceWith(h('p', { class: 'meta' }, empty));
    return d;
  };
  more.onclick = () => load(next);
  wrap.append(grid, more);
  const first = await load();
  return { el: wrap, first };
}

// ---------- views ----------
on(/^\/$/, async () => {
  const { el } = await feedList('/api/rides', 'No public rides yet. Be the first to add one.');
  const feat = await api('/api/featured');
  const featured = feat.rides.length ? h('section', { class: 'stack' }, h('h2', {}, 'Creator’s rides'), h('div', { class: 'grid feed' }, feat.rides.map(card))) : null;
  return h('div', { class: 'stack' }, h('section', { class: 'hero' }, h('h1', {}, 'Share the ride, not your doorstep.'),
    h('p', {}, 'Import a workout from Apple Maps or Android, plot it on a map, and share it. Start and end are blurred by default so people see where you rode, not where you live.'),
    me ? null : h('a', { class: 'btn primary', href: '/login', 'data-link': '' }, 'Create an account')), featured, h('h2', {}, 'Recent rides'), el);
});

on(/^\/u\/(\w+)$/, async (name) => {
  const { el, first } = await feedList(`/api/users/${name}/rides`, 'No rides to show.');
  const r = first.rider;
  return h('div', { class: 'stack' }, h('h1', {}, r.username), h('div', { class: 'stats' }, stat('Rides', r.rides), stat('Distance', fmtKm(r.distance_m)), stat('Climb', Math.round(r.elev_gain_m) + ' m')), el);
});

on(/^\/r\/([\w-]+)$/, async (id) => {
  const { ride: r } = await api('/api/rides/' + id);
  const mapEl = h('div', { class: 'map', role: 'img', 'aria-label': 'Map of the ride route' });
  const view = h('div', { class: 'stack' });
  const info = h('div', { class: 'note priv' });
  view.append(h('div', {}, h('h1', {}, r.title), h('div', { class: 'meta' }, `${r.username} · ${fmtDate(r.started_at, r.created_at)} · ${r.sport}${r.visibility !== 'public' ? ' · ' + r.visibility : ''}`)),
    rideStats(r), mapEl, info);
  if (r.description) view.append(h('p', {}, r.description));
  setTimeout(() => {
    const map = newMap(mapEl); let line = null, mode = 'public';
    const draw = () => {
      if (line) line.remove();
      const pts = mode === 'full' ? r.full_route : r.route;
      if (pts && pts.length > 1) { line = L.polyline(pts, { color: '#c2410c', weight: 4 }).addTo(map); map.fitBounds(line.getBounds(), { padding: [20, 20] }); }
      else { map.setView([20, 0], 2); }
      info.textContent = r.route_hidden ? 'This ride is short, so the route is fully hidden to protect the rider’s location.'
        : mode === 'full' ? 'Showing the complete route. Only you can see this.'
        : r.blur_applied_m ? `Start and end are hidden: about ${r.blur_applied_m} m around each is not shown.` : 'Privacy blur is off for this ride.';
    };
    draw();
    if (r.owner && r.full_route) {
      const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Route view' },
        ...[['public', 'What others see'], ['full', 'Full route (you)']].map(([m, t]) => h('button', { 'aria-pressed': String(m === mode), onclick: (e) => { mode = m; seg.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b === e.currentTarget))); draw(); } }, t)));
      mapEl.before(seg);
    }
  }, 0);
  if (r.owner) view.append(rideEditor(r));
  return view;
});

function blurFields(initial) {
  const on_ = h('input', { type: 'checkbox', id: 'blur-on', ...(initial.enabled ? { checked: true } : {}) });
  const opts = [100, 200, 400, 800, 1500];
  const rad = h('select', { id: 'blur-r', 'aria-label': 'Blur radius' }, ...opts.map((v) => h('option', { value: v, ...(v === initial.radius ? { selected: true } : {}) }, v >= 1000 ? v / 1000 + ' km' : v + ' m')));
  if (!opts.includes(initial.radius)) rad.prepend(h('option', { value: initial.radius, selected: true }, initial.radius + ' m'));
  rad.disabled = !on_.checked;
  on_.onchange = () => { rad.disabled = !on_.checked; };
  return { el: h('div', { class: 'card priv note' }, h('label', { class: 'check', for: 'blur-on' }, on_, h('span', {}, 'Hide the start and end of this ride', h('div', { class: 'hint' }, 'Recommended. Hides the beginning and end of the route from everyone but you, so your home or workplace isn’t exposed. Turn it off only if you’re comfortable sharing exact start and end points.'))), h('label', { for: 'blur-r' }, 'Hide the first and last'), rad),
    get: () => ({ blur_enabled: on_.checked, blur_radius_m: Number(rad.value) }) };
}

function rideEditor(r) {
  const title = h('input', { type: 'text', id: 'e-title', value: r.title, maxlength: 120 });
  const desc = h('textarea', { id: 'e-desc', rows: 3, maxlength: 2000 }, r.description);
  const vis = h('select', { id: 'e-vis' }, ...['public', 'unlisted', 'private'].map((v) => h('option', { value: v, ...(v === r.visibility ? { selected: true } : {}) }, { public: 'Public — shown in the feed', unlisted: 'Unlisted — anyone with the link', private: 'Private — only me' }[v])));
  const bf = blurFields({ enabled: r.blur_enabled, radius: r.blur_radius_m });
  const feat = me && me.is_admin ? h('input', { type: 'checkbox', id: 'e-feat', ...(r.featured ? { checked: true } : {}) }) : null;
  return h('details', { class: 'card' }, h('summary', {}, 'Edit ride'),
    h('label', { for: 'e-title' }, 'Title'), title, h('label', { for: 'e-desc' }, 'Description'), desc, h('label', { for: 'e-vis' }, 'Who can see it'), vis, h('div', { style: 'margin-top:.8rem' }, bf.el),
    feat ? h('label', { class: 'check', for: 'e-feat' }, feat, 'Feature on the home page as a creator’s ride (public rides only)') : null,
    h('div', { class: 'row tight', style: 'margin-top:1rem' },
      h('button', { class: 'primary', onclick: async () => { try { await api('/api/rides/' + r.id, { method: 'PATCH', json: { title: title.value, description: desc.value, visibility: vis.value, ...(feat ? { featured: feat.checked } : {}), ...bf.get() } }); toast('Saved'); render(location.pathname); } catch (e) { toast(e.message); } } }, 'Save changes'),
      h('button', { class: 'danger', onclick: async () => { if (!confirm('Delete this ride permanently?')) return; await api('/api/rides/' + r.id, { method: 'DELETE' }); toast('Ride deleted'); go('/'); } }, 'Delete ride')));
}

on(/^\/login$/, async () => {
  let mode = 'login';
  const u = h('input', { type: 'text', id: 'u', autocomplete: 'username', required: true }), p = h('input', { type: 'password', id: 'p', autocomplete: 'current-password', required: true, minlength: 8 });
  const err = h('p', { class: 'warn', role: 'alert' }), title = h('h1', {}, 'Sign in'), submit = h('button', { class: 'primary', type: 'submit' }, 'Sign in'), swap = h('button', { type: 'button' }, 'Need an account? Sign up');
  const form = h('form', { class: 'card narrow stack', onsubmit: async (e) => {
    e.preventDefault(); err.textContent = ''; submit.disabled = true;
    try { const d = await api('/api/auth/' + (mode === 'login' ? 'login' : 'register'), { method: 'POST', json: { username: u.value, password: p.value } }); me = d.user; renderNav(); go('/'); }
    catch (x) { err.textContent = x.message; } finally { submit.disabled = false; }
  } }, title, h('div', {}, h('label', { for: 'u' }, 'Username'), u, h('label', { for: 'p' }, 'Password'), p, h('p', { class: 'hint' }, 'Passwords need at least 8 characters.')), err, submit, swap);
  swap.onclick = () => { mode = mode === 'login' ? 'register' : 'login'; title.textContent = submit.textContent = mode === 'login' ? 'Sign in' : 'Create account'; swap.textContent = mode === 'login' ? 'Need an account? Sign up' : 'Have an account? Sign in'; p.autocomplete = mode === 'login' ? 'current-password' : 'new-password'; };
  return form;
});

on(/^\/settings$/, async () => {
  if (needAuth()) return h('div');
  const bf = blurFields({ enabled: !!me.blur_enabled, radius: me.blur_radius_m });
  const vis = h('select', { id: 'dv' }, ...['public', 'unlisted', 'private'].map((v) => h('option', { value: v, ...(v === me.default_visibility ? { selected: true } : {}) }, v)));
  return h('div', { class: 'stack narrow', style: 'max-width:560px' }, h('h1', {}, 'Privacy defaults'), h('p', { class: 'meta' }, 'These apply to new rides. You can change them per ride at any time, and existing rides keep their own setting.'),
    bf.el, h('div', {}, h('label', { for: 'dv' }, 'Default visibility'), vis),
    h('button', { class: 'primary', onclick: async () => { try { const d = await api('/api/me/settings', { method: 'PATCH', json: { ...bf.get(), default_visibility: vis.value } }); me = d.user; toast('Saved'); } catch (e) { toast(e.message); } } }, 'Save'));
});

// ---------- admin ----------
on(/^\/admin$/, async () => {
  if (!me || !me.is_admin) return h('div', { class: 'card' }, h('h2', {}, 'Admins only'), h('p', {}, 'You need an admin account to see this page.'));
  const list = h('div', { class: 'stack' });
  const refresh = async () => {
    const { rides } = await api('/api/featured?limit=50');
    list.replaceChildren(rides.length ? h('div', { class: 'stack' }, rides.map((r) => h('div', { class: 'card row' },
      h('div', { style: 'flex:3 1 240px' }, h('a', { href: '/r/' + r.id, 'data-link': '' }, h('b', {}, r.title)), h('div', { class: 'meta' }, fmtKm(r.distance_m) + ' · ' + fmtDate(r.started_at, r.created_at))),
      h('div', { class: 'row tight' },
        h('button', { onclick: async () => { await api('/api/rides/' + r.id, { method: 'PATCH', json: { featured: false } }); toast('Removed from home page'); refresh(); } }, 'Unfeature'),
        h('button', { class: 'danger', onclick: async () => { if (!confirm('Delete this ride permanently?')) return; await api('/api/rides/' + r.id, { method: 'DELETE' }); refresh(); } }, 'Delete'))))) : h('p', { class: 'meta' }, 'No featured rides yet. Add one below.'));
  };
  await refresh();
  return h('div', { class: 'stack' }, h('h1', {}, 'Admin'),
    h('section', { class: 'stack' }, h('h2', {}, 'Featured creator’s rides'), h('p', { class: 'meta' }, 'These appear at the top of the home page under your name. You can also feature any of your existing rides from its Edit panel.'), list),
    h('section', { class: 'stack' }, h('h2', {}, 'Add a creator’s ride'), h('div', { class: 'note' }, 'Rides added here are public and featured on the home page. Privacy blur still applies, so consider keeping it on for your own start and end.'), importTabs(true)));
});

// ---------- import ----------
function importTabs(feat) {
  const body = h('div'); let tab = 'file';
  const tabs = h('div', { class: 'tabs', role: 'tablist' });
  const show = () => {
    tabs.replaceChildren(...[['file', 'Workout file'], ['image', 'Screenshot']].map(([k, t]) => h('button', { role: 'tab', 'aria-selected': String(tab === k), onclick: () => { tab = k; show(); } }, t)));
    body.replaceChildren(tab === 'file' ? fileImport(feat) : imageImport(feat));
  };
  show();
  return h('div', { class: 'stack' }, tabs, body);
}
on(/^\/new$/, async () => {
  if (needAuth()) return h('div');
  return h('div', { class: 'stack' }, h('h1', {}, 'Add a ride'), importTabs(false));
});

function dropzone(accept, label, onFile) {
  const input = h('input', { type: 'file', accept, hidden: true, id: 'file-in' });
  const z = h('div', { class: 'drop' }, h('p', {}, label), h('button', { type: 'button', onclick: () => input.click() }, 'Choose a file'));
  input.onchange = () => input.files[0] && onFile(input.files[0]);
  z.addEventListener('dragover', (e) => { e.preventDefault(); z.classList.add('over'); });
  z.addEventListener('dragleave', () => z.classList.remove('over'));
  z.addEventListener('drop', (e) => { e.preventDefault(); z.classList.remove('over'); e.dataTransfer.files[0] && onFile(e.dataTransfer.files[0]); });
  z.append(input);
  return z;
}

function detailsForm(d) {
  const f = (id, label, val, attrs = {}) => h('div', {}, h('label', { for: id }, label), h('input', { id, type: 'number', value: val ?? '', ...attrs }));
  return h('div', { class: 'row' },
    f('f-dist', 'Distance (km)', d.distance_m ? (d.distance_m / 1000).toFixed(2) : '', { step: '0.01', min: '0.1' }),
    f('f-time', 'Moving time (min)', d.moving_s ? Math.round(d.moving_s / 60) : '', { min: '1' }),
    f('f-elev', 'Climb (m)', d.elev_gain_m ?? '', { min: '0' }),
    f('f-hr', 'Avg heart rate', d.avg_hr ?? '', { min: '30', max: '250' }),
    f('f-cal', 'Calories', d.calories ?? '', { min: '0' }));
}
const val = (id) => { const v = document.getElementById(id)?.value; return v === '' || v == null ? null : Number(v); };

function publishForm(draft, getPoints, source, feat) {
  const title = h('input', { type: 'text', id: 'p-title', value: draft.title || 'Bike ride', maxlength: 120 });
  const desc = h('textarea', { id: 'p-desc', rows: 2, maxlength: 2000 });
  const sport = h('select', { id: 'p-sport' }, ...[['road', 'Road'], ['gravel', 'Gravel'], ['mtb', 'Mountain'], ['ebike', 'E-bike']].map(([v, t]) => h('option', { value: v, ...(v === draft.sport ? { selected: true } : {}) }, t)));
  const vis = h('select', { id: 'p-vis' }, ...[['public', 'Public'], ['unlisted', 'Unlisted'], ['private', 'Private']].map(([v, t]) => h('option', { value: v, ...(v === me.default_visibility ? { selected: true } : {}) }, t)));
  const bf = blurFields({ enabled: !!me.blur_enabled, radius: me.blur_radius_m });
  const btn = h('button', { class: 'primary', onclick: async () => {
    const points = getPoints();
    if (!points) return toast('Place the route on the map first.');
    btn.disabled = true;
    try {
      const d = await api('/api/rides', { method: 'POST', json: { source, points, title: title.value, description: desc.value, sport: sport.value, visibility: vis.value, started_at: draft.started_at,
        distance_m: val('f-dist') != null ? val('f-dist') * 1000 : null, moving_s: val('f-time') != null ? val('f-time') * 60 : null, elev_gain_m: val('f-elev'), avg_hr: val('f-hr'), calories: val('f-cal'), featured: !!feat, ...bf.get() } });
      toast('Ride posted'); go('/r/' + d.id);
    } catch (e) { toast(e.message); btn.disabled = false; }
  } }, 'Post ride');
  return h('div', { class: 'stack' }, h('div', { class: 'row' }, h('div', { style: 'flex:2 1 260px' }, h('label', { for: 'p-title' }, 'Title'), title), h('div', {}, h('label', { for: 'p-sport' }, 'Type'), sport), h('div', {}, h('label', { for: 'p-vis' }, 'Who can see it'), vis)),
    h('div', {}, h('label', { for: 'p-desc' }, 'Notes'), desc), bf.el, btn);
}

function fileImport(feat) {
  const out = h('div', { class: 'stack' });
  const dz = dropzone('.gpx,.tcx,.fit,.json,.geojson', 'Drop a workout file from your Android device or bike computer. GPX, TCX, FIT, GeoJSON and JSON are supported.', async (file) => {
    out.replaceChildren(h('p', { class: 'meta' }, 'Reading workout…'));
    try {
      const { draft } = await api('/api/import/file?name=' + encodeURIComponent(file.name), { method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' } });
      const mapEl = h('div', { class: 'map' });
      out.replaceChildren(h('div', { class: 'note' }, `Found ${draft.points.length} track points, ${fmtKm(draft.distance_m)}. Review the details below. The map shows your full route; other people only see the privacy-blurred version.`), mapEl, detailsForm(draft), publishForm(draft, () => draft.points, 'file', feat));
      setTimeout(() => { const m = newMap(mapEl); const l = L.polyline(draft.points.map((p) => [p[0], p[1]]), { color: '#c2410c', weight: 4 }).addTo(m); m.fitBounds(l.getBounds(), { padding: [20, 20] }); }, 0);
    } catch (e) { out.replaceChildren(h('p', { class: 'warn', role: 'alert' }, e.message)); }
  });
  return h('div', { class: 'stack' }, dz, out);
}

// Phones and browsers can hand us WebP/HEIC/etc.; re-encode anything that isn't PNG/JPEG.
async function toUploadable(file) {
  if (/^image\/(png|jpeg)$/.test(file.type)) return file;
  try {
    const bmp = await createImageBitmap(file);
    const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
    c.getContext('2d').drawImage(bmp, 0, 0);
    return await new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej()), 'image/png'));
  } catch { throw new Error('This browser can’t read that image format. Try a PNG or JPEG screenshot.'); }
}

function imageImport(feat) {
  const out = h('div', { class: 'stack' });
  const dz = dropzone('image/*', 'Drop a screenshot of a workout from Apple Maps / Fitness or an Android fitness app. We read the stats and trace the route line. The image is processed in memory and never stored.', async (file) => {
    out.replaceChildren(h('p', { class: 'meta' }, 'Reading screenshot — this can take a few seconds…'));
    try {
      const res = await api('/api/import/image', { method: 'POST', body: await toUploadable(file), headers: { 'Content-Type': 'application/octet-stream' } });
      out.replaceChildren(placeRoute(res, feat));
    } catch (e) { out.replaceChildren(h('p', { class: 'warn', role: 'alert' }, e.message)); }
  });
  return h('div', { class: 'stack' }, dz, out);
}

function placeRoute({ details, shape, warnings }, feat) {
  if (!shape) return h('div', { class: 'stack' }, ...warnings.map((w) => h('p', { class: 'warn' }, w)), h('p', {}, 'Try a screenshot where the route line is clearly visible, or export a GPX file instead.'));
  const view = h('div', { class: 'stack' });
  let anchor = null, rot = 0, scale = 1, flip = false, line = null, dot = null, map;
  const mapEl = h('div', { class: 'map', role: 'application', 'aria-label': 'Map: click to place the start of your route' });
  const latlon = h('input', { type: 'text', id: 'll', placeholder: 'e.g. 51.5072, -0.1276' });
  const rotIn = h('input', { type: 'range', id: 'rot', min: -180, max: 180, step: 0.25, value: 0 });
  const scIn = h('input', { type: 'range', id: 'sc', min: 50, max: 200, step: 0.5, value: 100 });
  const mpp = () => { const d = val('f-dist'); return d ? (d * 1000) / shape.lengthPx : shape.mpp || 1; };
  const compute = () => {
    if (!anchor) return null;
    const a = (rot * Math.PI) / 180, k = mpp() * scale, cos = Math.cos(a), sin = Math.sin(a), lat0 = (anchor[0] * Math.PI) / 180;
    const src = flip ? [...shape.px].reverse().map(([x, y], i, arr) => [x - arr[0][0], y - arr[0][1]]) : shape.px;
    return src.map(([x, y]) => { const X = (x * cos - y * sin) * k, Y = (x * sin + y * cos) * k; return [anchor[0] + Y / 111320, anchor[1] + X / (111320 * Math.cos(lat0))]; });
  };
  const redraw = () => {
    const pts = compute(); if (!pts) return;
    line ? line.setLatLngs(pts) : (line = L.polyline(pts, { color: '#c2410c', weight: 4 }).addTo(map));
    dot ? dot.setLatLng(anchor) : (dot = L.circleMarker(anchor, { radius: 7, color: '#fff', weight: 2, fillColor: '#166534', fillOpacity: 1 }).addTo(map));
  };
  setTimeout(() => {
    map = newMap(mapEl); map.setView([20, 0], 2);
    map.on('click', (e) => { anchor = [e.latlng.lat, e.latlng.lng]; redraw(); });
  }, 0);
  latlon.onchange = () => {
    const m = latlon.value.match(/(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)/);
    if (m && Math.abs(+m[1]) <= 90 && Math.abs(+m[2]) <= 180) { anchor = [+m[1], +m[2]]; redraw(); map.fitBounds(line.getBounds(), { padding: [30, 30] }); } else toast('Enter latitude, longitude');
  };
  rotIn.oninput = () => { rot = +rotIn.value; redraw(); };
  scIn.oninput = () => { scale = +scIn.value / 100; redraw(); };
  const locate = h('button', { type: 'button', onclick: () => navigator.geolocation ? navigator.geolocation.getCurrentPosition((p) => map.setView([p.coords.latitude, p.coords.longitude], 13), () => toast('Location unavailable')) : toast('Location unavailable') }, 'Center on my location');
  const flipBtn = h('button', { type: 'button', onclick: () => { const pts = compute(); flip = !flip; if (pts) anchor = pts[pts.length - 1]; redraw(); } }, 'Reverse direction');

  // ---- automatic placement ----
  let cands = [], ci = 0, placeName = '';
  const area = h('input', { type: 'text', id: 'area', placeholder: 'e.g. Las Sendas, Mesa AZ', maxlength: 120, autocomplete: 'off' });
  const status = h('p', { class: 'meta', role: 'status' });
  const nextBtn = h('button', { type: 'button', hidden: true, onclick: () => apply((ci + 1) % cands.length) }, 'Try another match');
  const apply = (i) => {
    ci = i; const c = cands[i];
    anchor = c.anchor; rot = c.rot; scale = c.scale; rotIn.value = rot; scIn.value = scale * 100; redraw();
    map.fitBounds(line.getBounds(), { padding: [30, 30] });
    const good = c.on_road >= 0.7;
    status.className = good ? 'meta' : 'meta warn';
    status.textContent = (good ? 'Placed near ' : 'Best guess near ') + placeName.split(',').slice(0, 2).join(',') + '. ' + Math.round(c.on_road * 100) + '% of the route lies on a mapped road (match ' + (i + 1) + ' of ' + cands.length + ').' + (good ? ' Check it against the roads and nudge it below if needed.' : ' That is low: try a more specific area, or place it by hand.');
    nextBtn.hidden = cands.length < 2;
  };
  const findBtn = h('button', { class: 'primary', type: 'button', onclick: async () => {
    if (!val('f-dist')) return toast('Enter the distance first so the route can be sized.');
    if (area.value.trim().length < 3) return toast('Enter the area the ride was in.');
    findBtn.disabled = true; status.className = 'meta';
    status.textContent = 'Looking up the area and its roads… the first search of a new area can take a couple of minutes.';
    try {
      const r = await api('/api/import/locate', { method: 'POST', json: { query: area.value, px: shape.px, lengthPx: shape.lengthPx, distance_m: val('f-dist') * 1000 } });
      cands = r.candidates; placeName = r.place.name;
      if (!cands.length) throw new Error('No match found. Try a more specific area.');
      apply(0);
      if (r.coarse) toast('That area is large; a neighborhood or street name gives better results.');
    } catch (e) { status.className = 'meta warn'; status.textContent = e.message; } finally { findBtn.disabled = false; }
  } }, 'Find my route');
  const auto = h('div', { class: 'card stack' }, h('h2', {}, 'Place it automatically'),
    h('p', { class: 'hint' }, 'Tell us roughly where you rode. We match the route’s shape to the roads in that area. The area text is sent to OpenStreetMap’s search to find it; nothing else about you is.'),
    h('div', { class: 'row' }, h('div', { style: 'flex:3 1 260px' }, h('label', { for: 'area' }, 'Where was this ride? Neighborhood, park, street or zip code'), area), h('div', { style: 'flex:0 0 auto;align-self:end' }, findBtn, ' ', nextBtn)), status);
  const dform = detailsForm(details);
  dform.addEventListener('input', redraw);
  view.append(...warnings.map((w) => h('p', { class: 'warn' }, w)),
    h('div', { class: 'note' }, 'Screenshots don’t contain coordinates, so we traced the route shape. Use the automatic placement below, or click the map where the ride started and adjust rotation and scale until it lines up with the roads.'),
    dform, auto, h('div', { class: 'row tight' }, locate, flipBtn), mapEl,
    h('div', { class: 'row' }, h('div', {}, h('label', { for: 'll' }, 'Or type the start coordinates'), latlon), h('div', {}, h('label', { for: 'rot' }, 'Rotate'), rotIn), h('div', {}, h('label', { for: 'sc' }, 'Scale'), scIn)),
    publishForm({ started_at: details.started_at, sport: 'road' }, () => compute(), 'image', feat));
  return view;
}

// ---------- boot ----------
(async () => {
  try { me = (await api('/api/me')).user; } catch { me = null; }
  renderNav(); render(location.pathname);
})();
