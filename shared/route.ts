import { metres, type Fix, type LatLon } from './geo.ts';

/** Fixes vaguer than this (e.g. a cell-tower guess) are left out of routes and stays. */
export const MAX_ACCURACY_M = 250;
/** Nothing we carry moves faster than this (a jet is ~250 m/s). */
const MAX_SPEED_MS = 320;

/**
 * Removes points that can't be right, keeping the stored data untouched:
 * - vague fixes (accuracy worse than 250 m),
 * - repeated timestamps, and copies of the same fix (iOS sometimes hands one over more than once, a moment apart),
 * - "spikes": a point that jumps away and straight back (A → far away → next to A again),
 * - points that would need faster-than-a-plane travel from the previous good point.
 * Expects points sorted by time.
 */
export function cleanRoute<T extends Fix>(points: T[]): T[] {
  const ok = points.filter((p) => p.accuracy == null || p.accuracy <= MAX_ACCURACY_M);
  const out: T[] = [];
  for (let i = 0; i < ok.length; i++) {
    const p = ok[i];
    const prev = out[out.length - 1];
    if (prev && p.ts <= prev.ts) continue;
    if (prev && p.ts - prev.ts < 2000 && metres(prev, p) < 1) continue;
    if (prev) {
      const dt = (p.ts - prev.ts) / 1000;
      const d = metres(prev, p);
      if (dt > 0 && d / dt > MAX_SPEED_MS) continue;
      const next = ok[i + 1];
      if (next && isSpike(prev, p, next)) continue;
    }
    out.push(p);
  }
  return out;
}

/** b sticks out from a and c: far from both, while a and c are close together, and it happened quickly. */
function isSpike(a: Fix, b: Fix, c: Fix): boolean {
  const ab = metres(a, b);
  const bc = metres(b, c);
  const ac = metres(a, c);
  if (Math.min(ab, bc) < 300) return false;
  if (ac > Math.min(ab, bc) / 3) return false;
  const dt = (c.ts - a.ts) / 1000;
  // Out and back that far needs real speed; a slow out-and-back (a walk to the shops) is genuine.
  return dt <= 0 || (ab + bc) / dt > 15;
}

/**
 * A smoother line for drawing: each point is averaged with its neighbours, weighted by how precise each fix is.
 * Doesn't smooth across a gap of more than 5 minutes, and keeps the first and last points exactly.
 */
export function smoothLine(points: Fix[], window = 2): LatLon[] {
  const gap = 5 * 60_000;
  return points.map((p, i) => {
    if (i === 0 || i === points.length - 1) return { lat: p.lat, lon: p.lon };
    let wSum = 0;
    let lat = 0;
    let lon = 0;
    for (let k = i - window; k <= i + window; k++) {
      const q = points[k];
      if (!q || Math.abs(q.ts - p.ts) > gap) continue;
      const acc = Math.max(5, q.accuracy ?? 30);
      const w = (1 / (acc * acc)) * (k === i ? 2 : 1);
      wSum += w;
      lat += q.lat * w;
      lon += q.lon * w;
    }
    return wSum ? { lat: lat / wSum, lon: lon / wSum } : { lat: p.lat, lon: p.lon };
  });
}
