import { DEFAULT_PLACE_RADIUS } from '../../../../shared/places.ts';
import { segmentDay } from '../../../../shared/segments.ts';
import { summarise } from '../../../../shared/summary.ts';
import type { DayAnalysis } from './remote';
import { getPlaces, labelsBetween, pointsAround, visitsNear } from './store';

const HOUR = 3_600_000;

/**
 * The phone's own view of a day, from what's stored here. Same logic as the server (../shared), but without
 * railway/airport data or street addresses, so trains may show as driving until the server's answer arrives.
 */
export async function localDay(from: number, to: number, countVisits = true): Promise<DayAnalysis> {
  const [points, labels, places] = await Promise.all([
    pointsAround(from, to),
    labelsBetween(from - 12 * HOUR, to + 12 * HOUR),
    getPlaces(),
  ]);
  const segments = segmentDay(points, { labels, places, from, to, now: Date.now() });
  // Counting visits scans every point near each stay, so it's skipped for ranges of many days.
  for (const s of countVisits ? segments : []) {
    if (s.kind === 'stay' && !s.placeId) s.visits = (await visitsNear(s, DEFAULT_PLACE_RADIUS)).length;
  }
  return { segments, summary: summarise(segments) };
}
