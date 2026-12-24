import express, { type Request } from 'express';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_PLACE_RADIUS, type Place } from '../../shared/places.ts';
import { MODES, modeFor, type Activity, type TransportMode } from '../../shared/transport.ts';
import { HEADER_NONCE, HEADER_SIGNATURE, HEADER_TIME, SIGNATURE_MAX_AGE_MS, healthProof, isNonce, requestBase } from '../../shared/sign.js';
import { analyseDay, placeSuggestions, tripsBetween, yieldToOthers, type AnalyseDeps } from './analysis.ts';
import type { Point } from './db.ts';
import { toGpx, toKml } from './gpx.ts';
import { openSleep, sleepRoutes } from './sleep.ts';

const DAY = 86_400_000;

const isLoopback = (ip: string) => ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';

export interface AppOptions {
  /** The API token (API_TOKEN). */
  token: string;
  /** The database and the analysis's other inputs. */
  deps: AnalyseDeps;
  /** Folders searched for the newest backup (BACKUP_DIR, BACKUP_COPY_DIR). */
  backupDirs: string[];
  /** Where sleep recordings' audio is kept (SLEEP_DIR). */
  sleepDir: string;
  /**
   * Which client addresses count as this machine: they may send the plain token, and aren't locked out after
   * wrong ones. Normally the loopback addresses (Tailscale Serve, a browser on this PC); the tests pass
   * () => false to act like a device on the home network.
   */
  isLocalAddress?: (ip: string) => boolean;
}

/**
 * What's wrong with an API_TOKEN, or null if it's strong enough. Anyone who can reach /health can test guesses
 * at the token offline, so it has to be long and random, like the one .env.example's command makes.
 */
export function tokenProblem(token: string): string | null {
  if (!token || token === 'change-me') return 'API_TOKEN is not set.';
  if (token.length < 32) return `API_TOKEN is ${token.length} characters; it needs at least 32.`;
  if (new Set(token).size < 10) return 'API_TOKEN repeats too few characters to be random.';
  return null;
}

