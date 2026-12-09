import { metres, type Fix, type LatLon } from './geo.ts';
import { MAX_ACCURACY_M } from './route.ts';

/**
 * An area where your location is kept private, applied on the phone before anything is stored or uploaded:
 * - blur: points inside are moved to the middle of the zone (you can see you were "there", not where exactly),
 * - skip: points inside are not recorded at all.
 */
export interface PrivateZone extends LatLon {
  id: string;
  name: string;
  radius: number; // metres
  action: 'blur' | 'skip';
}

/** Returns the point to store (possibly moved), or null to drop it. */
export function applyZones<T extends Fix>(p: T, zones: PrivateZone[]): T | null {
  for (const z of zones) {
    if (metres(p, z) > z.radius) continue;
    if (z.action === 'skip') return null;
    // Capped so routes, stays and exports (which drop fixes vaguer than MAX_ACCURACY_M) still keep the visit.
    return { ...p, lat: z.lat, lon: z.lon, accuracy: Math.min(Math.max(p.accuracy ?? 0, z.radius), MAX_ACCURACY_M), speed: null };
  }
  return p;
}
