import { metres, pathLength, type Fix, type LatLon } from './geo.ts';
import { matchPlace, type Place } from './places.ts';
import { cleanRoute } from './route.ts';
import type { TransitIndex } from './transit.ts';
import { detectLegs, type Activity, type Leg } from './transport.ts';

/** You stayed in one spot. */
export interface Stay extends LatLon {
  kind: 'stay';
  start: number;
  end: number;
  points: number;
  placeId: string | null;
  placeName: string | null;
  /** Filled in by the server or app afterwards: a street address, and how often you've been here. */
  address?: string | null;
  visits?: number;
}

/** You moved from one stay to the next. */
export interface Trip {
  kind: 'trip';
  start: number;
  end: number;
  distance: number; // metres
  legs: Leg[];
  path: Fix[]; // cleaned points, for drawing
}

export type Segment = Stay | Trip;

export interface SegmentOptions {
  labels?: Activity[];
  places?: Place[];
  transit?: TransitIndex | null;
  /** Only return what overlaps this time range (pass a bit of the day before and after as points, for context). */
  from?: number;
  to?: number;
  /**
   * The current time. After the very last point the phone has usually just gone quiet because you're staying
   * put, so the last spot counts as a stay lasting until now. Leave out for past data with nothing after it.
   */
  now?: number;
}

/** Within this distance of the middle of the stay counts as the same spot. */
const STAY_RADIUS = 100;
/** Staying put this long makes it a stay (shorter is a pause during a trip, e.g. traffic lights). */
const MIN_STAY_MS = 5 * 60_000;
/** The phone records little or nothing while you're still, so a gap this long means you were most likely staying. */
const QUIET_MS = 10 * 60_000;

/** Faster than this (m/s) is travelling, not pottering about at a place. */
const MOVING_MS = 2.5;

/**
 * How fast you were going at point k: its own reading, or worked out from a neighbour close in time
 * (only the one after it with `ahead`, so a speed seen after a gap isn't mixed up with the gap itself).
 */
function speedAt(p: Fix[], k: number, ahead = false): number | null {
  const q = p[k];
  if (!q) return null;
  if (q.speed != null) return q.speed;
  for (const r of ahead ? [p[k + 1]] : [p[k - 1], p[k + 1]]) {
    const dt = r ? Math.abs(q.ts - r.ts) / 1000 : 0;
    if (!r || dt <= 0 || dt > 120) continue;
    return ahead && r.speed != null ? r.speed : metres(q, r) / dt;
  }
  return null;
}

const moving = (p: Fix[], k: number) => (speedAt(p, k) ?? 0) > MOVING_MS;

/**
 * Across a quiet gap between points k and k+1, does the stay belong with k (we stayed there, then left) rather
 * than k+1 (the phone lost us on the way and we turn up there)? With k, unless we were travelling at k; if we
 * were travelling at both, with whichever was slower (pulling in to park, rather than already driving off).
 */
function stayBefore(p: Fix[], k: number): boolean {
  const a = speedAt(p, k) ?? 0;
  const b = speedAt(p, k + 1, true) ?? 0;
  return a <= MOVING_MS || (b > MOVING_MS && a <= b);
}

