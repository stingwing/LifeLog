import { Directory, File } from 'expo-file-system';
import { isNightId, nightSummary, readNight, segmentFile, type Night, type NightSummary } from '../../../../shared/sleep.ts';
import { database } from '../location/queue';
import { recorder, recorderStatus } from './index';

/**
 * The nights on this phone. The recorder's files are the originals: one folder per night with its log (kept) and
 * audio (removed once the server has all of it). The table only remembers what the list needs, so the logs
 * aren't all read again each time.
 */
export interface LocalNight extends NightSummary {
  /** The server has the log and every recording. */
  uploaded: boolean;
}

let ready: Promise<unknown> | null = null;
async function db() {
  const d = await database();
  ready ??= d.execAsync(`
    CREATE TABLE IF NOT EXISTS sleep_nights (
      id TEXT PRIMARY KEY, start_ts INTEGER NOT NULL, summary TEXT NOT NULL, uploaded INTEGER NOT NULL DEFAULT 0
    );
  `);
  await ready;
  return d;
}

function folder(id: string) {
  if (!recorder || !isNightId(id)) throw new Error('No such night on this phone.');
  return new Directory(recorder.directory(), id);
}

/** The night's log as the recorder wrote it, or null if there isn't one here. */
export async function readLog(id: string): Promise<string | null> {
  if (!recorder) return null;
  const f = new File(folder(id), 'night.jsonl');
  return f.exists ? f.text() : null;
}

export async function localNight(id: string): Promise<Night | null> {
  const log = await readLog(id);
  return log == null ? null : readNight(log);
}

export function audioFile(id: string, n: number): File {
  return new File(folder(id), segmentFile(n));
}

/** Every finished night on this phone, newest first. Picks up nights that ended while the app wasn't looking. */
export async function localNights(): Promise<LocalNight[]> {
  if (!recorder) return [];
  const d = await db();
  const rows = await d.getAllAsync<{ id: string; summary: string; uploaded: number }>('SELECT id, summary, uploaded FROM sleep_nights', []);
  const nights = new Map(rows.map((r) => [r.id, { ...(JSON.parse(r.summary) as NightSummary), uploaded: r.uploaded === 1 }]));
  const root = new Directory(recorder.directory());
  const current = recorderStatus().id;
  for (const item of root.exists ? root.list() : []) {
    const id = item.name;
    if (!(item instanceof Directory) || !isNightId(id) || id === current || nights.has(id)) continue;
    const night = await localNight(id);
    if (!night) continue;
    const summary = nightSummary(night);
    await d.runAsync('INSERT OR IGNORE INTO sleep_nights (id, start_ts, summary) VALUES (?, ?, ?)', [id, Math.round(night.start), JSON.stringify(summary)]);
    nights.set(id, { ...summary, uploaded: false });
  }
  return [...nights.values()].sort((a, b) => b.start - a.start);
}

/** The server has everything from this night: remember that, and free the space its audio takes here. */
export async function finishUpload(id: string) {
  const d = await db();
  await d.runAsync('UPDATE sleep_nights SET uploaded = 1 WHERE id = ?', [id]);
  for (const item of folder(id).list()) {
    if (item instanceof File && item.name.endsWith('.m4a')) item.delete();
  }
}
