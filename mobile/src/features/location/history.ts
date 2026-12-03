import { serverFetch } from '../../lib/server';
import { getSettings } from '../../lib/settings';
import { mergeFromServer, setKv, type HistoryPoint } from './queue';

const DAY = 86_400_000;
const CHUNK = 30 * DAY;

/** Fetches one time range from the server and adds anything the phone is missing. Returns points added. */
export async function downloadRange(from: number, to: number): Promise<number> {
  const s = await getSettings();
  const { res } = await serverFetch(s, `/api/points?from=${Math.floor(from)}&to=${Math.ceil(to)}`);
  return mergeFromServer((await res.json()) as HistoryPoint[]);
}

/**
 * Copies the server's whole history onto the phone, a month at a time.
 * Safe to run again: points the phone already has are skipped.
 */
export async function downloadAll(onProgress?: (done: number, total: number) => void): Promise<number> {
  const s = await getSettings();
  const { res } = await serverFetch(s, '/api/stats');
  const stats = (await res.json()) as { total: number; first: number | null; last: number | null };
  if (!stats.first || !stats.last) return 0;

  const start = stats.first;
  const end = stats.last + 1;
  const steps = Math.max(1, Math.ceil((end - start) / CHUNK));
  let added = 0;
  for (let i = 0; i < steps; i++) {
    const from = start + i * CHUNK;
    added += await downloadRange(from, Math.min(end, from + CHUNK));
    onProgress?.(i + 1, steps);
  }
  await setKv('lastHistoryDownload', String(Date.now()));
  return added;
}
