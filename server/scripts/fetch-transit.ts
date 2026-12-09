// Usage: npm run fetch-transit [-- south,west,north,east]
// Downloads railway lines (train, metro, tram) and airports for an area from OpenStreetMap's Overpass API and
// saves them to data/transit.json. The server then uses them to tell trains and flights apart from driving.
// With no area given, it uses the area covering your last 90 days of points (if that's under ~400 km across).
// This sends only the area's corners to overpass-api.de, nothing else. Run it again when you travel somewhere new;
// each run replaces the file.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openDb } from '../src/db.ts';

const dbPath = process.env.DB_PATH ?? './data/locations.db';
const out = process.env.TRANSIT_PATH ?? join(dirname(dbPath), 'transit.json');

function areaFromData(): [number, number, number, number] {
  const store = openDb(dbPath);
  const since = Date.now() - 90 * 86_400_000;
  const row = store.db
    .prepare(
      `SELECT min(lat) s, min(lon) w, max(lat) n, max(lon) e FROM points
       WHERE ts >= ? AND (accuracy IS NULL OR accuracy <= 250)`,
    )
    .get(since) as { s: number | null; w: number | null; n: number | null; e: number | null };
  if (row.s == null || row.w == null || row.n == null || row.e == null) {
    console.error('No points from the last 90 days. Give the area: npm run fetch-transit -- south,west,north,east');
    process.exit(1);
  }
  if (row.n - row.s > 4 || row.e - row.w > 4) {
    console.error(
      `Your last 90 days cover a big area (${row.s.toFixed(2)},${row.w.toFixed(2)} to ${row.n.toFixed(2)},${row.e.toFixed(2)}).\n` +
        'Give a smaller one, e.g. around your city: npm run fetch-transit -- -27.8,152.7,-27.2,153.4',
    );
    process.exit(1);
  }
  const pad = 0.1;
  return [row.s - pad, row.w - pad, row.n + pad, row.e + pad];
}

const arg = process.argv[2];
const bbox = arg ? (arg.split(',').map(Number) as [number, number, number, number]) : areaFromData();
if (bbox.length !== 4 || bbox.some((v) => !Number.isFinite(v))) {
  console.error('Area must be south,west,north,east in degrees, e.g. -27.8,152.7,-27.2,153.4');
  process.exit(1);
}
const b = bbox.join(',');
console.log(`Downloading railways and airports for ${b} …`);

const query = `
[out:json][timeout:180];
(
  way["railway"~"^(rail|light_rail|subway|tram|monorail|narrow_gauge)$"](${b});
);
out geom;
(
  nwr["aeroway"="aerodrome"]["iata"](${b});
);
out center tags;
`;

const res = await fetch('https://overpass-api.de/api/interpreter', {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'LifeLog self-hosted location diary' },
  body: 'data=' + encodeURIComponent(query),
});
if (!res.ok) {
  console.error(`Overpass said ${res.status} ${res.statusText}. It may be busy: try again in a few minutes.`);
  process.exit(1);
}
const json = (await res.json()) as { elements: any[] };

const rail: [number, number][][] = [];
const airports: { lat: number; lon: number; name: string }[] = [];
for (const el of json.elements) {
  if (el.type === 'way' && Array.isArray(el.geometry) && el.tags?.railway) {
    rail.push(el.geometry.map((g: { lat: number; lon: number }) => [round(g.lat), round(g.lon)]));
  } else if (el.tags?.aeroway === 'aerodrome') {
    const lat = el.lat ?? el.center?.lat;
    const lon = el.lon ?? el.center?.lon;
    if (Number.isFinite(lat) && Number.isFinite(lon)) airports.push({ lat, lon, name: el.tags.name ?? el.tags.iata });
  }
}

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({ area: bbox, fetched: Date.now(), rail, airports }));
console.log(`Saved ${rail.length} railway lines and ${airports.length} airports to ${out}.`);
console.log('The server picks it up automatically.');

function round(v: number) {
  return Math.round(v * 1e5) / 1e5;
}