/** Turns a day of points into stays and trips (with legs and transport modes). Points must be sorted by time. */
export function segmentDay(raw: Fix[], opts: SegmentOptions = {}): Segment[] {
  const p = cleanRoute(raw);
  const labels = opts.labels ?? [];
  const segs: Segment[] = [];
  let trip: Fix[] = [];

  const makeTrip = (pts: Fix[]): Trip => ({
    kind: 'trip',
    start: pts[0].ts,
    end: pts[pts.length - 1].ts,
    distance: pathLength(pts),
    legs: detectLegs(pts, labels, opts.transit),
    path: pts,
  });

  let i = 0;
  while (i < p.length) {
    // Grow a cluster from point i for as long as the next point stays near its middle.
    let j = i;
    let sLat = p[i].lat;
    let sLon = p[i].lon;
    let n = 1;
    while (j + 1 < p.length) {
      const q = p[j + 1];
      // A fix whose own (Doppler) speed says it was travelling is leaving, not staying.
      if (q.speed != null && q.speed > MOVING_MS) break;
      if (metres({ lat: sLat / n, lon: sLon / n }, q) > STAY_RADIUS + Math.min(q.accuracy ?? 0, 50)) break;
      j++;
      sLat += q.lat;
      sLon += q.lon;
      n++;
    }
    const c = { lat: sLat / n, lon: sLon / n };

    // We were most likely still here until shortly before the next point: we left in time to get there at the
    // speed we were seen going. With no speed to go on, only a quiet phone (QUIET_MS) says we stayed on, and we
    // left at walking pace if it's close, driving if not. But if we were travelling when the phone went quiet, it
    // just lost track of us: we didn't stay here, and the stay belongs where we turn up next (see `start`).
    let end = p[j].ts;
    const next = p[j + 1];
    const quiet = !!next && next.ts - p[j].ts > QUIET_MS;
    if (next && (quiet ? stayBefore(p, j) : !moving(p, j))) {
      const d = metres(c, next);
      const seen = speedAt(p, j + 1, true);
      if (seen != null && seen > MOVING_MS) end = Math.max(end, next.ts - (d / seen) * 1000);
      else if (quiet) end = Math.max(end, next.ts - (d / (d < 2000 ? 1.4 : 15)) * 1000);
    } else if (!next && opts.now != null && opts.now > end) {
      end = opts.now;
    }

    // Turning up here after the phone lost track of us mid-journey: we most likely arrived soon after, and
    // stayed until now.
    let start = p[i].ts;
    const prev = p[i - 1];
    if (prev && trip.length && start - prev.ts > QUIET_MS && !stayBefore(p, i - 1)) {
      const v = Math.max(speedAt(p, i - 1) ?? 0, MOVING_MS);
      start = Math.min(start, prev.ts + (metres(prev, c) / v) * 1000);
    }

    if (end - start >= MIN_STAY_MS) {
      if (trip.length) {
        trip.push({ ...p[i], ts: start });
        segs.push(makeTrip(trip));
      }
      segs.push({ kind: 'stay', start, end, ...c, points: n, placeId: null, placeName: null });
      // The next trip starts where and when this stay ends.
      trip = [{ ...p[j], ts: end }];
      i = j + 1;
    } else {
      trip.push(p[i]);
      i++;
    }
  }
  if (trip.length > 1) segs.push(makeTrip(trip));

  const merged = mergeJitter(segs);
  for (const s of merged) {
    if (s.kind !== 'stay') continue;
    const pl = matchPlace(s, opts.places ?? []);
    s.placeId = pl?.id ?? null;
    s.placeName = pl?.name ?? null;
  }
  return clip(merged, opts.from, opts.to);
}

/** Two stays at the same spot with only a short wobble between them (GPS drift) are one stay. */
function mergeJitter(segs: Segment[]): Segment[] {
  const out: Segment[] = [];
  const absorb = (a: Stay, s: Stay) => {
    const total = a.points + s.points;
    a.lat = (a.lat * a.points + s.lat * s.points) / total;
    a.lon = (a.lon * a.points + s.lon * s.points) / total;
    a.points = total;
    a.end = Math.max(a.end, s.end);
  };
  for (const s of segs) {
    const last = out[out.length - 1];
    const before = out[out.length - 2];
    if (s.kind === 'stay') {
      // Same spot again straight after, or after a short wobble (GPS drift): one stay.
      if (last?.kind === 'stay' && metres(last, s) < STAY_RADIUS * 1.5) {
        absorb(last, s);
        continue;
      }
      if (last?.kind === 'trip' && before?.kind === 'stay' && last.distance < 500 && metres(before, s) < STAY_RADIUS * 1.5) {
        out.pop();
        absorb(before, s);
        continue;
      }
    }
    // A wobble of a few metres right after a stay isn't a trip.
    if (s.kind === 'trip' && last?.kind === 'stay' && s.distance < 150 && s.end - s.start < MIN_STAY_MS) {
      last.end = Math.max(last.end, s.end);
      continue;
    }
    out.push(s);
  }
  return out;
}

function clip(segs: Segment[], from?: number, to?: number): Segment[] {
  if (from == null || to == null) return segs;
  return segs
    .filter((s) => s.end > from && s.start < to)
    .map((s) => {
      const start = Math.max(s.start, from);
      const end = Math.min(s.end, to);
      if (s.kind === 'stay') return { ...s, start, end };
      const legs = s.legs
        .filter((l) => l.end > from && l.start < to)
        .map((l) => ({ ...l, start: Math.max(l.start, from), end: Math.min(l.end, to) }));
      return { ...s, start, end, legs };
    });
}
