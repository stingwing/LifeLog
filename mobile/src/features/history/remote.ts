import type { Place } from '../../../../shared/places.ts';
import type { Segment } from '../../../../shared/segments.ts';
import type { DaySummary } from '../../../../shared/summary.ts';
import type { Activity } from '../../../../shared/transport.ts';
import { serverFetch } from '../../lib/server';
import { getSettings } from '../../lib/settings';
import { getKv, setKv } from '../location/queue';
import { MOTION_HISTORY_MS, motionAvailable, readMotion } from '../motion';
import {
  markCorrectionSent,
  replaceLabels,
  replacePlaces,
  saveMotion,
  unsentCorrections,
  unsentPlaces,
} from './store';

export interface DayAnalysis {
  segments: Segment[];
  summary: DaySummary;
}

/** The server's view of a day: it also knows railways/airports, addresses, and every device's points. */
export async function serverDay(from: number, to: number): Promise<DayAnalysis> {
  const { res } = await serverFetch(await getSettings(), `/api/day?from=${from}&to=${to}`, {}, 10_000);
  return (await res.json()) as DayAnalysis;
}

/** Copies the server's mode labels (Google's, and corrections made on the website) for a range onto the phone. */
export async function pullLabels(from: number, to: number) {
  const { res } = await serverFetch(await getSettings(), `/api/activities?from=${from}&to=${to}`, {}, 10_000);
  await replaceLabels(from, to, (await res.json()) as Activity[]);
}

/** Sends places named here and fetches everyone's. */
export async function syncPlaces() {
  const s = await getSettings();
  const sentAt = Date.now();
  const { res } = await serverFetch(s, '/api/places', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ places: await unsentPlaces() }),
  });
  await replacePlaces((await res.json()) as Place[], sentAt);
}

/** Sends mode corrections made here. */
export async function pushCorrections() {
  const s = await getSettings();
  for (const c of await unsentCorrections()) {
    await serverFetch(s, '/api/activities/user', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ start: c.start, end: c.end, mode: c.mode }),
    });
    await markCorrectionSent(c);
  }
}

/** Reads new motion-sensor history (iOS keeps 7 days), keeps it here and sends it to the server. */
export async function syncMotion() {
  if (!motionAvailable()) return;
  const now = Date.now();
  const since = Math.max(Number((await getKv('motionReadTo')) ?? 0), now - MOTION_HISTORY_MS);
  const { list, openFrom } = await readMotion(since, now);
  await saveMotion(list);
  // The last reading may still be going on, so it isn't saved yet: read again from its start next time, so
  // each reading is stored once, with its real start and end.
  if (openFrom != null) await setKv('motionReadTo', String(openFrom));

  const pending = JSON.parse((await getKv('motionUnsent')) ?? '[]') as Activity[];
  const toSend = [...pending, ...list];
  if (!toSend.length) return;
  try {
    const s = await getSettings();
    await serverFetch(s, '/api/activities', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device: s.deviceName, activities: toSend }),
    });
    await setKv('motionUnsent', '[]');
  } catch (e) {
    // Keep the last couple of thousand for next time; the server ignores ones it already has.
    await setKv('motionUnsent', JSON.stringify(toSend.slice(-2000)));
    throw e;
  }
}

/**
 * Everything besides points: run after each upload. Problems are recorded, not thrown. Each step only makes a
 * request when it has something to send: places from elsewhere are fetched when the Timeline is opened, so a
 * background upload doesn't fetch them again.
 */
export async function syncExtras() {
  const problems: string[] = [];
  for (const [name, step] of [
    ['places', async () => ((await unsentPlaces()).length ? syncPlaces() : undefined)],
    ['corrections', pushCorrections],
    ['motion', syncMotion],
  ] as const) {
    try {
      await step();
    } catch (e) {
      problems.push(`${name}: ${(e as Error).message}`);
    }
  }
  await setKv('lastExtrasError', problems.join(' · '));
}
