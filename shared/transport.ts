import { median, metres, pathLength, quantile, type Fix } from './geo.ts';
import type { TransitIndex } from './transit.ts';

/** How you were moving during a trip. `other` = a known activity that isn't travel (skiing, kayaking…). */
export type TransportMode =
  | 'walking'
  | 'running'
  | 'cycling'
  | 'driving'
  | 'motorcycle'
  | 'bus'
  | 'train'
  | 'ferry'
  | 'flight'
  | 'other'
  | 'unknown';

export const MODES: TransportMode[] = [
  'walking', 'running', 'cycling', 'driving', 'motorcycle', 'bus', 'train', 'ferry', 'flight', 'other', 'unknown',
];

export const MODE_LABEL: Record<TransportMode, string> = {
  walking: 'Walk',
  running: 'Run',
  cycling: 'Bike',
  driving: 'Drive',
  motorcycle: 'Motorbike',
  bus: 'Bus',
  train: 'Train',
  ferry: 'Ferry',
  flight: 'Flight',
  other: 'Other',
  unknown: 'Moving',
};

export const MODE_ICON: Record<TransportMode, string> = {
  walking: '🚶',
  running: '🏃',
  cycling: '🚲',
  driving: '🚗',
  motorcycle: '🏍️',
  bus: '🚌',
  train: '🚆',
  ferry: '⛴️',
  flight: '✈️',
  other: '•',
  unknown: '➜',
};

/** Route colours, readable on both light and dark maps. */
export const MODE_COLOUR: Record<TransportMode, string> = {
  walking: '#30b158',
  running: '#c2410c',
  cycling: '#0d9488',
  driving: '#0a84ff',
  motorcycle: '#4f46e5',
  bus: '#d97706',
  train: '#9333ea',
  ferry: '#0891b2',
  flight: '#e11d48',
  other: '#6b7280',
  unknown: '#6b7280',
};

/**
 * A labelled stretch of time: from Google's history, the phone's motion sensors, or a correction you made.
 * Labels from these sources beat guessing from speed.
 */
export interface Activity {
  start: number; // epoch ms
  end: number; // epoch ms
  mode: TransportMode;
  rawType: string; // the label as the source gave it, e.g. IN_PASSENGER_VEHICLE
  confidence?: number | null; // 0..1
  distance?: number | null; // metres
  source?: string; // 'user' | 'google-import' | 'phone-motion'
  device?: string;
}

/** Where a leg's mode came from, best first. */
export type ModeSource = 'user' | 'google' | 'map' | 'motion' | 'speed';

/** One part of a trip done one way, e.g. walk 8 min → train 25 min → walk 5 min. */
export interface Leg {
  start: number;
  end: number;
  distance: number; // metres
  mode: TransportMode;
  confidence: number; // 0..1
  source: ModeSource;
  medianSpeed: number; // m/s
  topSpeed: number; // m/s (85th percentile, so GPS glitches don't count)
}

const GOOGLE_MODES: Record<string, TransportMode> = {
  WALKING: 'walking',
  WALKING_NORDIC: 'walking',
  ON_FOOT: 'walking',
  HIKING: 'walking',
  RUNNING: 'running',
  CYCLING: 'cycling',
  ON_BICYCLE: 'cycling',
  IN_PASSENGER_VEHICLE: 'driving',
  IN_VEHICLE: 'driving',
  IN_ROAD_VEHICLE: 'driving',
  IN_CAR: 'driving',
  DRIVING: 'driving',
  IN_TAXI: 'driving',
  AUTOMOTIVE: 'driving',
  MOTORCYCLING: 'motorcycle',
  IN_BUS: 'bus',
  IN_TRAIN: 'train',
  IN_RAIL_VEHICLE: 'train',
  IN_SUBWAY: 'train',
  IN_TRAM: 'train',
  IN_FUNICULAR: 'train',
  IN_FERRY: 'ferry',
  SAILING: 'ferry',
  FLYING: 'flight',
  IN_CABLECAR: 'other',
  IN_GONDOLA_LIFT: 'other',
  SKIING: 'other',
  SNOWBOARDING: 'other',
  KAYAKING: 'other',
  ROWING: 'other',
  SURFING: 'other',
  HORSEBACK_RIDING: 'other',
  STILL: 'other',
  STATIONARY: 'other',
  UNKNOWN_ACTIVITY_TYPE: 'unknown',
};

/** Normalises labels ("IN_PASSENGER_VEHICLE", iPhone's "in passenger vehicle") to one spelling. */
export function normaliseType(raw: string): string {
  return raw.trim().toUpperCase().replace(/[\s-]+/g, '_');
}

