import { getSettings } from '../../lib/settings';
import { getKv, peek, queueSize, removeUpTo, setKv } from './queue';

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
  const { serverUrl, apiToken, deviceName } = await getSettings();
  if (!serverUrl || !apiToken) {
    return record({ uploaded: 0, remaining: await queueSize(), error: 'Server not set up yet (Settings tab).' });
  }

  let uploaded = 0;
  try {
    for (;;) {
      const batch = await peek(BATCH);
      if (!batch.length) break;
      const res = await fetchWithTimeout(`${serverUrl}/api/points`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiToken}` },
        body: JSON.stringify({
          device: deviceName,
          points: batch.map(({ id: _id, ...p }) => p),
        }),
      });
      if (!res.ok) throw new Error(res.status === 401 ? 'Server rejected the API token.' : `Server error ${res.status}`);
      await removeUpTo(batch[batch.length - 1].id);
      uploaded += batch.length;
      if (batch.length < BATCH) break;
    }
    await setKv('lastSyncOk', String(Date.now()));
    return record({ uploaded, remaining: await queueSize() });
  } catch (e) {
    return record({ uploaded, remaining: await queueSize(), error: (e as Error).message });
  }
}

async function record(r: SyncResult) {
  await setKv('lastSyncError', r.error ?? '');
  return r;
}

async function fetchWithTimeout(url: string, init: RequestInit, ms = 20_000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (e) {
    throw new Error((e as Error).name === 'AbortError' ? 'Server did not respond (is Tailscale on?)' : (e as Error).message);
  } finally {
    clearTimeout(t);
  }
}
