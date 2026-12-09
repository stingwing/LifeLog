// Run with: npm test (in server/). Uses Node's built-in test runner.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Fix } from './geo.ts';
import { applyZones } from './privacy.ts';
import { cleanRoute } from './route.ts';
import { segmentDay, type Stay, type Trip } from './segments.ts';
import { summarise } from './summary.ts';
import { buildTransitIndex } from './transit.ts';
import { detectLegs, modeFor } from './transport.ts';

const HOME = { lat: -27.47, lon: 153.02 };
const MIN = 60_000;

/** A made-up commute: 2 h at home, 12 min walk, 21 min train, 6 min walk, 8 h at work (phone quiet), 30 min drive. */
function commute() {
  const pts: Fix[] = [];
  let t = Date.UTC(2025, 0, 6, 20);
  let { lat, lon } = HOME;
  const jitter = (k: number) => ((k * 7919) % 13) * 1e-6; // repeatable wobble of a metre or so
  const add = (accuracy = 10, speed: number | null = null) => pts.push({ ts: t, lat: lat + jitter(pts.length), lon: lon + jitter(pts.length + 3), accuracy, speed });
  for (let k = 0; k < 4; k++) { add(); t += 30 * MIN; }
  for (let k = 0; k < 24; k++) { lat += 0.009 / 24; t += 30_000; add(10, 1.4); }
  const railStart = { lat, lon };
  for (let k = 0; k < 42; k++) { lon += 0.25 / 42; t += 30_000; add(15, 20); }
  const railEnd = { lat, lon };
  for (let k = 0; k < 12; k++) { lat -= 0.004 / 12; t += 30_000; add(10, 1.3); }
  add(); t += 4 * 60 * MIN; add(); t += 4 * 60 * MIN; add();
  for (let k = 0; k < 60; k++) { lon -= 0.25 / 60; lat -= 0.005 / 60; t += 30_000; add(8, k % 10 < 2 ? 0 : 15); }
  lat = HOME.lat; lon = HOME.lon; add();
  return { pts, railStart, railEnd };
}

test('a commute becomes stays and trips with legs', () => {
  const { pts } = commute();
  const now = pts[pts.length - 1].ts + 60 * MIN;
  const segs = segmentDay(pts, { now, places: [{ id: 'h', name: 'Home', ...HOME, radius: 120, updated: 0 }] });
  assert.deepEqual(segs.map((s) => s.kind), ['stay', 'trip', 'stay', 'trip', 'stay']);
  const [home, toWork, work, toHome] = segs as [Stay, Trip, Stay, Trip];
  assert.equal(home.placeName, 'Home');
  assert.ok(work.end - work.start > 7 * 60 * MIN, 'work stay covers the quiet 8 hours');
  assert.deepEqual(toWork.legs.map((l) => l.mode), ['walking', 'driving', 'walking'], 'train looks like driving without rail data');
  assert.deepEqual(toHome.legs.map((l) => l.mode), ['driving']);
});

test('railway data turns the fast middle leg into a train', () => {
  const { pts, railStart, railEnd } = commute();
  const transit = buildTransitIndex({ rail: [[[railStart.lat, railStart.lon], [railEnd.lat, railEnd.lon]]], airports: [] });
  const trip = segmentDay(pts, { transit }).find((s): s is Trip => s.kind === 'trip')!;
  assert.deepEqual(trip.legs.map((l) => [l.mode, l.source]), [['walking', 'speed'], ['train', 'map'], ['walking', 'speed']]);
});

test('your correction beats Google, which beats the motion sensors, which beat speed', () => {
  const { pts } = commute();
  const trip = segmentDay(pts).find((s): s is Trip => s.kind === 'trip')!;
  const leg = trip.legs[1];
  const label = (source: string, mode: string) => ({ start: leg.start, end: leg.end, mode: modeFor(mode), rawType: mode, source });
  const modeWith = (labels: ReturnType<typeof label>[]) => segmentDay(pts, { labels }).find((s): s is Trip => s.kind === 'trip')!.legs[1].mode;
  assert.equal(modeWith([label('phone-motion', 'cycling')]), 'cycling');
  assert.equal(modeWith([label('phone-motion', 'cycling'), label('google-import', 'IN_BUS')]), 'bus');
  assert.equal(modeWith([label('google-import', 'IN_BUS'), label('user', 'ferry')]), 'ferry');
});