/** Maps a Google (or motion-sensor) label to our modes. */
export function modeFor(raw: string): TransportMode {
  if ((MODES as string[]).includes(raw)) return raw as TransportMode;
  return GOOGLE_MODES[normaliseType(raw)] ?? 'unknown';
}

const WALK_MAX = 2.2; // m/s, ~8 km/h
const BIKE_MAX = 8.5; // m/s, ~30 km/h
const AIR_MIN = 50; // m/s, ~180 km/h
const MIN_LEG_MS = 2 * 60_000;

type SpeedClass = 0 | 1 | 2 | 3; // foot, bike-ish, vehicle, air
const speedClass = (v: number): SpeedClass => (v < WALK_MAX ? 0 : v < BIKE_MAX ? 1 : v < AIR_MIN ? 2 : 3);

/** Speed at each point: the phone's own reading when it's trustworthy, otherwise worked out from the previous point. */
function speeds(points: Fix[]): number[] {
  const out = points.map((p, i) => {
    if (p.speed != null && p.speed >= 0 && (p.accuracy == null || p.accuracy <= 100)) return p.speed;
    const prev = points[i - 1];
    if (!prev) return NaN;
    const dt = (p.ts - prev.ts) / 1000;
    return dt > 0 ? metres(prev, p) / dt : NaN;
  });
  if (out.length > 1 && Number.isNaN(out[0])) out[0] = out[1];
  return out.map((v) => (Number.isNaN(v) ? 0 : v));
}

/**
 * Splits a trip into legs and works out how each was travelled.
 * `points` are the trip's points, including the last point of the stay before and the first of the stay after.
 */
export function detectLegs(points: Fix[], labels: Activity[] = [], transit?: TransitIndex | null): Leg[] {
  if (points.length < 2) return [];
  const v = speeds(points);

  // Speed class per point, smoothed by a majority vote over the minute either side.
  const raw = v.map(speedClass);
  const cls = raw.map((_, i) => {
    const votes = [0, 0, 0, 0];
    for (let k = i; k >= 0 && points[i].ts - points[k].ts <= 60_000; k--) votes[raw[k]]++;
    for (let k = i + 1; k < points.length && points[k].ts - points[i].ts <= 60_000; k++) votes[raw[k]]++;
    return votes.indexOf(Math.max(...votes)) as SpeedClass;
  });

  // Runs of the same class; runs shorter than 2 minutes are folded into a neighbour.
  let runs: { from: number; to: number; cls: SpeedClass }[] = [];
  for (let i = 0; i < points.length; i++) {
    const last = runs[runs.length - 1];
    if (last && last.cls === cls[i]) last.to = i;
    else runs.push({ from: i, to: i, cls: cls[i] });
  }
  const dur = (r: { from: number; to: number }) =>
    points[Math.min(r.to + 1, points.length - 1)].ts - points[r.from].ts;
  for (let changed = true; changed && runs.length > 1; ) {
    changed = false;
    let shortest = -1;
    for (let i = 0; i < runs.length; i++) {
      if (dur(runs[i]) < MIN_LEG_MS && (shortest < 0 || dur(runs[i]) < dur(runs[shortest]))) shortest = i;
    }
    if (shortest >= 0) {
      const r = runs[shortest];
      const into = shortest === 0 ? 1 : shortest === runs.length - 1 ? shortest - 1
        : dur(runs[shortest - 1]) >= dur(runs[shortest + 1]) ? shortest - 1 : shortest + 1;
      runs[into].from = Math.min(runs[into].from, r.from);
      runs[into].to = Math.max(runs[into].to, r.to);
      runs.splice(shortest, 1);
      changed = true;
    }
  }
  // Neighbours may now share a class.
  runs = runs.reduce<typeof runs>((acc, r) => {
    const last = acc[acc.length - 1];
    if (last && last.cls === r.cls) last.to = r.to;
    else acc.push({ ...r });
    return acc;
  }, []);

  const legs = runs.map((r, idx) => {
    // Each leg runs up to the first point of the next leg, so the legs join up with no gaps.
    const end = idx === runs.length - 1 ? r.to : runs[idx + 1].from;
    const pts = points.slice(r.from, end + 1);
    const vs = v.slice(r.from + 1, end + 1);
    const distance = pathLength(pts);
    const start = pts[0].ts;
    const finish = pts[pts.length - 1].ts;
    const avg = finish > start ? distance / ((finish - start) / 1000) : 0;
    const med = vs.length >= 3 ? median(vs) : avg;
    const top = vs.length >= 3 ? quantile(vs, 0.85) : avg;
    const guess = bySpeed(med, top, avg, distance);
    const leg: Leg = { start, end: finish, distance, medianSpeed: med, topSpeed: top, ...guess, source: 'speed' };
    const byMap = transit ? fromMap(pts, med, distance, transit) : null;
    if (byMap) Object.assign(leg, byMap, { source: 'map' });
    applyLabels(leg, labels, !!byMap);
    return leg;
  });

  // A leg whose speed comes only from a gap in recording (the phone lost track for a few minutes) says nothing
  // about how you travelled: if the legs either side agree, it's more of the same, e.g. a drive, not a walk.
  for (let k = 1; k < legs.length - 1; k++) {
    const l = legs[k];
    const [before, after] = [legs[k - 1], legs[k + 1]];
    if (l.source !== 'speed' || before.mode !== after.mode) continue;
    let gap = 0;
    for (let i = 1; i < points.length; i++) {
      if (points[i].ts > l.start && points[i - 1].ts < l.end) gap = Math.max(gap, Math.min(points[i].ts, l.end) - Math.max(points[i - 1].ts, l.start));
    }
    if (gap >= 0.75 * (l.end - l.start)) Object.assign(l, { mode: before.mode, confidence: Math.min(before.confidence, after.confidence), source: before.source });
  }

  // Legs that ended up with the same mode are one leg.
  return legs.reduce<Leg[]>((acc, l) => {
    const last = acc[acc.length - 1];
    if (last && last.mode === l.mode) {
      last.end = l.end;
      last.distance += l.distance;
      last.topSpeed = Math.max(last.topSpeed, l.topSpeed);
      last.confidence = Math.min(last.confidence, l.confidence);
    } else acc.push(l);
    return acc;
  }, []);
}

