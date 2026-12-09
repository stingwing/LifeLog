import { requireOptionalNativeModule } from 'expo';
import { modeFor, type Activity } from '../../../../shared/transport.ts';

/**
 * The phone's own movement detection (iPhone: Core Motion). It tells walking, running, cycling and being in a
 * vehicle apart using the motion sensors, cheaply and in the background, and iOS keeps the last 7 days, so
 * the app only has to ask now and then. Native code: modules/motion-activity. Not available on Android
 * (or in Expo Go): everything here then quietly does nothing.
 */
interface NativeMotion {
  isAvailable(): boolean;
  /** 'notDetermined' | 'restricted' | 'denied' | 'authorized' */
  authorizationStatus(): string;
  /** Activity changes between two times (epoch ms). Asking the first time shows the Motion & Fitness prompt. */
  query(from: number, to: number): Promise<{ start: number; type: string; confidence: number }[]>;
}

const native = requireOptionalNativeModule<NativeMotion>('MotionActivity');

export function motionAvailable(): boolean {
  try {
    return !!native?.isAvailable();
  } catch {
    return false;
  }
}

export function motionPermission(): string {
  try {
    return native?.authorizationStatus() ?? 'unavailable';
  } catch {
    return 'unavailable';
  }
}

/**
 * Whether the motion sensors say you're walking, running or cycling right now (the latest reading from the
 * last 5 minutes, with at least medium confidence). False if motion detection isn't available or allowed.
 */
export async function onFootOrBike(): Promise<boolean> {
  if (!native || !motionAvailable() || motionPermission() !== 'authorized') return false;
  const now = Date.now();
  const raw = await native.query(now - 5 * 60_000, now);
  const latest = [...raw].reverse().find((r) => r.type !== 'unknown');
  return !!latest && latest.confidence >= 1 && ['walking', 'running', 'cycling'].includes(latest.type);
}

/** iOS keeps 7 days; ask for a little less so the start isn't cut off. */
export const MOTION_HISTORY_MS = 6.9 * 86_400_000;

/**
 * Motion readings as activities: each reading lasts until the next one. Stationary and unknown stretches are
 * dropped, and back-to-back readings of the same kind are joined. The last reading may still be going on, so
 * it is left out; `openFrom` is its start, where the next read should begin (null if there were no readings).
 */
export async function readMotion(from: number, to: number): Promise<{ list: Activity[]; openFrom: number | null }> {
  if (!native || !motionAvailable()) return { list: [], openFrom: null };
  const raw = await native.query(from, to);
  const out: Activity[] = [];
  for (let i = 0; i + 1 < raw.length; i++) {
    const r = raw[i];
    const end = raw[i + 1].start;
    if (end <= r.start || r.type === 'stationary' || r.type === 'unknown') continue;
    const last = out[out.length - 1];
    if (last && last.rawType === r.type && r.start - last.end < 60_000) {
      last.end = end;
      continue;
    }
    out.push({
      start: r.start,
      end,
      mode: modeFor(r.type === 'automotive' ? 'AUTOMOTIVE' : r.type),
      rawType: r.type,
      confidence: [0.4, 0.7, 0.9][r.confidence] ?? 0.4,
      source: 'phone-motion',
    });
  }
  // Very short blips (a few seconds of "running" while hurrying) don't help.
  return { list: out.filter((a) => a.end - a.start >= 30_000), openFrom: raw.length ? raw[raw.length - 1].start : null };
}
