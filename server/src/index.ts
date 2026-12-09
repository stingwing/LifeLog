import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DEFAULT_PLACE_RADIUS, type Place } from '../../shared/places.ts';
import { MODES, modeFor, type Activity, type TransportMode } from '../../shared/transport.ts';
import { analyseDay, placeSuggestions, transitLoader, tripsBetween, yieldToOthers, type AnalyseDeps } from './analysis.ts';
import { openDb, type Point } from './db.ts';
import { nominatim } from './geocode.ts';
import { toGpx, toKml } from './gpx.ts';

const PORT = Number(process.env.PORT ?? 8787);
const TOKEN = process.env.API_TOKEN ?? '';
const DB_PATH = process.env.DB_PATH ?? './data/locations.db';
const TRANSIT_PATH = process.env.TRANSIT_PATH ?? join(dirname(DB_PATH), 'transit.json');
const BACKUP_DIRS = [process.env.BACKUP_DIR ?? './backups', process.env.BACKUP_COPY_DIR].filter(Boolean) as string[];
const DAY = 86_400_000;

if (!TOKEN || TOKEN === 'change-me' || TOKEN.length < 16) {
  console.error('Set API_TOKEN in server/.env to a long random secret (see .env.example).');
  process.exit(1);
}

const store = openDb(DB_PATH);
const deps: AnalyseDeps = {
  store,
  transit: transitLoader(TRANSIT_PATH),
  geocoder: process.env.GEOCODE === 'nominatim' ? nominatim(store, 'LifeLog self-hosted location diary') : null,
};
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '10mb' }));

// Timeline web page (it asks for the token itself, so the static files are public).
app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));
app.use('/vendor/leaflet', express.static(fileURLToPath(new URL('../node_modules/leaflet/dist', import.meta.url))));

app.get('/health', (_req, res) => {
  res.json({ ok: true });
});

// Everything under /api needs the bearer token.
app.use('/api', (req, res, next) => {
  const header = req.get('authorization') ?? '';
  const given = Buffer.from(header.replace(/^Bearer\s+/i, ''));
  const expected = Buffer.from(TOKEN);
  if (given.length === expected.length && timingSafeEqual(given, expected)) return next();
  res.status(401).json({ error: 'unauthorized' });
});

function isNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function cleanPoint(raw: any): Point | null {
  if (!raw || !isNum(raw.ts) || !isNum(raw.lat) || !isNum(raw.lon)) return null;
  if (Math.abs(raw.lat) > 90 || Math.abs(raw.lon) > 180) return null;
  const opt = (v: unknown) => (isNum(v) ? v : null);
  return {
    ts: raw.ts,
    lat: raw.lat,
    lon: raw.lon,
    accuracy: opt(raw.accuracy),
    altitude: opt(raw.altitude),
    speed: opt(raw.speed),
    heading: opt(raw.heading),
    battery: opt(raw.battery),
    device: typeof raw.device === 'string' ? raw.device.slice(0, 64) : undefined,
  };
}

/** Phone uploads: { device?: string, points: Point[] } */
app.post('/api/points', (req, res) => {
  const body = req.body ?? {};
  const list = Array.isArray(body.points) ? body.points : [];
  const points = list.map(cleanPoint).filter((p: Point | null): p is Point => p !== null);
  const device = typeof body.device === 'string' ? body.device.slice(0, 64) : 'default';
  const added = store.insertPoints(points, { device, source: 'phone' });
  // Report how many we accepted, so the phone can safely delete its local queue.
  res.json({ received: list.length, valid: points.length, added });
});

