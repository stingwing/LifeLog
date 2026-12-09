import { metres, type LatLon } from './geo.ts';

/** A place you've named, e.g. Home or Work. `updated` lets the phone and server keep the newest copy. */
export interface Place extends LatLon {
  id: string;
  name: string;
  radius: number; // metres
  updated: number; // epoch ms
  deleted?: boolean;
}

export const DEFAULT_PLACE_RADIUS = 120;

/** The named place this position is in (the closest, if they overlap). */
export function matchPlace(p: LatLon, places: Place[]): Place | null {
  let best: Place | null = null;
  let bestD = Infinity;
  for (const pl of places) {
    if (pl.deleted) continue;
    const d = metres(p, pl);
    if (d <= pl.radius + 25 && d < bestD) {
      best = pl;
      bestD = d;
    }
  }
  return best;
}

export interface Visit {
  start: number;
  end: number;
}

/**
 * Groups the times you were somewhere (points near a place, sorted by time) into separate visits:
 * a gap of more than `gapMs` without a point there starts a new visit.
 */
export function groupVisits(times: number[], gapMs = 45 * 60_000): Visit[] {
  const out: Visit[] = [];
  for (const ts of times) {
    const last = out[out.length - 1];
    if (last && ts - last.end <= gapMs) last.end = ts;
    else out.push({ start: ts, end: ts });
  }
  return out;
}

/** A random id for a new place or zone. Not security-sensitive. */
export function newId(): string {
  const hex = () => Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0');
  return `${hex()}${hex()}${Date.now().toString(16)}`;
}
