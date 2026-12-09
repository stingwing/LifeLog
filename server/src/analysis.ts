import { readFileSync, statSync } from 'node:fs';
import { metres } from '../../shared/geo.ts';
import { DEFAULT_PLACE_RADIUS, matchPlace } from '../../shared/places.ts';
import { segmentDay, type Segment } from '../../shared/segments.ts';
import { summarise } from '../../shared/summary.ts';
import { buildTransitIndex, type TransitData, type TransitIndex } from '../../shared/transit.ts';
import type { Db, Point } from './db.ts';
import type { Geocoder } from './geocode.ts';

const HOUR = 3_600_000;
/** Past the last point ever recorded, a stay only runs on to 'now' if that point is this recent. */
const LIVE_MS = 7 * 24 * HOUR;

/** Lets other requests run between the days of a long analysis. */
export const yieldToOthers = () => new Promise<void>((r) => setImmediate(r));

/** Railway and airport data from `npm run fetch-transit`, reloaded when the file changes. */
export function transitLoader(path: string): () => TransitIndex | null {
  let mtime = 0;
  let index: TransitIndex | null = null;
  return () => {
    try {
      const m = statSync(path).mtimeMs;
      if (m !== mtime) {
        index = buildTransitIndex(JSON.parse(readFileSync(path, 'utf8')) as TransitData);
        mtime = m;
      }
    } catch {
      index = null;
      mtime = 0;
    }
    return index;
  };
}

export interface AnalyseDeps {
  store: Db;
  transit: () => TransitIndex | null;
  geocoder?: Geocoder | null;
}

/** Stays and trips (with transport modes) for one day, plus a summary. `from`/`to` are the day's local midnights. */
export function analyseDay({ store, transit, geocoder }: AnalyseDeps, from: number, to: number, details = true) {
  // Half a day either side, plus the nearest points beyond that, so stays crossing midnight come out right.
  const points: Point[] = store.pointsBetween(from - 12 * HOUR, to + 12 * HOUR);
  const pre = store.pointBefore(points[0]?.ts ?? from - 12 * HOUR);
  const post = store.pointAfter(points.length ? points[points.length - 1].ts + 1 : to + 12 * HOUR);
  if (pre) points.unshift(pre);
  if (post) points.push(post);

  const places = store.allPlaces();
  const segments = segmentDay(points, {
    labels: store.activitiesBetween(from - 12 * HOUR, to + 12 * HOUR),
    places,
    transit: transit(),
    from,
    to,
    // Only stretch the last stay to now while recording is live; an old import that just stops shouldn't.
    now: !post && points.length && Date.now() - points[points.length - 1].ts < LIVE_MS ? Date.now() : undefined,
  });

  if (details) {
    for (const s of segments) {
      if (s.kind !== 'stay' || s.placeId) continue;
      s.visits = store.visitsNear(s, DEFAULT_PLACE_RADIUS).length;
      if (geocoder) s.address = geocoder.lookup(s);
    }
  }
  return { segments, summary: summarise(segments) };
}

/** Trips (optionally of one transport mode) over a range of days. */
export async function tripsBetween(deps: AnalyseDeps, days: { from: number; to: number }[], mode?: string) {
  const out: { day: number; start: number; end: number; distance: number; modes: string[]; legs: unknown[] }[] = [];
  for (const d of days) {
    for (const s of analyseDay(deps, d.from, d.to, false).segments) {
      if (s.kind !== 'trip') continue;
      const legs = mode ? s.legs.filter((l) => l.mode === mode) : s.legs;
      if (!legs.length) continue;
      out.push({ day: d.from, start: s.start, end: s.end, distance: s.distance, modes: [...new Set(s.legs.map((l) => l.mode))], legs });
    }
    await yieldToOthers();
  }
  return out;
}

/**
 * Unnamed spots where you stayed on at least `minDays` different days over the last `lookbackDays` days.
 * Built from stays, not raw points, so a road you drive along every day doesn't count.
 * `tzMinutes` (minutes east of UTC) puts the day boundaries at your local midnight.
 */
export async function placeSuggestions(deps: AnalyseDeps, tzMinutes: number, minDays = 3, lookbackDays = 60) {
  const places = deps.store.allPlaces();
  const tz = tzMinutes * 60_000;
  const today = Math.floor((Date.now() + tz) / 86_400_000) * 86_400_000 - tz;
  const out: { lat: number; lon: number; days: number; last: number; totalMs: number; n: number }[] = [];
  for (let k = lookbackDays; k >= 0; k--) {
    const from = today - k * 86_400_000;
    const seenToday = new Set<(typeof out)[number]>();
    for (const s of analyseDay(deps, from, from + 86_400_000, false).segments) {
      if (s.kind !== 'stay' || matchPlace(s, places)) continue;
      let spot = out.find((o) => metres(o, s) < 150);
      if (!spot) {
        spot = { lat: s.lat, lon: s.lon, days: 0, last: 0, totalMs: 0, n: 0 };
        out.push(spot);
      }
      // Running average of where the stays were.
      spot.lat = (spot.lat * spot.n + s.lat) / (spot.n + 1);
      spot.lon = (spot.lon * spot.n + s.lon) / (spot.n + 1);
      spot.n++;
      spot.totalMs += s.end - s.start;
      spot.last = Math.max(spot.last, s.end);
      if (!seenToday.has(spot)) {
        seenToday.add(spot);
        spot.days++;
      }
    }
    await yieldToOthers();
  }
  return out
    .filter((o) => o.days >= minDays)
    .sort((a, b) => b.days - a.days || b.totalMs - a.totalMs)
    .slice(0, 20)
    .map(({ n: _n, ...o }) => ({ ...o, address: deps.geocoder?.lookup(o) ?? null }));
}

export type DayAnalysis = { segments: Segment[]; summary: ReturnType<typeof summarise> };
