import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb, type Point } from './db.ts';
import { toGpx } from './gpx.ts';

const PORT = Number(process.env.PORT ?? 8787);
const TOKEN = process.env.API_TOKEN ?? '';
const DB_PATH = process.env.DB_PATH ?? './data/locations.db';

if (!TOKEN || TOKEN === 'change-me' || TOKEN.length < 16) {
  console.error('Set API_TOKEN in server/.env to a long random secret (see .env.example).');
  process.exit(1);
}

const store = openDb(DB_PATH);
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

/** GET /api/days?tz=<minutes east of UTC> — which days have data (for the calendar). */
app.get('/api/days', (req, res) => {
  const tz = Number(req.query.tz ?? 0) || 0;
  res.json(store.daysWithData(tz));
});

app.get('/api/stats', (_req, res) => {
  res.json(store.stats());
});

/** GET /api/export.gpx?from=&to= */
app.get('/api/export.gpx', (req, res) => {
  const r = parseRange(req.query);
  if (!r) return void res.status(400).json({ error: 'from and to (epoch ms) required' });
  res.type('application/gpx+xml');
  res.attachment(`locations-${new Date(r.from).toISOString().slice(0, 10)}.gpx`);
  res.send(toGpx(store.pointsBetween(r.from, r.to)));
});

// Default: only this machine can connect; Tailscale Serve provides HTTPS access for your devices.
const HOST = process.env.HOST ?? '127.0.0.1';
app.listen(PORT, HOST, () => {
  console.log(`Location server listening on http://${HOST}:${PORT}  (db: ${DB_PATH})`);
});
