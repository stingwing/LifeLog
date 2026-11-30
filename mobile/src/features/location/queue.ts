import * as SQLite from 'expo-sqlite';

/**
 * Points are written here first and only deleted after the server confirms it has them,
 * so nothing is lost while offline or if the server is down.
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
    return d;
  })();
  return dbPromise;
}

export async function enqueue(points: Omit<QueuedPoint, 'id'>[]) {
  if (!points.length) return;
  const d = await db();
  await d.withTransactionAsync(async () => {
    for (const p of points) {
      await d.runAsync(
        'INSERT INTO location_queue (ts, lat, lon, accuracy, altitude, speed, heading, battery) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [p.ts, p.lat, p.lon, p.accuracy, p.altitude, p.speed, p.heading, p.battery],
      );
    }
  });
}

export async function peek(limit: number): Promise<QueuedPoint[]> {
  const d = await db();
  return d.getAllAsync<QueuedPoint>('SELECT * FROM location_queue ORDER BY id LIMIT ?', [limit]);
}

export async function removeUpTo(id: number) {
  const d = await db();
  await d.runAsync('DELETE FROM location_queue WHERE id <= ?', [id]);
}

export async function queueSize(): Promise<number> {
  const d = await db();
  const row = await d.getFirstAsync<{ n: number }>('SELECT count(*) AS n FROM location_queue', []);
  return row?.n ?? 0;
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
