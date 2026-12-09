import type { Point } from './db.ts';
import { modeFor, normaliseType, type Activity } from '../../shared/transport.ts';

/**
 * Converts any of Google's location-history export formats into points, plus the trips Google labelled with
 * how you were moving (walking, in a car, on a train…):
 *  1. Takeout "Records.json"            { locations: [{ latitudeE7, longitudeE7, timestamp | timestampMs }] }
 *  2. Takeout "Semantic Location History" monthly files  { timelineObjects: [{ placeVisit | activitySegment }] }
 *  3. Android on-device export "Timeline.json"  { semanticSegments: [...], rawSignals: [...] }
 *  4. iPhone on-device export "location-history.json"  [ { startTime, endTime, visit | activity | timelinePath } ]
 * Records.json has no trips, so it gives points only.
 */
export function parseGoogleExport(json: unknown): { points: Point[]; activities: Activity[] } {
  const out: Point[] = [];
  const activities: Activity[] = [];
  const addActivity = (start: number, end: number, type: unknown, confidence: number | null, distance: number | null) => {
    if (typeof type !== 'string' || !type.trim()) return;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return;
    activities.push({ start, end, mode: modeFor(type), rawType: normaliseType(type), confidence, distance });
  };
  const add = (ts: number, ll: [number, number] | null, extra: Partial<Point> = {}) => {
    if (!ll || !Number.isFinite(ts)) return;
    const [lat, lon] = ll;
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return;
    if (lat === 0 && lon === 0) return;
    out.push({ ts, lat, lon, ...extra });
  };

  const j = json as any;

  // 1. Records.json
  if (Array.isArray(j?.locations)) {
    for (const l of j.locations) {
      const ts = l.timestamp ? Date.parse(l.timestamp) : Number(l.timestampMs);
      add(ts, e7(l.latitudeE7, l.longitudeE7), {
        accuracy: num(l.accuracy),
        altitude: num(l.altitude),
        speed: num(l.velocity),
        heading: num(l.heading),
      });
    }
  }

  // 2. Semantic Location History
  if (Array.isArray(j?.timelineObjects)) {
    for (const o of j.timelineObjects) {
      if (o.placeVisit) {
        const v = o.placeVisit;
        const ll = e7(v.location?.latitudeE7, v.location?.longitudeE7) ?? e7(v.centerLatE7, v.centerLngE7);
        add(time(v.duration?.startTimestamp ?? v.duration?.startTimestampMs), ll);
        add(time(v.duration?.endTimestamp ?? v.duration?.endTimestampMs), ll);
      }
      if (o.activitySegment) {
        const a = o.activitySegment;
        const start = time(a.duration?.startTimestamp ?? a.duration?.startTimestampMs);
        const end = time(a.duration?.endTimestamp ?? a.duration?.endTimestampMs);
        // activityType is Google's best guess; `activities` lists the candidates with a probability (in percent).
        const best = Array.isArray(a.activities)
          ? a.activities.find((c: any) => c?.activityType === a.activityType)
          : undefined;
        addActivity(start, end, a.activityType, probability(best?.probability, 'percent'), num(a.distance));
        add(start, e7(a.startLocation?.latitudeE7, a.startLocation?.longitudeE7));
        const wps = a.waypointPath?.waypoints ?? [];
        wps.forEach((w: any, i: number) => {
          // Waypoints have no times; spread them evenly across the trip.
          const t = start + ((end - start) * (i + 1)) / (wps.length + 1);
          add(t, e7(w.latE7, w.lngE7));
        });
        add(end, e7(a.endLocation?.latitudeE7, a.endLocation?.longitudeE7));
      }
    }
  }

  // 3. Android on-device Timeline.json
  if (Array.isArray(j?.semanticSegments) || Array.isArray(j?.rawSignals)) {
    for (const s of j.semanticSegments ?? []) segmentPoints(s, add, addActivity);
    for (const r of j.rawSignals ?? []) {
      const p = r.position;
      if (!p) continue;
      add(Date.parse(p.timestamp), latLng(p.LatLng ?? p.latLng), {
        accuracy: num(p.accuracyMeters),
        altitude: num(p.altitudeMeters),
        speed: num(p.speedMetersPerSecond),
      });
    }
  }

  // 4. iPhone on-device export: top-level array of segments
  if (Array.isArray(j)) {
    for (const s of j) segmentPoints(s, add, addActivity);
  }

  out.sort((a, b) => a.ts - b.ts);
  activities.sort((a, b) => a.start - b.start);
  return { points: out, activities };
}

type Add = (ts: number, ll: [number, number] | null, extra?: Partial<Point>) => void;
type AddActivity = (start: number, end: number, type: unknown, confidence: number | null, distance: number | null) => void;

/** Handles a segment from either on-device format (Android or iPhone). */
function segmentPoints(s: any, add: Add, addActivity: AddActivity) {
  const start = Date.parse(s.startTime);
  const end = Date.parse(s.endTime);

  if (s.visit) {
    const pl = s.visit.topCandidate?.placeLocation;
    const ll = latLng(typeof pl === 'string' ? pl : pl?.latLng);
    add(start, ll);
    add(end, ll);
  }
  if (s.activity) {
    add(start, latLng(typeof s.activity.start === 'string' ? s.activity.start : s.activity.start?.latLng));
    add(end, latLng(typeof s.activity.end === 'string' ? s.activity.end : s.activity.end?.latLng));
    // Android: topCandidate { type: "WALKING", probability: 0.9 }; iPhone: { type: "walking", probability: "0.9" }.
    const top = s.activity.topCandidate;
    addActivity(start, end, top?.type, probability(top?.probability, 'fraction'), num(s.activity.distanceMeters));
  }
  if (Array.isArray(s.timelinePath)) {
    for (const p of s.timelinePath) {
      let ts = Date.parse(p.time);
      if (!Number.isFinite(ts) && p.durationMinutesOffsetFromStartTime != null) {
        ts = start + Number(p.durationMinutesOffsetFromStartTime) * 60000;
      }
      add(ts, latLng(p.point));
    }
  }
}

function num(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

/** An ISO time, or (in older exports) epoch milliseconds as a string. */
function time(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return NaN;
  return /^\d+$/.test(v) ? Number(v) : Date.parse(v);
}

/**
 * Google gives probabilities as percentages in Semantic Location History and as 0..1 in the on-device exports.
 * The scale comes from the format, not the value (a 1 there can mean 1%). Returns 0..1.
 */
function probability(v: unknown, scale: 'percent' | 'fraction'): number | null {
  const n = num(v);
  if (n == null || n < 0) return null;
  return Math.min(scale === 'percent' ? n / 100 : n, 1);
}

function e7(lat: unknown, lon: unknown): [number, number] | null {
  const a = num(lat);
  const b = num(lon);
  if (a == null || b == null) return null;
  // Very old exports stored some values as unsigned 32-bit ints; fix the overflow.
  const fix = (v: number) => (v > 1800000000 ? v - 4294967296 : v);
  return [fix(a) / 1e7, fix(b) / 1e7];
}

/** Parses "geo:-27.47,153.02" or "-27.4698°, 153.0251°". */
export function latLng(v: unknown): [number, number] | null {
  if (typeof v !== 'string') return null;
  const m = v.replace(/^geo:/, '').replace(/°/g, '').split(',');
  if (m.length !== 2) return null;
  const lat = Number(m[0].trim());
  const lon = Number(m[1].trim());
  return Number.isFinite(lat) && Number.isFinite(lon) ? [lat, lon] : null;
}
