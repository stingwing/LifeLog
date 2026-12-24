import { readNight } from '../../../../shared/sleep.ts';
import { fetchFrom, ServerError } from '../../lib/server';
import { cleanUrl, getSettings, type ServerSettings } from '../../lib/settings';
import { setKv } from '../location/queue';
import { recorder } from './index';
import { audioFile, finishUpload, localNights, readLog } from './store';

/** Why nothing was sent, or what stopped it. Empty when everything is on the server. */
export type UploadNote = string;

export interface UploadProgress {
  /** Recordings sent so far, out of all those of the night being sent. */
  done: number;
  total: number;
}

let running: Promise<UploadNote> | null = null;
const listeners = new Set<(p: UploadProgress | null) => void>();
const report = (p: UploadProgress | null) => listeners.forEach((f) => f(p));

/** Calls back as an upload goes on, and with null when it ends. Returns a function that stops listening. */
export function onUploadProgress(f: (p: UploadProgress | null) => void) {
  listeners.add(f);
  return () => void listeners.delete(f);
}

/**
 * Sends finished nights to the server: on Wi-Fi only (a night is about 230 MB), and only to the https
 * (Tailscale) address. Never throws. Safe to call often; concurrent calls share one run. If it's cut short, the
 * next run asks the server what it already has and sends the rest.
 */
export function uploadNights(): Promise<UploadNote> {
  running ??= run()
    .catch((e) => (e as Error).message || 'Upload failed.')
    .then(async (note) => {
      await setKv('lastSleepUploadNote', note).catch(() => {});
      return note;
    })
    .finally(() => {
      running = null;
      report(null);
    });
  return running;
}

async function run(): Promise<UploadNote> {
  if (!recorder) return '';
  const waiting = (await localNights()).filter((n) => !n.uploaded);
  if (!waiting.length) return '';
  const s = await getSettings();
  if (!s.apiToken || !httpsBase(s)) return 'Sleep recordings need the Tailscale (https) server address in Settings.';
  if (!(await recorder.onWifi())) return 'Waiting for Wi-Fi.';
  // Oldest first.
  for (const n of waiting.reverse()) await uploadNight(s, n.id);
  return '';
}

function httpsBase(s: ServerSettings): string | null {
  const base = cleanUrl(s.serverUrl);
  return /^https:\/\//i.test(base) ? base : null;
}

/** One request to the https address. Unlike serverFetch, it never falls back to the home-network address. */
export async function sleepFetch(s: ServerSettings, path: string, init: RequestInit = {}, ms = 15_000): Promise<Response> {
  const base = httpsBase(s);
  if (!base) throw new ServerError('Sleep recordings need the Tailscale (https) server address in Settings.');
  let res: Response;
  try {
    res = await fetchFrom(base, s, path, init, ms);
  } catch (e) {
    throw new Error(`Server not reachable over Tailscale: ${(e as Error).message}`);
  }
  if (res.ok) return res;
  if (res.status === 401) throw new ServerError('Server rejected the API token.');
  const isJson = (res.headers.get('content-type') ?? '').includes('application/json');
  const error = isJson ? ((await res.json().catch(() => null)) as { error?: string } | null)?.error : undefined;
  if (res.status === 404 && (!error || error.startsWith('unknown endpoint'))) {
    throw new ServerError("The server is older than this app (it doesn't have sleep recordings). Update and restart it.");
  }
  throw new ServerError(error ? `Server: ${error}` : `Server error ${res.status}`);
}

async function uploadNight(s: ServerSettings, id: string) {
  const log = await readLog(id);
  const night = log == null ? null : readNight(log);
  if (log == null || !night) return;
  const reply = await sleepFetch(s, `/api/sleep/${id}/log?device=${encodeURIComponent(s.deviceName)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/x-ndjson' },
    body: log,
  }, 60_000);
  const { audioHere } = (await reply.json()) as { audioHere?: number[] };
  if (!Array.isArray(audioHere)) throw new Error('Server did not confirm the upload; will retry.');

  const there = new Set(audioHere);
  const total = night.audio.length;
  const missing = new Set<number>(); // not on this phone any more
  report({ done: there.size, total });
  for (const seg of night.audio) {
    if (there.has(seg.n)) continue;
    const file = audioFile(id, seg.n);
    if (!file.exists) {
      missing.add(seg.n);
      continue;
    }
    // Checked each time: walking out of the door mid-upload shouldn't use mobile data for the rest.
    if (!(await recorder?.onWifi())) throw new Error('Waiting for Wi-Fi.');
    // The server only accepts a file that matches the hash the recorder wrote in the log.
    await sleepFetch(s, `/api/sleep/${id}/audio/${seg.n}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'audio/mp4' },
      body: await file.bytes(),
    }, 120_000);
    there.add(seg.n);
    report({ done: there.size, total });
  }

  // Ask again rather than trust our own count: only then is the phone's copy removed.
  const check = (await (await sleepFetch(s, `/api/sleep/${id}`)).json()) as { audioHere?: number[] };
  const have = new Set(check.audioHere ?? []);
  if (night.audio.some((a) => !have.has(a.n) && !missing.has(a.n))) throw new Error('Server did not confirm every recording; will retry.');
  await finishUpload(id);
}
