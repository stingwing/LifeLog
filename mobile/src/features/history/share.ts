import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { toGpx, toKml } from '../../../../shared/export.ts';
import { database } from '../location/queue';

/** Opens the share sheet (Save to Files, AirDrop, Mail…) for a text file. */
async function shareText(name: string, text: string, mimeType: string, uti: string) {
  const file = new File(Paths.cache, name);
  if (file.exists) file.delete();
  file.create();
  await file.write(text);
  await Sharing.shareAsync(file.uri, { mimeType, UTI: uti, dialogTitle: name });
}

/** Shares a time range of this phone's points as GPX or KML. Returns the number of points (0 = nothing shared). */
export async function shareTrack(from: number, to: number, format: 'gpx' | 'kml', label: string): Promise<number> {
  const d = await database();
  const points = await d.getAllAsync<{ ts: number; lat: number; lon: number; altitude: number | null }>(
    'SELECT ts, lat, lon, altitude FROM location_queue WHERE ts >= ? AND ts < ? AND (accuracy IS NULL OR accuracy <= 250) GROUP BY ts ORDER BY ts',
    [from, to],
  );
  if (!points.length) return 0;
  const name = `lifelog-${label}.${format}`;
  if (format === 'gpx') await shareText(name, toGpx(points, `LifeLog ${label}`), 'application/gpx+xml', 'com.topografix.gpx');
  else await shareText(name, toKml(points, `LifeLog ${label}`), 'application/vnd.google-earth.kml+xml', 'com.google.earth.kml');
  return points.length;
}

/**
 * A complete copy of the phone's database (every point, places, labels, zones), to save to Files or iCloud Drive.
 * Made with VACUUM INTO, so it's consistent even while recording continues.
 */
export async function shareDatabaseBackup() {
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const file = new File(Paths.cache, `lifelog-phone-${stamp}.db`);
  if (file.exists) file.delete();
  const path = decodeURIComponent(file.uri.replace(/^file:\/\//, ''));
  const d = await database();
  await d.runAsync('VACUUM INTO ?', [path]);
  await Sharing.shareAsync(file.uri, { mimeType: 'application/vnd.sqlite3', UTI: 'public.database', dialogTitle: 'LifeLog backup' });
}
