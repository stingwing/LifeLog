import * as SQLite from 'expo-sqlite';

/**
 * Every point is kept on the phone for good (it's tiny: ~170 bytes each, ~20 MB a year).
 * `uploaded` = 0 means it's still waiting for the server; it's set to 1 once the server confirms it,
 * so nothing is lost while offline or if the server is down.
 * (The table keeps its old name, location_queue, so existing installs carry on with the same data.)
 */
export interface QueuedPoint {
  id: number;
  ts: number;
  lat: number;
  lon: number;
  accuracy: number | null;
  altitude: number | null;
  speed: number | null;
  heading: number | null;
  battery: number | null;
}

export type HistoryPoint = Omit<QueuedPoint, 'id'>;

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

function db() {
  dbPromise ??= (async () => {
    const d = await SQLite.openDatabaseAsync('lifelog.db');
    await d.execAsync(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS location_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL,
        accuracy REAL, altitude REAL, speed REAL, heading REAL, battery REAL
      );
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
    `);
    // Older versions deleted points after upload and had no `uploaded` column.
    const cols = await d.getAllAsync<{ name: string }>('PRAGMA table_info(location_queue)', []);
    if (!cols.some((c) => c.name === 'uploaded')) {
      await d.execAsync('ALTER TABLE location_queue ADD COLUMN uploaded INTEGER NOT NULL DEFAULT 0');
    }
    await d.execAsync(`
      CREATE INDEX IF NOT EXISTS location_queue_ts ON location_queue (ts);
      CREATE INDEX IF NOT EXISTS location_queue_pending ON location_queue (uploaded, id);
      CREATE INDEX IF NOT EXISTS location_queue_lat ON location_queue (lat);

      -- Named places, shared with the server. dirty = changed here and not yet sent.
      CREATE TABLE IF NOT EXISTS places (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, radius REAL NOT NULL,
        updated INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0
      );
      -- Transport-mode labels: user (your corrections), google-import, phone-motion. dirty as above.
      CREATE TABLE IF NOT EXISTS activities (
        id INTEGER PRIMARY KEY, start_ts INTEGER NOT NULL, end_ts INTEGER NOT NULL, mode TEXT NOT NULL,
        raw_type TEXT NOT NULL, confidence REAL, source TEXT NOT NULL, dirty INTEGER NOT NULL DEFAULT 0,
        UNIQUE (source, start_ts, end_ts)
      );
      CREATE INDEX IF NOT EXISTS activities_start ON activities (start_ts);
      -- Private zones: only ever on this phone.
      CREATE TABLE IF NOT EXISTS zones (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, radius REAL NOT NULL,
        action TEXT NOT NULL
      );
      -- What the background side did and when (launches, batches, mode switches), to explain gaps in recording.
      CREATE TABLE IF NOT EXISTS diag (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, event TEXT NOT NULL, detail TEXT);
    `);
    return d;
  })();
  return dbPromise;
}

/** The phone's database, for the other features that keep data here. */
export const database = db;

/**
 * Stores new points. A fix already stored is skipped: iOS sometimes hands the same one over more than once, with
 * a timestamp a moment apart (same place to within a metre, within 2 s). Returns how many were new.
 */
export async function enqueue(points: HistoryPoint[]): Promise<number> {
  if (!points.length) return 0;
  const d = await db();
  let added = 0;
  await d.withTransactionAsync(async () => {
    for (const p of points) {
      const r = await d.runAsync(
        `INSERT INTO location_queue (ts, lat, lon, accuracy, altitude, speed, heading, battery)
         SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (
           SELECT 1 FROM location_queue WHERE ts BETWEEN ? - 2000 AND ? + 2000 AND ABS(lat - ?) < 0.00001 AND ABS(lon - ?) < 0.00001
         )`,
        [p.ts, p.lat, p.lon, p.accuracy, p.altitude, p.speed, p.heading, p.battery, p.ts, p.ts, p.lat, p.lon],
      );
      added += r.changes;
    }
  });
  return added;
}

const DIAG_KEEP = 3000;

/** Adds a line to the background log (kept to the newest few thousand; it goes out with the phone's backup). */
export async function logDiag(event: string, detail?: unknown) {
  try {
    const d = await db();
    await d.runAsync('INSERT INTO diag (ts, event, detail) VALUES (?, ?, ?)', [
      Date.now(),
      event,
      detail === undefined ? null : typeof detail === 'string' ? detail : JSON.stringify(detail),
    ]);
    await d.runAsync('DELETE FROM diag WHERE id <= (SELECT MAX(id) FROM diag) - ?', [DIAG_KEEP]);
  } catch {}
}

/** The oldest points still waiting for the server. */
export async function peek(limit: number): Promise<QueuedPoint[]> {
  const d = await db();
  return d.getAllAsync<QueuedPoint>(
    `SELECT id, ts, lat, lon, accuracy, altitude, speed, heading, battery
     FROM location_queue WHERE uploaded = 0 ORDER BY id LIMIT ?`,
    [limit],
  );
}

/** The server has confirmed everything up to this id: keep the points, just stop sending them. */
export async function markUploadedUpTo(id: number) {
  const d = await db();
  await d.runAsync('UPDATE location_queue SET uploaded = 1 WHERE id <= ? AND uploaded = 0', [id]);
}

/** How many points are still waiting for the server. */
export async function queueSize(): Promise<number> {
  const d = await db();
  const row = await d.getFirstAsync<{ n: number }>('SELECT count(*) AS n FROM location_queue WHERE uploaded = 0', []);
  return row?.n ?? 0;
}

/** Points recorded between two times (epoch ms, `to` exclusive), oldest first. */
export async function pointsBetween(from: number, to: number): Promise<HistoryPoint[]> {
  const d = await db();
  return d.getAllAsync<HistoryPoint>(
    `SELECT ts, lat, lon, accuracy, altitude, speed, heading, battery
     FROM location_queue WHERE ts >= ? AND ts < ? GROUP BY ts ORDER BY ts`,
    [from, to],
  );
}

export async function historyStats(): Promise<{ total: number; first: number | null }> {
  const d = await db();
  const row = await d.getFirstAsync<{ total: number; first: number | null }>(
    'SELECT count(DISTINCT ts) AS total, min(ts) AS first FROM location_queue',
    [],
  );
  return row ?? { total: 0, first: null };
}

/**
 * Adds points that came from the server (history from before this phone kept everything, or
 * imported Google history). Points the phone already has (same time) are skipped. Returns how many were added.
 */
export async function mergeFromServer(points: HistoryPoint[]): Promise<number> {
  if (!points.length) return 0;
  const d = await db();
  let added = 0;
  // One statement per chunk, no long-running transaction: each statement is atomic on its own, and the background
  // location task can still save new points in between (a long open transaction would make its BEGIN fail).
  const CHUNK = 200;
  for (let i = 0; i < points.length; i += CHUNK) {
    const chunk = points.slice(i, i + CHUNK);
    const r = await d.runAsync(
      `INSERT INTO location_queue (ts, lat, lon, accuracy, altitude, speed, heading, battery, uploaded)
       SELECT column1, column2, column3, column4, column5, column6, column7, column8, 1
       FROM (VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ')})
       WHERE NOT EXISTS (SELECT 1 FROM location_queue q WHERE q.ts = column1)
       GROUP BY column1`,
      chunk.flatMap((p) => [
        p.ts, p.lat, p.lon, p.accuracy ?? null, p.altitude ?? null, p.speed ?? null, p.heading ?? null, p.battery ?? null,
      ]),
    );
    added += r.changes;
  }
  return added;
}

export async function getKv(key: string): Promise<string | null> {
  const d = await db();
  const row = await d.getFirstAsync<{ value: string }>('SELECT value FROM kv WHERE key = ?', [key]);
  return row?.value ?? null;
}

export async function setKv(key: string, value: string) {
  const d = await db();
  await d.runAsync('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [
    key,
    value,
  ]);
}
