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

for (const file of args.flatMap(jsonFiles)) {
  let points;
  try {
    points = parseGoogleExport(JSON.parse(readFileSync(file, 'utf8')));
  } catch (e) {
    console.warn(`skip ${file}: ${(e as Error).message}`);
    continue;
  }
  const added = store.insertPoints(points, { device: 'google', source: 'google-import' });
  totalParsed += points.length;
  totalAdded += added;
  const range = points.length
    ? `${new Date(points[0].ts).toISOString().slice(0, 10)} → ${new Date(points.at(-1)!.ts).toISOString().slice(0, 10)}`
    : 'no points';
  console.log(`${file}: ${points.length} points (${added} new) ${range}`);
}

console.log(`\nDone. ${totalParsed} points read, ${totalAdded} added.`);
console.log(store.stats());
