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

/** Called from the background task: only upload when worthwhile, to save battery. */
export async function syncIfDue() {
  const last = Number((await getKv('lastSyncAttempt')) ?? 0);
  const size = await queueSize();
  if (size >= 50 || (size > 0 && Date.now() - last > 10 * 60_000)) await syncNow();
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