test('motion sensors saying "vehicle" do not overrule a train found on the map', () => {
  const { pts, railStart, railEnd } = commute();
  const transit = buildTransitIndex({ rail: [[[railStart.lat, railStart.lon], [railEnd.lat, railEnd.lon]]], airports: [] });
  const leg = segmentDay(pts, { transit }).find((s): s is Trip => s.kind === 'trip')!.legs[1];
  const labels = [{ start: leg.start, end: leg.end, mode: modeFor('automotive'), rawType: 'automotive', source: 'phone-motion' }];
  assert.equal(segmentDay(pts, { transit, labels }).find((s): s is Trip => s.kind === 'trip')!.legs[1].mode, 'train');
});

test('a day range clips stays that cross midnight', () => {
  const { pts } = commute();
  const from = pts[0].ts + 30 * MIN;
  const segs = segmentDay(pts, { from, to: from + 86_400_000 });
  assert.equal(segs[0].start, from);
});

test('summary adds up distance by mode and time at places', () => {
  const { pts } = commute();
  const sum = summarise(segmentDay(pts));
  assert.ok(sum.distance > 45_000 && sum.distance < 60_000, `distance ${sum.distance}`);
  assert.deepEqual(sum.byMode.map((m) => m.mode).sort(), ['driving', 'walking']);
  assert.ok(sum.places[0].ms > 7 * 60 * MIN);
});

test('cleanRoute drops vague fixes, repeats and out-and-back spikes', () => {
  const t = 1_700_000_000_000;
  const p = (ts: number, lat: number, accuracy = 10) => ({ ts, lat, lon: 153, accuracy });
  const out = cleanRoute([p(t, -27), p(t, -27.0001), p(t + 10_000, -27.0001), p(t + 15_000, -26.95), p(t + 20_000, -27.0002), p(t + 30_000, -27.0003, 900)]);
  assert.deepEqual(out.map((x) => x.ts), [t, t + 10_000, t + 20_000]);
});

test('private zones blur or drop points inside them', () => {
  const zones = [
    { id: 'a', name: 'Home', ...HOME, radius: 150, action: 'blur' as const },
    { id: 'b', name: 'Clinic', lat: -27.5, lon: 153.1, radius: 150, action: 'skip' as const },
  ];
  const near = applyZones({ ts: 1, lat: HOME.lat + 0.0005, lon: HOME.lon, accuracy: 5, speed: 1 }, zones);
  assert.deepEqual([near?.lat, near?.lon, near?.accuracy, near?.speed], [HOME.lat, HOME.lon, 150, null]);
  assert.equal(applyZones({ ts: 1, lat: -27.5, lon: 153.1 }, zones), null);
  const away = { ts: 1, lat: -27.6, lon: 153.2 };
  assert.equal(applyZones(away, zones), away);
});

test('a flight between two airports is a flight', () => {
  const t = 1_700_000_000_000;
  const legs = detectLegs(
    [{ ts: t, lat: -27.38, lon: 153.12 }, { ts: t + 2 * 60 * MIN, lat: -33.94, lon: 151.17 }],
    [],
    buildTransitIndex({ rail: [], airports: [{ lat: -27.38, lon: 153.12, name: 'BNE' }, { lat: -33.94, lon: 151.17, name: 'SYD' }] }),
  );
  assert.deepEqual(legs.map((l) => l.mode), ['flight']);
});

test('without "now", the last arrival with nothing after it is not a stay yet', () => {
  const { pts } = commute();
  assert.equal(segmentDay(pts).at(-1)?.kind, 'trip');
});
