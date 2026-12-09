// Usage: npm run import-google -- <file-or-folder> [more...]
// Imports Google Timeline / Location History exports into the database.
// Safe to run more than once: duplicate points are skipped.
import { readFileSync, statSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { parseGoogleExport } from '../src/google.ts';

const args = process.argv.slice(2);
if (!args.length) {
  console.error('Usage: npm run import-google -- <file-or-folder> [more...]');
  process.exit(1);
}

function jsonFiles(p: string): string[] {
  if (statSync(p).isDirectory()) return readdirSync(p).flatMap((f) => jsonFiles(join(p, f)));
  return p.toLowerCase().endsWith('.json') ? [p] : [];
}

const store = openDb(process.env.DB_PATH ?? './data/locations.db');
let totalParsed = 0;
let totalAdded = 0;
let tripsParsed = 0;
let tripsAdded = 0;
const modes = new Map<string, number>();

for (const file of args.flatMap(jsonFiles)) {
  let parsed;
  try {
    parsed = parseGoogleExport(JSON.parse(readFileSync(file, 'utf8')));
  } catch (e) {
    console.warn(`skip ${file}: ${(e as Error).message}`);
    continue;
  }
  const { points, activities } = parsed;
  const defaults = { device: 'google', source: 'google-import' };
  const added = store.insertPoints(points, defaults);
  const addedTrips = store.insertActivities(activities, defaults);
  totalParsed += points.length;
  totalAdded += added;
  tripsParsed += activities.length;
  tripsAdded += addedTrips;
  for (const a of activities) modes.set(a.mode, (modes.get(a.mode) ?? 0) + 1);
  const range = points.length
    ? `${new Date(points[0].ts).toISOString().slice(0, 10)} → ${new Date(points.at(-1)!.ts).toISOString().slice(0, 10)}`
    : 'no points';
  const trips = activities.length ? `, ${activities.length} trips (${addedTrips} new)` : '';
  console.log(`${file}: ${points.length} points (${added} new)${trips} ${range}`);
}

console.log(`\nDone. ${totalParsed} points read, ${totalAdded} added.`);
console.log(`${tripsParsed} labelled trips read, ${tripsAdded} added.`);
if (modes.size) {
  const byMode = [...modes].sort((a, b) => b[1] - a[1]).map(([m, n]) => `${m} ${n}`);
  console.log(`Trips by mode: ${byMode.join(', ')}`);
}
console.log(store.stats());
