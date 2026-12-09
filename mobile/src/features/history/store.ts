import { boxAround, metres, type LatLon } from '../../../../shared/geo.ts';
import type { Place } from '../../../../shared/places.ts';
import type { PrivateZone } from '../../../../shared/privacy.ts';
import type { Activity, TransportMode } from '../../../../shared/transport.ts';
import { database, type HistoryPoint } from '../location/queue';

const HOUR = 3_600_000;

// ---- points ----

/** A day's points plus half a day either side and the nearest points beyond, so stays crossing midnight work. */
export async function pointsAround(from: number, to: number): Promise<HistoryPoint[]> {
  const d = await database();
  const cols = 'ts, lat, lon, accuracy, altitude, speed, heading, battery';
  const pts = await d.getAllAsync<HistoryPoint>(
    `SELECT ${cols} FROM location_queue WHERE ts >= ? AND ts < ? GROUP BY ts ORDER BY ts`,
    [from - 12 * HOUR, to + 12 * HOUR],
  );
  const before = await d.getFirstAsync<HistoryPoint>(
    `SELECT ${cols} FROM location_queue WHERE ts < ? ORDER BY ts DESC LIMIT 1`,
    [pts[0]?.ts ?? from - 12 * HOUR],
  );
  const after = await d.getFirstAsync<HistoryPoint>(
    `SELECT ${cols} FROM location_queue WHERE ts > ? ORDER BY ts LIMIT 1`,
    [pts.length ? pts[pts.length - 1].ts : to + 12 * HOUR],
  );
  return [...(before ? [before] : []), ...pts, ...(after ? [after] : [])];
}

/** How many of this range's points are still waiting to go to the server. */
export async function pendingBetween(from: number, to: number): Promise<number> {
  const d = await database();
  const row = await d.getFirstAsync<{ n: number }>(
    'SELECT count(*) AS n FROM location_queue WHERE uploaded = 0 AND ts >= ? AND ts < ?',
    [from, to],
  );
  return row?.n ?? 0;
}

/** Your visits near a spot, the same way the server counts them (see server/src/db.ts visitsNear). */
export async function visitsNear(c: LatLon, radius: number): Promise<{ start: number; end: number }[]> {
  const d = await database();
  const b = boxAround(c, radius);
  const rows = await d.getAllAsync<{ ts: number; lat: number; lon: number }>(
    `SELECT ts, lat, lon FROM location_queue WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ? GROUP BY ts ORDER BY ts`,
    [b.minLat, b.maxLat, b.minLon, b.maxLon],
  );
  const visits: { start: number; end: number }[] = [];
  for (const r of rows) {
    if (metres(c, r) > radius) continue;
    const last = visits[visits.length - 1];
    let same = false;
    if (last) {
      same = r.ts - last.end <= 45 * 60_000;
      if (!same) {
        const between = await d.getFirstAsync('SELECT 1 FROM location_queue WHERE ts > ? AND ts < ? LIMIT 1', [last.end, r.ts]);
        same = !between;
      }
    }
    if (same) last.end = r.ts;
    else visits.push({ start: r.ts, end: r.ts });
  }
  return visits.filter((v) => v.end - v.start >= 3 * 60_000);
}

// ---- transport-mode labels ----

interface ActivityRow {
  id: number;
  start: number;
  end: number;
  mode: TransportMode;
  rawType: string;
  confidence: number | null;
  source: string;
  dirty: number;
}

const ACTIVITY_COLS = 'id, start_ts AS start, end_ts AS end, mode, raw_type AS rawType, confidence, source, dirty';

export async function labelsBetween(from: number, to: number): Promise<Activity[]> {
  const d = await database();
  return d.getAllAsync<ActivityRow>(
    `SELECT ${ACTIVITY_COLS} FROM activities WHERE end_ts > ? AND start_ts < ? ORDER BY start_ts`,
    [from, to],
  );
}

/**
 * Your correction of how part of a trip was travelled, kept here and sent to the server at the next sync.
 * Replaces earlier corrections covering mostly the same time. 'unknown' undoes a correction.
 */
export async function setUserMode(start: number, end: number, mode: TransportMode) {
  const d = await database();
  await d.withTransactionAsync(async () => {
    const existing = await d.getAllAsync<{ id: number; s: number; e: number }>(
      `SELECT id, start_ts AS s, end_ts AS e FROM activities WHERE source = 'user' AND end_ts > ? AND start_ts < ?`,
      [start, end],
    );
    for (const x of existing) {
      const overlap = Math.min(end, x.e) - Math.max(start, x.s);
      if (overlap >= 0.5 * Math.min(end - start, x.e - x.s)) await d.runAsync('DELETE FROM activities WHERE id = ?', [x.id]);
    }
    // Kept even for 'unknown' (which the analysis ignores) so the undo reaches the server too.
    await d.runAsync(
      `INSERT OR REPLACE INTO activities (start_ts, end_ts, mode, raw_type, confidence, source, dirty)
       VALUES (?, ?, ?, ?, 1, 'user', 1)`,
      [Math.round(start), Math.round(end), mode, mode.toUpperCase()],
    );
  });
}