/** The web server: the timeline page and the API. index.ts starts it; the tests start their own. */
export function createApp({ token: TOKEN, deps, backupDirs: BACKUP_DIRS, sleepDir, isLocalAddress = isLoopback }: AppOptions) {
  const store = deps.store;
  const app = express();
  app.disable('x-powered-by');

  // Browser hardening for the timeline page: scripts only from this server, no framing (clickjacking),
  // no MIME sniffing. Map tiles come from OpenStreetMap.
  app.use((_req, res, next) => {
    res.set({
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://tile.openstreetmap.org; " +
        "connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    });
    next();
  });

  // Timeline web page (it asks for the token itself, so the static files are public).
  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));
  app.use('/vendor/leaflet', express.static(fileURLToPath(new URL('../node_modules/leaflet/dist', import.meta.url))));
  /**
   * GET /health — "is a LifeLog server here?". With ?nonce=<random hex>, it also answers with proof that it knows
   * the token, so the phone can check a home-network address really is your server before sending it anything.
   */
  app.get('/health', (req, res) => {
    const nonce = req.query.nonce;
    res.json(isNonce(nonce) ? { ok: true, proof: healthProof(TOKEN, nonce) } : { ok: true });
  });

  const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest();
  const sameSecret = (a: string, b: string) => timingSafeEqual(sha256(a), sha256(b)); // hashing hides the length too

  /** Nonces of signed requests seen in the last few minutes, so a captured request can't be sent again. */
  const seenNonces = new Map<string, number>();
  function nonceIsFresh(nonce: string, now: number): boolean {
    if (seenNonces.size > 5_000) for (const [n, until] of seenNonces) if (until < now) seenNonces.delete(n);
    if (seenNonces.has(nonce) || seenNonces.size > 50_000) return false;
    seenNonces.set(nonce, now + 2 * SIGNATURE_MAX_AGE_MS);
    return true;
  }

  /** Whether a request comes from this machine. Tailscale Serve's requests all do; the home network's don't. */
  const isLocal = (req: Request) => isLocalAddress(req.ip ?? req.socket.remoteAddress ?? '');

  /**
   * Two ways in: "Authorization: Bearer <token>", accepted only from this machine (Tailscale Serve's HTTPS, or a
   * browser on this PC), or a signed request (plain HTTP on the home network: the token itself never crosses the
   * network). See shared/sign.js. The plain token is refused from anywhere else, so a client that sends it over
   * the home network by mistake learns at once that it shouldn't.
   */
  function authorised(req: Request, raw: Buffer): boolean {
    const signature = req.get(HEADER_SIGNATURE);
    if (signature) {
      const time = req.get(HEADER_TIME) ?? '';
      const nonce = req.get(HEADER_NONCE);
      const now = Date.now();
      if (!signatureHeadersOk(time, nonce, now)) return false;
      const base = requestBase(req.method, req.originalUrl, time, nonce, sha256(raw).toString('hex'));
      const expected = createHmac('sha256', TOKEN).update(base).digest('hex');
      return sameSecret(signature.toLowerCase(), expected) && nonceIsFresh(nonce, now);
    }
    const header = req.get('authorization') ?? '';
    return isLocal(req) && /^Bearer\s+/i.test(header) && sameSecret(header.replace(/^Bearer\s+/i, ''), TOKEN);
  }

  /** A signed request's timestamp is recent and its nonce well-formed: checked before its body is read. */
  function signatureHeadersOk(time: string, nonce: string | undefined, now: number): nonce is string {
    return /^\d{1,16}$/.test(time) && Math.abs(now - Number(time)) <= SIGNATURE_MAX_AGE_MS && isNonce(nonce);
  }

  /**
   * Wrong tokens per address: after too many, that address is refused for a while (slows down guessing on the
   * home network). Not applied to this machine: Tailscale Serve's requests all arrive from 127.0.0.1, so one of
   * your own devices with an old token would otherwise lock out the rest (and only your tailnet can reach it).
   */
  const FAIL_LIMIT = 30;
  const FAIL_WINDOW_MS = 10 * 60_000;
  const failures = new Map<string, { count: number; until: number }>();
  const readBody = express.raw({ type: () => true, limit: '10mb' });

  // Everything under /api needs the token (or a signature made with it). The body is read only once the
  // headers look right, and parsed as JSON only once the request is known to be yours.
  app.use('/api', (req, res, next) => {
    const ip = req.ip ?? req.socket.remoteAddress ?? '?';
    const now = Date.now();
    let f = failures.get(ip);
    if (f && f.until < now) {
      failures.delete(ip);
      f = undefined;
    }
    if (f && f.count >= FAIL_LIMIT) {
      res.set('Retry-After', String(Math.ceil((f.until - now) / 1000)));
      return void res.status(429).json({ error: 'too many wrong tokens; try again later' });
    }
    const refuse = () => {
      if (!isLocal(req)) {
        if (failures.size > 10_000) failures.clear();
        failures.set(ip, { count: (f?.count ?? 0) + 1, until: f?.until ?? now + FAIL_WINDOW_MS });
      }
      res.set('Connection', 'close'); // don't keep reading an unwanted body on this connection
      res.status(401).json({ error: 'unauthorized' });
    };
    const signed = !!req.get(HEADER_SIGNATURE);
    // Bearer requests are decided by their headers alone; signed ones need sane headers before the body is read.
    if (signed ? !signatureHeadersOk(req.get(HEADER_TIME) ?? '', req.get(HEADER_NONCE), now) : !authorised(req, Buffer.alloc(0))) {
      return refuse();
    }
    readBody(req, res, (err?: unknown) => {
      if (err) return next(err);
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (signed && !authorised(req, raw)) return refuse();
      req.body = undefined;
      res.locals.raw = raw; // for uploads that aren't JSON (sleep recordings)
      if (raw.length && req.is('application/json')) {
        try {
          req.body = JSON.parse(raw.toString('utf8'));
        } catch {
          return void res.status(400).json({ error: 'body is not valid JSON' });
        }
      }
      next();
    });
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

  sleepRoutes(app, openSleep(store.db, sleepDir), isLocal);

  // Errors (such as a body over the size limit) answer in JSON too, without details.
  app.use('/api', (err: { status?: number }, _req: Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 500 ? err.status : 500;
    res.status(status).json({ error: status === 413 ? 'request too large' : status < 500 ? 'bad request' : 'server error' });
  });

  // Anything else under /api: answer in JSON, so the app can tell "this server doesn't have that yet"
  // apart from "that isn't the LifeLog server".
  app.use('/api', (req, res) => {
    res.status(404).json({ error: `unknown endpoint ${req.method} ${req.path}` });
  });

  return app;
}