function parseRange(q: any): { from: number; to: number } | null {
  const from = Number(q.from);
  const to = Number(q.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return null;
  return { from, to };
}

/** GET /api/points?from=<ms>&to=<ms> */
app.get('/api/points', (req, res) => {
  const r = parseRange(req.query);
  if (!r) return void res.status(400).json({ error: 'from and to (epoch ms) required' });
  res.json(store.pointsBetween(r.from, r.to));
});

/** GET /api/activities?from=<ms>&to=<ms> — trips labelled with how you were moving (walking, driving, train…). */
app.get('/api/activities', (req, res) => {
  const r = parseRange(req.query);
  if (!r) return void res.status(400).json({ error: 'from and to (epoch ms) required' });
  res.json(store.activitiesBetween(r.from, r.to));
});

/** GET /api/days?tz=<minutes east of UTC> — which days have data (for the calendar). */
app.get('/api/days', (req, res) => {
  const tz = Number(req.query.tz ?? 0) || 0;
  res.json(store.daysWithData(tz));
});

/** Newest backup file across the backup folders (epoch ms), or null if none. */
function lastBackup(): number | null {
  let newest: number | null = null;
  for (const dir of BACKUP_DIRS) {
    try {
      for (const f of readdirSync(resolve(dir))) {
        if (!/^locations-.*\.db$/.test(f)) continue;
        const m = statSync(join(resolve(dir), f)).mtimeMs;
        if (newest == null || m > newest) newest = m;
      }
    } catch {}
  }
  return newest;
}

app.get('/api/stats', (_req, res) => {
  res.json({ ...store.stats(), lastBackup: lastBackup() });
});

/** GET /api/export.gpx?from=&to= */
app.get('/api/export.gpx', (req, res) => {
  const r = parseRange(req.query);
  if (!r) return void res.status(400).json({ error: 'from and to (epoch ms) required' });
  res.type('application/gpx+xml');
  res.attachment(`locations-${new Date(r.from).toISOString().slice(0, 10)}.gpx`);
  res.send(toGpx(store.pointsBetween(r.from, r.to)));
});

/** GET /api/export.kml?from=&to= */
app.get('/api/export.kml', (req, res) => {
  const r = parseRange(req.query);
  if (!r) return void res.status(400).json({ error: 'from and to (epoch ms) required' });
  res.type('application/vnd.google-earth.kml+xml');
  res.attachment(`locations-${new Date(r.from).toISOString().slice(0, 10)}.kml`);
  res.send(toKml(store.pointsBetween(r.from, r.to)));
});

/** GET /api/day?from=<local midnight ms>&to=<next midnight ms> — stays, trips with transport modes, and a summary. */
app.get('/api/day', (req, res) => {
  const r = parseRange(req.query);
  if (!r || r.to - r.from > 2 * DAY) return void res.status(400).json({ error: 'from and to (one day, epoch ms) required' });
  res.json(analyseDay(deps, r.from, r.to));
});

/**
 * Splits a range into calendar days starting at `from` (a local midnight). Steps by calendar day in the server's
 * time zone (the same wall-clock time each day), so days stay aligned across daylight-saving changes when the
 * server runs in your time zone. At most ~13 months.
 */
function daysIn(q: any) {
  const r = parseRange(q);
  if (!r || r.to - r.from > 400 * DAY) return null;
  const days = [];
  for (let d = r.from; d < r.to; ) {
    const next = new Date(d);
    next.setDate(next.getDate() + 1);
    days.push({ from: d, to: Math.min(next.getTime(), r.to) });
    d = next.getTime();
  }
  return days;
}

/** GET /api/summary?from=&to= — one summary per day. Yields between days so other requests aren't held up. */
app.get('/api/summary', async (req, res) => {
  const days = daysIn(req.query);
  if (!days) return void res.status(400).json({ error: 'from and to (epoch ms, at most ~13 months) required' });
  const out = [];
  for (const d of days) {
    out.push({ day: d.from, ...analyseDay(deps, d.from, d.to, false).summary });
    await yieldToOthers();
  }
  res.json(out);
});

/** GET /api/trips?from=&to=&mode=cycling — e.g. "all bike rides in March". */
app.get('/api/trips', async (req, res) => {
  const days = daysIn(req.query);
  if (!days) return void res.status(400).json({ error: 'from and to (epoch ms, at most ~13 months) required' });
  const mode = typeof req.query.mode === 'string' && (MODES as string[]).includes(req.query.mode) ? req.query.mode : undefined;
  res.json(await tripsBetween(deps, days, mode));
});

/** GET /api/visits?lat=&lon=&radius=&from=&to= — every visit near a spot ("when was I last here?"). */
app.get('/api/visits', (req, res) => {
  const lat = Number(req.query.lat);
  const lon = Number(req.query.lon);
  const radius = Math.min(2000, Math.max(20, Number(req.query.radius) || DEFAULT_PLACE_RADIUS));
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return void res.status(400).json({ error: 'lat and lon required' });
  const from = Number(req.query.from) || 0;
  const to = Number(req.query.to) || Number.MAX_SAFE_INTEGER;
  res.json(store.visitsNear({ lat, lon }, radius, from, to).reverse());
});

/** GET /api/heatmap?from=&to=&cell=<degrees> — point counts on a grid. */
app.get('/api/heatmap', (req, res) => {
  const r = parseRange(req.query);
  if (!r) return void res.status(400).json({ error: 'from and to (epoch ms) required' });
  const cell = Math.min(0.1, Math.max(0.0005, Number(req.query.cell) || 0.002));
  res.json(store.heatmap(r.from, r.to, cell));
});

function cleanPlace(raw: any): Place | null {
  if (!raw || typeof raw.id !== 'string' || !raw.id || raw.id.length > 64) return null;
  if (!isNum(raw.lat) || !isNum(raw.lon) || !isNum(raw.updated)) return null;
  return {
    id: raw.id,
    name: typeof raw.name === 'string' ? raw.name.trim().slice(0, 100) : '',
    lat: raw.lat,
    lon: raw.lon,
    radius: isNum(raw.radius) ? Math.min(2000, Math.max(20, raw.radius)) : DEFAULT_PLACE_RADIUS,
    updated: raw.updated,
    deleted: !!raw.deleted,
  };
}

/** GET /api/places — named places (deleted ones too, so other devices can remove them). */
app.get('/api/places', (_req, res) => {
  res.json(store.allPlaces(true));
});

/** POST /api/places { places: Place[] } — save new/changed places (newest wins), get the full list back. */
app.post('/api/places', (req, res) => {
  const list = (Array.isArray(req.body?.places) ? req.body.places : []).map(cleanPlace).filter(Boolean) as Place[];
  store.savePlaces(list.filter((p) => p.deleted || p.name));
  res.json(store.allPlaces(true));
});

/** GET /api/places/suggestions?tz=<minutes east of UTC> — spots you keep staying at that don't have a name yet. */
app.get('/api/places/suggestions', async (req, res) => {
  res.json(await placeSuggestions(deps, Number(req.query.tz ?? 0) || 0));
});

/** POST /api/activities { device, activities: Activity[] } — the phone's motion-sensor readings. */
app.post('/api/activities', (req, res) => {
  const device = typeof req.body?.device === 'string' ? req.body.device.slice(0, 64) : 'default';
  const list: Activity[] = [];
  for (const a of Array.isArray(req.body?.activities) ? req.body.activities : []) {
    if (!a || !isNum(a.start) || !isNum(a.end) || a.end < a.start || typeof a.rawType !== 'string') continue;
    list.push({
      start: a.start,
      end: a.end,
      mode: modeFor(typeof a.mode === 'string' ? a.mode : a.rawType),
      rawType: a.rawType.slice(0, 40),
      confidence: isNum(a.confidence) ? a.confidence : null,
      distance: null,
    });
  }
  const added = store.insertActivities(list, { device, source: 'phone-motion' });
  res.json({ received: list.length, added });
});

/** PUT /api/activities/user { start, end, mode } — correct how part of a trip was travelled ('unknown' undoes it). */
app.put('/api/activities/user', (req, res) => {
  const { start, end, mode } = req.body ?? {};
  if (!isNum(start) || !isNum(end) || end < start || !(MODES as string[]).includes(mode)) {
    return void res.status(400).json({ error: 'start, end and a valid mode required' });
  }
  store.setUserMode(start, end, mode as TransportMode);
  res.json({ ok: true });
});

// Anything else under /api: answer in JSON, so the app can tell "this server doesn't have that yet"
// apart from "that isn't the LifeLog server".
app.use('/api', (req, res) => {
  res.status(404).json({ error: `unknown endpoint ${req.method} ${req.path}` });
});

// Default: only this machine can connect; Tailscale Serve provides HTTPS access for your devices.
const HOST = process.env.HOST ?? '127.0.0.1';
app.listen(PORT, HOST, () => {
  console.log(`Location server listening on http://${HOST}:${PORT}  (db: ${DB_PATH})`);
});
