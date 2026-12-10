import { serverFetch } from '../../lib/server';
import { getSettings } from '../../lib/settings';
import { syncExtras } from '../history/remote';
import { getKv, markUploadedUpTo, peek, queueSize, setKv } from './queue';

const BATCH = 500;
let running: Promise<SyncResult> | null = null;

export interface SyncResult {
  uploaded: number;
  remaining: number;
  error?: string;
}

/** Upload queued points in batches. Safe to call often; concurrent calls share one run. */
export function syncNow(): Promise<SyncResult> {
  running ??= doSync().finally(() => {
    running = null;
  });
  return running;
}

/** Background uploads happen about twice a day: every point is kept on the phone, so waiting loses nothing. */
export const SYNC_EVERY_MS = 12 * 3_600_000;
/** After a failed try (away from the server, no signal), wait this long before trying again. */
export const RETRY_AFTER_MS = 3_600_000;

/**
 * Called from the background task: only upload when due, to save battery. Every upload wakes the phone's radio
 * (and Tailscale) for a while, so a few large uploads cost far less than many small ones.
 */
export async function syncIfDue() {
  const now = Date.now();
  const lastOk = Number((await getKv('lastSyncOk')) ?? 0);
  const lastTry = Number((await getKv('lastSyncAttempt')) ?? 0);
  if (now - lastOk < SYNC_EVERY_MS || now - lastTry < RETRY_AFTER_MS) return;
  if ((await queueSize()) > 0) await syncNow();
}

/** Opening the app again within this long doesn't upload again. */
export const OPEN_SYNC_GAP_MS = 5 * 60_000;

/**
 * Called when the app comes to the front: the screen and radio are on anyway, so uploading now costs little,
 * and it keeps the server (and the Timeline's server view of today) up to date between the twice-daily uploads.
 */
export async function syncOnOpen() {
  if (Date.now() - Number((await getKv('lastSyncAttempt')) ?? 0) < OPEN_SYNC_GAP_MS) return;
  await syncNow();
}

async function doSync(): Promise<SyncResult> {
  await setKv('lastSyncAttempt', String(Date.now()));
  const settings = await getSettings();
  if ((!settings.serverUrl && !settings.lanUrl) || !settings.apiToken) {
    return record({ uploaded: 0, remaining: await queueSize(), error: 'Server not set up yet (Settings tab).' });
  }

  let uploaded = 0;
  try {
    for (;;) {
      const batch = await peek(BATCH);
      if (!batch.length) break;
      // Tries the Tailscale address and the home-network address; throws if neither accepts the batch.
      const { res } = await serverFetch(settings, '/api/points', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          device: settings.deviceName,
          points: batch.map(({ id: _id, ...p }) => p),
        }),
      });
      // Only stop sending these points once the server says it got every one of them.
      const reply = (await res.json().catch(() => null)) as { received?: number } | null;
      if (reply?.received !== batch.length) throw new Error('Server did not confirm the upload; will retry.');
      await markUploadedUpTo(batch[batch.length - 1].id);
      uploaded += batch.length;
      if (batch.length < BATCH) break;
    }
    await setKv('lastSyncOk', String(Date.now()));
    // Places, mode corrections and motion readings ride along; their problems never fail the point upload.
    await syncExtras();
    return record({ uploaded, remaining: await queueSize() });
  } catch (e) {
    return record({ uploaded, remaining: await queueSize(), error: (e as Error).message });
  }
}

async function record(r: SyncResult) {
  await setKv('lastSyncError', r.error ?? '');
  return r;
}
