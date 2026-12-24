import { sleepTab } from '/sleep.js';

const DAY = 86400000;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
let token = localStorage.getItem('apiToken');
let daysWithData = [];
let places = [];

const MODES = ['walking', 'running', 'cycling', 'driving', 'motorcycle', 'bus', 'train', 'ferry', 'flight', 'other', 'unknown'];
const MODE_LABEL = { walking: 'Walk', running: 'Run', cycling: 'Bike', driving: 'Drive', motorcycle: 'Motorbike', bus: 'Bus', train: 'Train', ferry: 'Ferry', flight: 'Flight', other: 'Other', unknown: 'Moving' };
const MODE_ICON = { walking: '🚶', running: '🏃', cycling: '🚲', driving: '🚗', motorcycle: '🏍️', bus: '🚌', train: '🚆', ferry: '⛴️', flight: '✈️', other: '•', unknown: '➜' };
const MODE_COLOUR = { walking: '#30b158', running: '#c2410c', cycling: '#0d9488', driving: '#0a84ff', motorcycle: '#4f46e5', bus: '#d97706', train: '#9333ea', ferry: '#0891b2', flight: '#e11d48', other: '#6b7280', unknown: '#6b7280' };
const SOURCE = { user: 'you set this', google: 'from Google', map: 'from the railway/airport map', motion: "from the phone's motion sensors", speed: 'guessed from speed' };

// Over plain HTTP (the home-network address), anyone on the Wi-Fi who can change traffic could swap this page's
// code for their own and read the token as you type it. So the page only asks for the token over HTTPS
// (Tailscale) or on this machine, and refuses to work anywhere else. The phone app can still use the home address.
const plainHttp = location.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);

function askToken() {
  if (plainHttp) return;
  const t = prompt('API token (API_TOKEN from the server .env):');
  if (t) { token = t.trim(); localStorage.setItem('apiToken', token); }
}
if (plainHttp) {
  // A token saved here by an older version of this page: don't leave it where swapped-in code could read it.
  localStorage.removeItem('apiToken');
  token = null;
} else if (!token) askToken();

async function api(path, init = {}) {
  if (plainHttp) throw new Error('open the timeline at its Tailscale (https://) address, or on the server itself. ' +
    "It doesn't ask for the token over the home network, where it could be read.");
  const r = await fetch(path, { ...init, headers: { Authorization: 'Bearer ' + token, ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers } });
  if (r.status === 401) { askToken(); throw new Error('unauthorized'); }
  if (r.status === 429) throw new Error('too many wrong tokens recently; try again in 10 minutes');
  if (!r.ok) throw new Error(r.status + ' ' + r.statusText);
  return r;
}
const getJson = async (path) => (await api(path)).json();
const send = async (path, method, body) => (await api(path, { method, body: JSON.stringify(body) })).json();

const map = L.map('map', { preferCanvas: true }).setView([-27.47, 153.03], 11);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(map);
const layer = L.layerGroup().addTo(map);

let bounds = null;
function fit() {
  map.invalidateSize();
  if (bounds && map.getSize().x > 0) map.fitBounds(bounds, { padding: [30, 30], maxZoom: 17 });
}
new ResizeObserver(fit).observe($('map'));

