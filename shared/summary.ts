import { metres } from './geo.ts';
import type { Segment } from './segments.ts';
import type { TransportMode } from './transport.ts';

export interface DaySummary {
  distance: number; // metres
  movingMs: number;
  stayMs: number;
  byMode: { mode: TransportMode; distance: number; ms: number }[];
  /** Time at each place, longest first. Unnamed stays near each other are counted together. */
  places: { name: string | null; placeId: string | null; lat: number; lon: number; ms: number }[];
}

export function summarise(segs: Segment[]): DaySummary {
  const modes = new Map<TransportMode, { distance: number; ms: number }>();
  const places: DaySummary['places'] = [];
  let distance = 0;
  let movingMs = 0;
  let stayMs = 0;

  for (const s of segs) {
    if (s.kind === 'trip') {
      for (const l of s.legs) {
        const m = modes.get(l.mode) ?? { distance: 0, ms: 0 };
        m.distance += l.distance;
        m.ms += l.end - l.start;
        modes.set(l.mode, m);
        distance += l.distance;
        movingMs += l.end - l.start;
      }
      continue;
    }
    const ms = s.end - s.start;
    stayMs += ms;
    const same = places.find((p) => (s.placeId ? p.placeId === s.placeId : !p.placeId && metres(p, s) < 150));
    if (same) same.ms += ms;
    else places.push({ name: s.placeName, placeId: s.placeId, lat: s.lat, lon: s.lon, ms });
  }

  return {
    distance,
    movingMs,
    stayMs,
    byMode: [...modes].map(([mode, v]) => ({ mode, ...v })).sort((a, b) => b.distance - a.distance),
    places: places.sort((a, b) => b.ms - a.ms),
  };
}

export function formatDuration(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

export function formatDistance(m: number): string {
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10_000 ? 1 : 0)} km`;
}
