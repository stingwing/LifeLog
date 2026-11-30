import type { Point } from './db.ts';

/**
 * Converts any of Google's location-history export formats into points:
 *  1. Takeout "Records.json"            { locations: [{ latitudeE7, longitudeE7, timestamp | timestampMs }] }
 *  2. Takeout "Semantic Location History" monthly files  { timelineObjects: [{ placeVisit | activitySegment }] }
 *  3. Android on-device export "Timeline.json"  { semanticSegments: [...], rawSignals: [...] }
 *  4. iPhone on-device export "location-history.json"  [ { startTime, endTime, visit | activity | timelinePath } ]
 */
export function parseGoogleExport(json: unknown): Point[] {
  const out: Point[] = [];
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
        add(Date.parse(v.duration?.startTimestamp ?? v.duration?.startTimestampMs), ll);
        add(Date.parse(v.duration?.endTimestamp ?? v.duration?.endTimestampMs), ll);
      }
      if (o.activitySegment) {
        const a = o.activitySegment;
        const start = Date.parse(a.duration?.startTimestamp);
        const end = Date.parse(a.duration?.endTimestamp);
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
    for (const s of j.semanticSegments ?? []) segmentPoints(s, add);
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
    for (const s of j) segmentPoints(s, add);
  }

  out.sort((a, b) => a.ts - b.ts);
  return out;
}

type Add = (ts: number, ll: [number, number] | null, extra?: Partial<Point>) => void;

/** Handles a segment from either on-device format (Android or iPhone). */
function segmentPoints(s: any, add: Add) {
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
