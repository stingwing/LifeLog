import type { LatLon } from '../../shared/geo.ts';
import type { Db } from './db.ts';

/**
 * Optional street addresses for unnamed stays, from OpenStreetMap's Nominatim service. Off unless GEOCODE=nominatim.
 * When on, it sends the position of an unnamed stay (rounded to ~100 m) to nominatim.openstreetmap.org.
 * Results are cached for good, and requests are kept to one a second (Nominatim's usage policy), in the
 * background: a stay shows its address the next time the day is loaded.
 */
export interface Geocoder {
  /** The cached address, or null while it's being looked up (or if there isn't one). */
  lookup(p: LatLon): string | null;
}

export function nominatim(store: Db, userAgent: string): Geocoder {
  const queue: LatLon[] = [];
  const queued = new Set<string>();
  let running = false;

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (queue.length) {
        const p = queue.shift()!;
        const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&lat=${p.lat.toFixed(3)}&lon=${p.lon.toFixed(3)}`;
        try {
          const res = await fetch(url, { headers: { 'User-Agent': userAgent, Accept: 'application/json' } });
          if (res.ok) {
            const j = (await res.json()) as { name?: string; address?: Record<string, string>; display_name?: string };
            store.cacheAddress(p, shortAddress(j));
          } else if (res.status === 429 || res.status >= 500) {
            // Busy or down: try again later, much more slowly.
            await new Promise((r) => setTimeout(r, 60_000));
          } else {
            store.cacheAddress(p, null);
          }
        } catch {
          // Offline: forget it for now; it's queued again next time the day is viewed.
        }
        queued.delete(key(p));
        await new Promise((r) => setTimeout(r, 1100));
      }
    } finally {
      running = false;
    }
  }

  return {
    lookup(p) {
      const cached = store.cachedAddress(p);
      if (cached !== undefined) return cached;
      const k = key(p);
      if (!queued.has(k) && queue.length < 200) {
        queued.add(k);
        queue.push({ lat: p.lat, lon: p.lon });
        void drain();
      }
      return null;
    },
  };
}

const key = (p: LatLon) => `${p.lat.toFixed(3)},${p.lon.toFixed(3)}`;

function shortAddress(j: { name?: string; address?: Record<string, string>; display_name?: string }): string | null {
  const a = j.address ?? {};
  const street = [a.house_number, a.road].filter(Boolean).join(' ');
  const area = a.suburb ?? a.neighbourhood ?? a.town ?? a.city ?? a.village;
  const parts = [j.name || null, street || null, area ?? null].filter((x, i, arr) => x && arr.indexOf(x) === i);
  return parts.length ? parts.join(', ') : (j.display_name ?? null);
}
