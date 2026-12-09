import { metres, metresToSegment, type LatLon } from './geo.ts';

/**
 * Railway lines and airports for an area, downloaded once from OpenStreetMap (server: npm run fetch-transit).
 * Used to tell trains and flights apart from driving.
 */
export interface TransitData {
  rail: [number, number][][]; // polylines of [lat, lon]
  airports: { lat: number; lon: number; name: string }[];
}

const CELL = 0.01; // ~1 km grid
type Seg = [LatLon, LatLon];

export interface TransitIndex {
  /** Share of the points (0..1) that lie on or right next to a railway line. */
  railShare(points: LatLon[]): number;
  /** The airport within 4 km of a point, if any. */
  airportNear(p: LatLon): string | null;
}

export function buildTransitIndex(data: TransitData): TransitIndex {
  const grid = new Map<string, Seg[]>();
  for (const line of data.rail) {
    for (let i = 1; i < line.length; i++) {
      const a = { lat: line[i - 1][0], lon: line[i - 1][1] };
      const b = { lat: line[i][0], lon: line[i][1] };
      // Register the segment in every cell its bounding box touches.
      for (let y = Math.floor(Math.min(a.lat, b.lat) / CELL); y <= Math.floor(Math.max(a.lat, b.lat) / CELL); y++) {
        for (let x = Math.floor(Math.min(a.lon, b.lon) / CELL); x <= Math.floor(Math.max(a.lon, b.lon) / CELL); x++) {
          const k = `${y}:${x}`;
          const list = grid.get(k);
          if (list) list.push([a, b]);
          else grid.set(k, [[a, b]]);
        }
      }
    }
  }

  function nearRail(p: LatLon, within: number) {
    const y = Math.floor(p.lat / CELL);
    const x = Math.floor(p.lon / CELL);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const [a, b] of grid.get(`${y + dy}:${x + dx}`) ?? []) {
          if (metresToSegment(p, a, b) <= within) return true;
        }
      }
    }
    return false;
  }

  return {
    railShare(points) {
      if (!points.length || !grid.size) return 0;
      let on = 0;
      for (const p of points) if (nearRail(p, 60)) on++;
      return on / points.length;
    },
    airportNear(p) {
      let best: string | null = null;
      let bestD = 4000;
      for (const a of data.airports) {
        const d = metres(p, a);
        if (d < bestD) {
          bestD = d;
          best = a.name || 'Airport';
        }
      }
      return best;
    },
  };
}