function bySpeed(med: number, top: number, avg: number, distance: number): { mode: TransportMode; confidence: number } {
  if (top > 55 || (distance > 80_000 && avg > 40)) return { mode: 'flight', confidence: 0.6 };
  if (top > BIKE_MAX || med > 6.5) {
    // Sustained speeds well over the open-road limit are much more likely a train.
    return top > 38 ? { mode: 'train', confidence: 0.35 } : { mode: 'driving', confidence: 0.55 };
  }
  if (med >= WALK_MAX) return med <= 3.4 && top <= 4.5 ? { mode: 'running', confidence: 0.4 } : { mode: 'cycling', confidence: 0.5 };
  return { mode: 'walking', confidence: 0.6 };
}

function fromMap(pts: Fix[], med: number, distance: number, t: TransitIndex) {
  const a = t.airportNear(pts[0]);
  const b = t.airportNear(pts[pts.length - 1]);
  if (a && b && a !== b && distance > 50_000) return { mode: 'flight' as const, confidence: 0.9 };
  if (med > 5 && pts.length >= 4 && t.railShare(pts) >= 0.6) return { mode: 'train' as const, confidence: 0.8 };
  return null;
}

const SOURCE_RANK: Record<string, number> = { user: 3, 'google-import': 2, 'phone-motion': 1 };

/** The label covering most of this stretch of time (at least half of it), best source first. */
export function bestLabel(start: number, end: number, labels: Activity[]): Activity | null {
  let best: Activity | null = null;
  let bestScore = 0;
  const span = Math.max(1, end - start);
  for (const a of labels) {
    const overlap = Math.min(end, a.end) - Math.max(start, a.start);
    const covers = end === start ? a.start <= start && a.end >= start : overlap / span >= 0.5;
    if (!covers || a.mode === 'unknown') continue;
    const score = (SOURCE_RANK[a.source ?? ''] ?? 0) * 10 + overlap / span;
    if (score > bestScore) {
      bestScore = score;
      best = a;
    }
  }
  return best;
}

function applyLabels(leg: Leg, labels: Activity[], mapMatched: boolean) {
  const l = bestLabel(leg.start, leg.end, labels.filter((a) => a.source !== 'phone-motion'));
  if (l) {
    leg.mode = l.mode;
    leg.confidence = l.source === 'user' ? 1 : Math.max(0.7, l.confidence ?? 0.7);
    leg.source = l.source === 'user' ? 'user' : 'google';
    return;
  }
  // The phone's motion sensors are good at walking/running/cycling vs. vehicle, but can't tell car from train.
  const m = bestLabel(leg.start, leg.end, labels.filter((a) => a.source === 'phone-motion' && a.mode !== 'other'));
  if (!m) return;
  if (m.mode === 'driving') {
    if (mapMatched) return;
    if (leg.mode === 'train' || leg.mode === 'flight' || leg.mode === 'bus' || leg.mode === 'motorcycle') return;
  }
  leg.mode = m.mode;
  leg.confidence = Math.max(leg.confidence, m.confidence ?? 0.7);
  leg.source = 'motion';
}