export async function unsentCorrections(): Promise<ActivityRow[]> {
  const d = await database();
  return d.getAllAsync<ActivityRow>(`SELECT ${ACTIVITY_COLS} FROM activities WHERE source = 'user' AND dirty = 1`, []);
}

export async function markCorrectionSent(row: ActivityRow) {
  const d = await database();
  if (row.mode === 'unknown') await d.runAsync('DELETE FROM activities WHERE id = ?', [row.id]);
  else await d.runAsync('UPDATE activities SET dirty = 0 WHERE id = ?', [row.id]);
}

/** Labels from the server for a time range replace what's here (except corrections not sent yet). */
export async function replaceLabels(from: number, to: number, list: Activity[]) {
  const d = await database();
  await d.withTransactionAsync(async () => {
    await d.runAsync(
      `DELETE FROM activities WHERE dirty = 0 AND source IN ('user', 'google-import') AND end_ts > ? AND start_ts < ?`,
      [from, to],
    );
    for (const a of list) {
      if (a.source !== 'user' && a.source !== 'google-import') continue;
      await d.runAsync(
        `INSERT OR IGNORE INTO activities (start_ts, end_ts, mode, raw_type, confidence, source) VALUES (?, ?, ?, ?, ?, ?)`,
        [a.start, a.end, a.mode, a.rawType, a.confidence ?? null, a.source],
      );
    }
  });
}

/** Readings from the phone's motion sensors. Returns how many were new. */
export async function saveMotion(list: Activity[]): Promise<number> {
  if (!list.length) return 0;
  const d = await database();
  let added = 0;
  await d.withTransactionAsync(async () => {
    for (const a of list) {
      const r = await d.runAsync(
        `INSERT OR IGNORE INTO activities (start_ts, end_ts, mode, raw_type, confidence, source) VALUES (?, ?, ?, ?, ?, 'phone-motion')`,
        [a.start, a.end, a.mode, a.rawType, a.confidence ?? null],
      );
      added += r.changes;
    }
  });
  return added;
}

// ---- places ----

type PlaceRow = Omit<Place, 'deleted'> & { deleted: number; dirty: number };

export async function getPlaces(includeDeleted = false): Promise<Place[]> {
  const d = await database();
  const rows = await d.getAllAsync<PlaceRow>(
    `SELECT id, name, lat, lon, radius, updated, deleted, dirty FROM places ${includeDeleted ? '' : 'WHERE deleted = 0'} ORDER BY name`,
    [],
  );
  return rows.map(({ dirty: _d, ...r }) => ({ ...r, deleted: !!r.deleted }));
}

/** Saves a new or changed place here; it goes to the server at the next sync. */
export async function savePlace(p: Omit<Place, 'updated'>) {
  const d = await database();
  await d.runAsync(
    `INSERT OR REPLACE INTO places (id, name, lat, lon, radius, updated, deleted, dirty) VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
    [p.id, p.name, p.lat, p.lon, p.radius, Date.now(), p.deleted ? 1 : 0],
  );
}

export async function unsentPlaces(): Promise<Place[]> {
  const d = await database();
  const rows = await d.getAllAsync<PlaceRow>(
    'SELECT id, name, lat, lon, radius, updated, deleted, dirty FROM places WHERE dirty = 1',
    [],
  );
  return rows.map(({ dirty: _d, ...r }) => ({ ...r, deleted: !!r.deleted }));
}

/** The server's full list (it already includes what we just sent). A place changed here meanwhile is kept. */
export async function replacePlaces(list: Place[], sentAt: number) {
  const d = await database();
  await d.withTransactionAsync(async () => {
    await d.runAsync('DELETE FROM places WHERE dirty = 0 OR updated <= ?', [sentAt]);
    for (const p of list) {
      await d.runAsync(
        `INSERT OR IGNORE INTO places (id, name, lat, lon, radius, updated, deleted, dirty) VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
        [p.id, p.name, p.lat, p.lon, p.radius, p.updated, p.deleted ? 1 : 0],
      );
    }
  });
}

// ---- private zones ----

export async function getZones(): Promise<PrivateZone[]> {
  const d = await database();
  return d.getAllAsync<PrivateZone>('SELECT id, name, lat, lon, radius, action FROM zones ORDER BY name', []);
}

export async function saveZone(z: PrivateZone) {
  const d = await database();
  await d.runAsync('INSERT OR REPLACE INTO zones (id, name, lat, lon, radius, action) VALUES (?, ?, ?, ?, ?, ?)', [
    z.id, z.name, z.lat, z.lon, z.radius, z.action,
  ]);
}

export async function deleteZone(id: string) {
  const d = await database();
  await d.runAsync('DELETE FROM zones WHERE id = ?', [id]);
}