const pad = (n) => String(n).padStart(2, '0');
const isoDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const fmtDate = (ts) => new Date(ts).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const fmtDur = (ms) => { const m = Math.round(ms / 60000); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`; };
const fmtDist = (m) => m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 1 : 0)} km`;
function dayRange(iso) { const [y, m, d] = iso.split('-').map(Number); return { from: new Date(y, m - 1, d).getTime(), to: new Date(y, m - 1, d + 1).getTime() }; }
const newId = () => crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(16).slice(2) + Date.now().toString(16);
const stayName = (s) => s.placeName || s.address || `${s.lat.toFixed(4)}, ${s.lon.toFixed(4)}`;

const sleep = sleepTab({ api, getJson, fmtTime, fmtDate, fmtDur });

// ---- tabs ----
let tab = 'day';
function showTab(name) {
  tab = name;
  for (const b of document.querySelectorAll('.tabs button')) b.classList.toggle('on', b.dataset.tab === name);
  for (const p of document.querySelectorAll('[data-panel]')) p.hidden = p.dataset.panel !== name;
  $('dayHead').hidden = name !== 'day';
  $('map').hidden = name === 'sleep';
  $('sleep').hidden = name !== 'sleep';
  if (name !== 'sleep') sleep.hide();
  setPicking(false);
  if (name === 'day') load($('day').value);
  if (name === 'places') loadPlaces();
  if (name === 'search') { layer.clearLayers(); fillPlaceSelect(); }
  if (name === 'heat') loadHeat();
  if (name === 'sleep') sleep.show();
}
for (const b of document.querySelectorAll('.tabs button')) b.onclick = () => showTab(b.dataset.tab);

// ---- places ----
async function refreshPlaces() { places = (await getJson('/api/places')).filter((p) => !p.deleted); }
async function savePlace(p) { places = (await send('/api/places', 'POST', { places: [{ ...p, updated: Date.now() }] })).filter((x) => !x.deleted); }
async function nameSpot(lat, lon, suggested) {
  const name = prompt('Name this place (e.g. Home, Work, Gym):', suggested || '');
  if (!name || !name.trim()) return false;
  await savePlace({ id: newId(), name: name.trim(), lat, lon, radius: 120 });
  return true;
}

async function loadPlaces() {
  layer.clearLayers();
  await refreshPlaces();
  const list = $('placeList');
  list.innerHTML = places.length ? '' : '<div class="empty">No named places yet. Name a stay from the Day tab, or one of the suggestions below.</div>';
  const pts = [];
  for (const p of places) {
    pts.push([p.lat, p.lon]);
    L.circle([p.lat, p.lon], { radius: p.radius, color: '#ff9f0a' }).addTo(layer).bindTooltip(esc(p.name));
    const li = document.createElement('li');
    li.innerHTML = `<span class="t">📍</span><span><span class="k">${esc(p.name)}</span><br>
      <button class="link" data-a="rename">Rename</button> · <button class="link" data-a="visits">Visits</button> · <button class="link" data-a="delete">Delete</button></span>`;
    li.onclick = async (e) => {
      const a = e.target.dataset?.a;
      if (a === 'rename') { const n = prompt('New name:', p.name); if (n && n.trim()) { await savePlace({ ...p, name: n.trim() }); loadPlaces(); } return; }
      if (a === 'delete') { if (confirm(`Delete "${p.name}"? Your history is kept; only the name goes.`)) { await savePlace({ ...p, deleted: true }); loadPlaces(); } return; }
      if (a === 'visits') { showTab('search'); $('visitPlace').value = p.id; showVisits(p.lat, p.lon, p.radius, p.name); return; }
      map.setView([p.lat, p.lon], 16);
    };
    list.appendChild(li);
  }
  const sug = $('suggestList');
  sug.innerHTML = '<div class="empty">Looking…</div>';
  const suggestions = await getJson(`/api/places/suggestions?tz=${-new Date().getTimezoneOffset()}`);
  sug.innerHTML = suggestions.length ? '' : '<div class="empty">Nothing new: everywhere you go often has a name.</div>';
  for (const s of suggestions) {
    pts.push([s.lat, s.lon]);
    L.circleMarker([s.lat, s.lon], { radius: 8, color: '#8e8e93', fillOpacity: 0.5 }).addTo(layer);
    const li = document.createElement('li');
    li.innerHTML = `<span class="t">${s.days} days</span><span><span class="k">${esc(s.address || `${s.lat.toFixed(4)}, ${s.lon.toFixed(4)}`)}</span><br>
      <span class="d">${fmtDur(s.totalMs)} in total · last ${fmtDate(s.last)}</span><br><button class="link" data-a="name">Name it</button></span>`;
    li.onclick = async (e) => {
      if (e.target.dataset?.a === 'name') { if (await nameSpot(s.lat, s.lon)) loadPlaces(); return; }
      map.setView([s.lat, s.lon], 17);
    };
    sug.appendChild(li);
  }
  if (pts.length) { bounds = L.latLngBounds(pts); fit(); }
}

// ---- day ----
let loadSeq = 0;
async function load(iso) {
  const seq = ++loadSeq;
  $('day').value = iso;
  history.replaceState(null, '', '#' + iso);
  const { from, to } = dayRange(iso);
  const { segments, summary } = await getJson(`/api/day?from=${from}&to=${to}`);
  if (seq !== loadSeq || tab !== 'day') return;
  layer.clearLayers();
  bounds = null;
  $('stops').innerHTML = '';
  $('modeChips').innerHTML = '';
  if (!segments.length) {
    $('summary').textContent = 'Nothing recorded on this day.';
    $('stops').innerHTML = '<div class="empty">Use ‹ › to jump to days with data.</div>';
    return;
  }
  $('summary').textContent = `${fmtDist(summary.distance)} travelled · ${fmtDur(summary.movingMs)} moving` +
    (summary.places.length ? ` · ${summary.places.length} place${summary.places.length > 1 ? 's' : ''}` : '');
  for (const m of summary.byMode) {
    const c = document.createElement('span');
    c.className = 'chip';
    c.style.background = MODE_COLOUR[m.mode];
    c.textContent = `${MODE_ICON[m.mode]} ${fmtDist(m.distance)} · ${fmtDur(m.ms)}`;
    $('modeChips').appendChild(c);
  }

  const all = [];
  for (const s of segments) {
    const li = document.createElement('li');
    if (s.kind === 'stay') {
      all.push([s.lat, s.lon]);
      const m = L.circleMarker([s.lat, s.lon], { radius: 9, color: s.placeId ? '#ff9f0a' : '#8e8e93', fillOpacity: 0.6 }).addTo(layer)
        .bindTooltip(`${esc(stayName(s))}<br>${fmtTime(s.start)}–${fmtTime(s.end)} (${fmtDur(s.end - s.start)})`);
      const hint = !s.placeId && s.visits >= 3 ? `You've been here ${s.visits} times · ` : '';
      li.innerHTML = `<span class="t">${fmtTime(s.start)}</span><span><span class="k">${esc(stayName(s))}</span><br>
        <span class="d">${fmtDur(s.end - s.start)}, until ${fmtTime(s.end)}</span><br>
        <span class="d">${hint}</span>${s.placeId ? '' : '<button class="link" data-a="name">Name this place</button> · '}<button class="link" data-a="visits">Other visits</button></span>`;
      li.onclick = async (e) => {
        const a = e.target.dataset?.a;
        if (a === 'name') { if (await nameSpot(s.lat, s.lon)) load(iso); return; }
        if (a === 'visits') { showTab('search'); showVisits(s.lat, s.lon, 120, stayName(s)); return; }
        map.setView([s.lat, s.lon], 16); m.openTooltip();
      };
    } else {
      const lines = [];
      for (const l of s.legs) {
        const pts = s.path.filter((p) => p.ts >= l.start && p.ts <= l.end).map((p) => [p.lat, p.lon]);
        if (pts.length > 1) L.polyline(pts, { color: MODE_COLOUR[l.mode], weight: 5, opacity: 0.85 }).addTo(layer)
          .bindTooltip(`${MODE_ICON[l.mode]} ${MODE_LABEL[l.mode]} · ${fmtDist(l.distance)} · ${fmtDur(l.end - l.start)}`);
        lines.push(l);
      }
      for (const p of s.path) all.push([p.lat, p.lon]);
      const legHtml = lines.map((l, i) => `<div class="leg"><span class="dot" style="background:${MODE_COLOUR[l.mode]}"></span>
        <select data-leg="${i}" title="${esc(SOURCE[l.source] || '')}">${MODES.map((m) => `<option value="${m}" ${m === l.mode ? 'selected' : ''}>${MODE_ICON[m]} ${MODE_LABEL[m]}</option>`).join('')}</select>
        <span class="d">${fmtDist(l.distance)} · ${fmtDur(l.end - l.start)}${l.source === 'user' ? ' · set by you' : ''}</span></div>`).join('');
      li.innerHTML = `<span class="t">${fmtTime(s.start)}</span><span><span class="k">${lines.map((l) => MODE_ICON[l.mode]).join(' → ') || 'Moving'} ${fmtDist(s.distance)}</span>
        <span class="d"> · ${fmtDur(s.end - s.start)}</span>${legHtml}</span>`;
      for (const sel of li.querySelectorAll('select')) {
        sel.onclick = (e) => e.stopPropagation();
        sel.onchange = async () => {
          const l = lines[Number(sel.dataset.leg)];
          await send('/api/activities/user', 'PUT', { start: l.start, end: l.end, mode: sel.value });
          load(iso);
        };
      }
      li.onclick = () => { const pts = s.path.map((p) => [p.lat, p.lon]); if (pts.length > 1) map.fitBounds(L.latLngBounds(pts), { padding: [30, 30] }); };
    }
    $('stops').appendChild(li);
  }
  if (all.length) { bounds = L.latLngBounds(all); fit(); }
}

function jump(dir) {
  const cur = $('day').value;
  const list = daysWithData.map((d) => d.day);
  const target = dir < 0 ? list.filter((d) => d < cur).pop() : list.find((d) => d > cur);
  if (target) load(target);
}

// ---- search ----
function fillPlaceSelect() {
  const sel = $('visitPlace');
  const cur = sel.value;
  sel.innerHTML = '<option value="">Pick a named place…</option>' + places.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  sel.value = cur;
  $('tripMode').innerHTML = '<option value="">Any way</option>' + MODES.filter((m) => m !== 'unknown' && m !== 'other').map((m) => `<option value="${m}">${MODE_ICON[m]} ${MODE_LABEL[m]}</option>`).join('');
}
$('visitPlace').onchange = () => {
  const p = places.find((x) => x.id === $('visitPlace').value);
  if (p) showVisits(p.lat, p.lon, p.radius, p.name);
};
let picking = false;
function setPicking(on) { picking = on; $('map').classList.toggle('picking', on); $('pickOnMap').textContent = on ? 'click a spot on the map…' : 'or click the map'; }
$('pickOnMap').onclick = () => setPicking(!picking);
map.on('click', (e) => { if (picking) { setPicking(false); showVisits(e.latlng.lat, e.latlng.lng, 150, 'this spot'); } });

async function showVisits(lat, lon, radius, label) {
  layer.clearLayers();
  L.circle([lat, lon], { radius, color: '#ff9f0a' }).addTo(layer);
  map.setView([lat, lon], 16);
  $('visitNote').textContent = 'Searching…';
  const visits = await getJson(`/api/visits?lat=${lat}&lon=${lon}&radius=${radius}`);
  $('visitNote').textContent = visits.length
    ? `${visits.length} visit${visits.length > 1 ? 's' : ''} to ${label}. Last: ${fmtDate(visits[0].start)}.`
    : `No visits to ${label} found (visits under 3 minutes don't count).`;
  const list = $('visitList');
  list.innerHTML = '';
  for (const v of visits.slice(0, 200)) {
    const li = document.createElement('li');
    li.innerHTML = `<span class="t">${fmtTime(v.start)}</span><span><span class="k">${fmtDate(v.start)}</span><br><span class="d">${fmtDur(v.end - v.start)}</span></span>`;
    li.onclick = () => { showTab('day'); load(isoDay(new Date(v.start))); };
    list.appendChild(li);
  }
}

$('tripMonth').value = isoDay(new Date()).slice(0, 7);
$('tripGo').onclick = async () => {
  const [y, m] = $('tripMonth').value.split('-').map(Number);
  if (!y) return;
  const from = new Date(y, m - 1, 1).getTime();
  const to = new Date(y, m, 1).getTime();
  const mode = $('tripMode').value;
  $('tripNote').textContent = 'Searching…';
  const trips = await getJson(`/api/trips?from=${from}&to=${to}${mode ? `&mode=${mode}` : ''}`);
  const total = trips.reduce((s, t) => s + t.legs.reduce((a, l) => a + l.distance, 0), 0);
  $('tripNote').textContent = trips.length ? `${trips.length} trip${trips.length > 1 ? 's' : ''}, ${fmtDist(total)}${mode ? ` (${MODE_ICON[mode]} ${MODE_LABEL[mode]})` : ''}.` : 'No trips found.';
  const list = $('tripList');
  list.innerHTML = '';
  for (const t of trips) {
    const li = document.createElement('li');
    li.innerHTML = `<span class="t">${fmtTime(t.start)}</span><span><span class="k">${fmtDate(t.start)}</span><br>
      <span class="d">${t.modes.map((x) => MODE_ICON[x]).join(' ')} ${fmtDist(t.distance)} · ${fmtDur(t.end - t.start)}</span></span>`;
    li.onclick = () => { showTab('day'); load(isoDay(new Date(t.start))); };
    list.appendChild(li);
  }
};

// ---- heatmap ----
async function loadHeat() {
  layer.clearLayers();
  const now = Date.now();
  const range = $('heatRange').value;
  const from = range === 'month' ? now - 31 * DAY : range === 'year' ? now - 366 * DAY : 0;
  const zoom = map.getZoom();
  const cell = zoom >= 14 ? 0.0005 : zoom >= 12 ? 0.002 : zoom >= 9 ? 0.01 : 0.05;
  $('heatNote').textContent = 'Loading…';
  const cells = await getJson(`/api/heatmap?from=${from}&to=${now + DAY}&cell=${cell}`);
  if (tab !== 'heat') return;
  const max = Math.log(1 + Math.max(1, ...cells.map((c) => c.n)));
  for (const c of cells) {
    const a = 0.15 + 0.75 * (Math.log(1 + c.n) / max);
    L.rectangle([[c.lat - cell / 2, c.lon - cell / 2], [c.lat + cell / 2, c.lon + cell / 2]], { stroke: false, fillColor: '#e11d48', fillOpacity: a }).addTo(layer);
  }
  $('heatNote').textContent = `${cells.length.toLocaleString()} squares of about ${Math.round(cell * 111000).toLocaleString()} m. Zoom in or out and press Show for finer or coarser squares.`;
}
$('heatGo').onclick = loadHeat;

// ---- footer ----
$('day').onchange = () => load($('day').value);
$('prev').onclick = () => jump(-1);
$('next').onclick = () => jump(1);
$('latest').onclick = () => { showTab('day'); daysWithData.length && load(daysWithData[daysWithData.length - 1].day); };
$('logout').onclick = () => { askToken(); init(); };
async function download(kind) {
  const { from, to } = dayRange($('day').value);
  const blob = await (await api(`/api/export.${kind}?from=${from}&to=${to}`)).blob();
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `timeline-${$('day').value}.${kind}` });
  a.click(); URL.revokeObjectURL(a.href);
}
$('gpx').onclick = () => download('gpx');
$('kml').onclick = () => download('kml');

async function init() {
  try {
    const tz = -new Date().getTimezoneOffset();
    const [days, stats] = await Promise.all([getJson(`/api/days?tz=${tz}`), getJson('/api/stats'), refreshPlaces()]);
    daysWithData = days;
    const warn = $('backupWarn');
    const age = stats.lastBackup ? Date.now() - stats.lastBackup : null;
    warn.hidden = age != null && age < 3 * DAY;
    warn.textContent = age == null ? 'No backups found on the server. Run npm run backup (see the README).'
      : `The newest backup is ${Math.floor(age / DAY)} days old. Check the scheduled backup task.`;
    const hash = location.hash.slice(1);
    const start = /^\d{4}-\d{2}-\d{2}$/.test(hash) ? hash : (daysWithData.at(-1)?.day ?? isoDay(new Date()));
    await load(start);
  } catch (e) {
    $('summary').textContent = 'Could not load: ' + e.message;
  }
}
init();
