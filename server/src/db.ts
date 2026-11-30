import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface Point {
  ts: number; // epoch milliseconds (UTC)
  lat: number;
  lon: number;
  accuracy?: number | null; // metres
  altitude?: number | null; // metres
  speed?: number | null; // m/s
  heading?: number | null; // degrees
  battery?: number | null; // 0..1
  source?: string; // 'phone' | 'google-import' | ...
  device?: string;
}

export function openDb(path: string) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS points (
      id        INTEGER PRIMARY KEY,
      device    TEXT    NOT NULL DEFAULT 'default',
      ts        INTEGER NOT NULL,
      lat       REAL    NOT NULL,
      lon       REAL    NOT NULL,
      accuracy  REAL,
      altitude  REAL,
      speed     REAL,
      heading   REAL,
      battery   REAL,
      source    TEXT    NOT NULL DEFAULT 'phone',
      received  INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
      UNIQUE (device, ts)
    );
    CREATE INDEX IF NOT EXISTS points_ts ON points (ts);
  `);

  const insert = db.prepare(`
    INSERT OR IGNORE INTO points (device, ts, lat, lon, accuracy, altitude, speed, heading, battery, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  /** Insert many points in one transaction. Duplicates (same device+ts) are skipped. Returns rows added. */
  function insertPoints(points: Point[], defaults: { device?: string; source?: string } = {}): number {
    let added = 0;
    db.exec('BEGIN');
    try {
      for (const p of points) {
        const r = insert.run(
          p.device ?? defaults.device ?? 'default',
          Math.round(p.ts),
          p.lat,
          p.lon,
          p.accuracy ?? null,
          p.altitude ?? null,
          p.speed ?? null,
          p.heading ?? null,
          p.battery ?? null,
          p.source ?? defaults.source ?? 'phone',
        );
        added += Number(r.changes);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    return added;
  }

  const range = db.prepare(`
    SELECT ts, lat, lon, accuracy, altitude, speed, heading, battery, source, device
    FROM points WHERE ts >= ? AND ts < ? ORDER BY ts
  `);

  function pointsBetween(from: number, to: number) {
    return range.all(from, to) as unknown as Point[];
  }

  /** Local calendar days (YYYY-MM-DD) that have data, using the given UTC offset in minutes. */
  function daysWithData(tzOffsetMinutes: number) {
    return db
      .prepare(
        `SELECT date((ts / 1000) + ? * 60, 'unixepoch') AS day, count(*) AS n
         FROM points GROUP BY day ORDER BY day`,
      )
      .all(tzOffsetMinutes) as { day: string; n: number }[];
  }

  function stats() {
    return db
      .prepare(`SELECT count(*) AS total, min(ts) AS first, max(ts) AS last FROM points`)
      .get() as { total: number; first: number | null; last: number | null };
  }

  return { db, insertPoints, pointsBetween, daysWithData, stats };
}

export type Db = ReturnType<typeof openDb>;
