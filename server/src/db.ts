import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { boxAround, metres, type LatLon } from '../../shared/geo.ts';
import type { Place } from '../../shared/places.ts';
import type { Activity, TransportMode } from '../../shared/transport.ts';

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
    -- For "everything near here" searches.
    CREATE INDEX IF NOT EXISTS points_lat ON points (lat);

    -- Trips labelled with how you were moving (walking, driving, train…). See shared/transport.ts.
    -- Sources: google-import, phone-motion (the phone's motion sensors), user (your corrections).
    CREATE TABLE IF NOT EXISTS activities (
      id          INTEGER PRIMARY KEY,
      device      TEXT    NOT NULL DEFAULT 'default',
      start_ts    INTEGER NOT NULL,
      end_ts      INTEGER NOT NULL,
      mode        TEXT    NOT NULL,
      raw_type    TEXT    NOT NULL,
      confidence  REAL,
      distance    REAL,
      source      TEXT    NOT NULL,
      received    INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
      UNIQUE (device, source, start_ts, end_ts)
    );
    CREATE INDEX IF NOT EXISTS activities_start ON activities (start_ts);

    -- Places you've named. id is made on whichever device created it; the newest 'updated' wins.
    CREATE TABLE IF NOT EXISTS places (
      id       TEXT PRIMARY KEY,
      name     TEXT NOT NULL,
      lat      REAL NOT NULL,
      lon      REAL NOT NULL,
      radius   REAL NOT NULL,
      updated  INTEGER NOT NULL,
      deleted  INTEGER NOT NULL DEFAULT 0
    );

    -- Street addresses looked up for unnamed stays (only if GEOCODE=nominatim), keyed by a ~100 m grid cell.
    CREATE TABLE IF NOT EXISTS geocache (
      cell     TEXT PRIMARY KEY,
      label    TEXT,
      fetched  INTEGER NOT NULL
    );
  `);

  // ---- points ----

  const insert = db.prepare(`
    INSERT OR IGNORE INTO points (device, ts, lat, lon, accuracy, altitude, speed, heading, battery, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  /** Insert many points in one transaction. Duplicates (same device+ts) are skipped. Returns rows added. */
  function insertPoints(points: Point[], defaults: { device?: string; source?: string } = {}): number {
    return transaction(() => {
      let added = 0;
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
      return added;
    });
  }

  function transaction<T>(fn: () => T): T {
    db.exec('BEGIN');
    try {
      const r = fn();
      db.exec('COMMIT');
      return r;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  const range = db.prepare(`
    SELECT ts, lat, lon, accuracy, altitude, speed, heading, battery, source, device
    FROM points WHERE ts >= ? AND ts < ? ORDER BY ts
  `);

  function pointsBetween(from: number, to: number) {
    return range.all(from, to) as unknown as Point[];
  }

  const before = db.prepare(`SELECT ts, lat, lon, accuracy, speed FROM points WHERE ts < ? ORDER BY ts DESC LIMIT 1`);
  const after = db.prepare(`SELECT ts, lat, lon, accuracy, speed FROM points WHERE ts >= ? ORDER BY ts LIMIT 1`);
  /** The last point before / first point from a time: context for a day that starts or ends with a long quiet spell. */
  function pointBefore(ts: number) {
    return (before.get(ts) as unknown as Point | undefined) ?? null;
  }
  function pointAfter(ts: number) {
    return (after.get(ts) as unknown as Point | undefined) ?? null;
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

  const anyBetween = db.prepare(`SELECT 1 FROM points WHERE ts > ? AND ts < ? LIMIT 1`);

  /**
   * Your visits to a spot: times within `radius` metres, grouped into visits. Two nearby moments are the same
   * visit if nothing was recorded anywhere else in between (the phone is quiet while you're still) or they're
   * less than 45 minutes apart. Visits shorter than 3 minutes (driving past) don't count.
   */
  function visitsNear(c: LatLon, radius: number, from = 0, to = Number.MAX_SAFE_INTEGER) {
    const b = boxAround(c, radius);
    const rows = db
      .prepare(
        `SELECT ts, lat, lon FROM points
         WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ? AND ts >= ? AND ts < ? ORDER BY ts`,
      )
      .all(b.minLat, b.maxLat, b.minLon, b.maxLon, from, to) as unknown as { ts: number; lat: number; lon: number }[];
    const inside = rows.filter((r) => metres(c, r) <= radius).map((r) => r.ts);
    const visits: { start: number; end: number }[] = [];
    for (const ts of inside) {
      const last = visits[visits.length - 1];
      if (last && (ts - last.end <= 45 * 60_000 || !anyBetween.get(last.end, ts))) last.end = ts;
      else visits.push({ start: ts, end: ts });
    }
    return visits.filter((v) => v.end - v.start >= 3 * 60_000);
  }

  /** Point counts on a grid (cell size in degrees), for the heatmap. */
  function heatmap(from: number, to: number, cell: number) {
    return db
      .prepare(
        `SELECT round(lat / ?) * ? AS lat, round(lon / ?) * ? AS lon, count(*) AS n
         FROM points WHERE ts >= ? AND ts < ? AND (accuracy IS NULL OR accuracy <= 250)
         GROUP BY 1, 2`,
      )
      .all(cell, cell, cell, cell, from, to) as { lat: number; lon: number; n: number }[];
  }

  // ---- activities ----

  const insertActivity = db.prepare(`
    INSERT OR IGNORE INTO activities (device, start_ts, end_ts, mode, raw_type, confidence, distance, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  /** Insert many activities in one transaction. The same trip from the same source is skipped. Returns rows added. */
  function insertActivities(list: Activity[], defaults: { device?: string; source?: string } = {}): number {
    return transaction(() => {
      let added = 0;
      for (const a of list) {
        const r = insertActivity.run(
          a.device ?? defaults.device ?? 'default',
          Math.round(a.start),
          Math.round(a.end),
          a.mode,
          a.rawType,
          a.confidence ?? null,
          a.distance ?? null,
          a.source ?? defaults.source ?? 'unknown',
        );
        added += Number(r.changes);
      }
      return added;
    });
  }

  /**
   * Your correction of how a stretch of a trip was travelled. Replaces earlier corrections that mostly cover the
   * same time (legs can shift a little as more points arrive). Mode 'unknown' removes the correction.
   */
  function setUserMode(start: number, end: number, mode: TransportMode) {
    transaction(() => {
      const existing = db
        .prepare(`SELECT id, start_ts AS s, end_ts AS e FROM activities WHERE source = 'user' AND end_ts > ? AND start_ts < ?`)
        .all(start, end) as { id: number; s: number; e: number }[];
      for (const x of existing) {
        const overlap = Math.min(end, x.e) - Math.max(start, x.s);
        if (overlap >= 0.5 * Math.min(end - start, x.e - x.s)) db.prepare('DELETE FROM activities WHERE id = ?').run(x.id);
      }
      if (mode !== 'unknown') {
        insertActivity.run('user', Math.round(start), Math.round(end), mode, mode.toUpperCase(), 1, null, 'user');
      }
    });
  }

  const activityRange = db.prepare(`
    SELECT start_ts AS start, end_ts AS end, mode, raw_type AS rawType, confidence, distance, source, device
    FROM activities WHERE end_ts > ? AND start_ts < ? ORDER BY start_ts
  `);

  /** Activities overlapping a time range (epoch ms, `to` exclusive). */
  function activitiesBetween(from: number, to: number) {
    return activityRange.all(from, to) as unknown as Activity[];
  }

  // ---- places ----

  function allPlaces(includeDeleted = false): Place[] {
    const rows = db
      .prepare(`SELECT id, name, lat, lon, radius, updated, deleted FROM places ${includeDeleted ? '' : 'WHERE deleted = 0'} ORDER BY name`)
      .all() as unknown as (Omit<Place, 'deleted'> & { deleted: number })[];
    return rows.map((r) => ({ ...r, deleted: !!r.deleted }));
  }

  const upsertPlace = db.prepare(`
    INSERT INTO places (id, name, lat, lon, radius, updated, deleted) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET name = excluded.name, lat = excluded.lat, lon = excluded.lon,
      radius = excluded.radius, updated = excluded.updated, deleted = excluded.deleted
    WHERE excluded.updated > places.updated
  `);

  /** Saves places from a device; for each one, the copy with the newest `updated` wins. */
  function savePlaces(list: Place[]) {
    transaction(() => {
      for (const p of list) {
        upsertPlace.run(p.id, p.name, p.lat, p.lon, p.radius, Math.round(p.updated), p.deleted ? 1 : 0);
      }
    });
  }

  // ---- addresses ----

  const getCell = db.prepare(`SELECT label FROM geocache WHERE cell = ?`);
  const putCell = db.prepare(`INSERT OR REPLACE INTO geocache (cell, label, fetched) VALUES (?, ?, ?)`);
  const cellKey = (p: LatLon) => `${p.lat.toFixed(3)},${p.lon.toFixed(3)}`;
  function cachedAddress(p: LatLon): string | null | undefined {
    const row = getCell.get(cellKey(p)) as { label: string | null } | undefined;
    return row ? row.label : undefined;
  }
  function cacheAddress(p: LatLon, label: string | null) {
    putCell.run(cellKey(p), label, Date.now());
  }

  return {
    db,
    insertPoints,
    pointsBetween,
    pointBefore,
    pointAfter,
    daysWithData,
    stats,
    visitsNear,
    heatmap,
    insertActivities,
    setUserMode,
    activitiesBetween,
    allPlaces,
    savePlaces,
    cachedAddress,
    cacheAddress,
  };
}

export type Db = ReturnType<typeof openDb>;
