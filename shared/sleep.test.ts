// Run with: npm test (in server/).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clipFor, isNightId, nightSummary, readNight } from './sleep.ts';

const T0 = Date.UTC(2026, 0, 5, 12, 30);
const ID = `${T0}-0a1b2c3d`;
const S = 1000;
const MIN = 60 * S;
const SHA = 'ab'.repeat(32);

type Line = Record<string, unknown>;
const text = (lines: Line[]) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
const startLine: Line = { k: 'start', ts: T0, id: ID, room: 'Spare room', v: 1 };
/** Loudness from `from` to `to` (ms after the start), in 10-second lines like the phone writes. */
function lvl(from: number, to: number, db: (at: number) => number): Line[] {
  const out: Line[] = [];
  for (let t = from; t < to; t += 10 * S) {
    out.push({ k: 'lvl', ts: T0 + t, db: Array.from({ length: Math.min(10, (to - t) / S) }, (_, i) => db(t + i * S)) });
  }
  return out;
}
/** Classifier windows: 3 s long, every 1.5 s. */
function det(from: number, to: number, c: Record<string, number>): Line[] {
  const out: Line[] = [];
  for (let t = from; t + 3 * S <= to; t += 1.5 * S) out.push({ k: 'det', ts: T0 + t, ms: 3 * S, c });
  return out;
}
const night = (lines: Line[]) => {
  const n = readNight(text(lines));
  assert.ok(n);
  return n;
};
const at = (e: { start: number; end: number }) => [(e.start - T0) / S, (e.end - T0) / S];

test('a finished night: times, room, totals', () => {
  const n = night([startLine, ...lvl(0, 10 * MIN, () => -60), ...det(2 * MIN, 4 * MIN, { snoring: 80 }), { k: 'end', ts: T0 + 10 * MIN }]);
  assert.equal(n.id, ID);
  assert.equal(n.room, 'Spare room');
  assert.equal(n.finished, true);
  assert.equal(n.recordedMs, 10 * MIN);
  assert.deepEqual(n.notRecorded, []);
  assert.deepEqual(n.events.map((e) => [e.kind, ...at(e)]), [['snoring', 120, 240]]);
  assert.deepEqual(n.totals.snoring, { count: 1, ms: 2 * MIN });
  assert.equal('events' in nightSummary(n), false);
});

test('unsure sounds are left out, nearby ones join, distant ones do not', () => {
  const n = night([
    startLine,
    ...lvl(0, 5 * MIN, () => -60),
    ...det(10 * S, 13 * S, { snoring: 49 }),
    ...det(30 * S, 33 * S, { snoring: 70 }),
    ...det(50 * S, 53 * S, { snoring: 90 }),
    ...det(90 * S, 93 * S, { snoring: 60, cough: 55 }),
    { k: 'end', ts: T0 + 5 * MIN },
  ]);
  assert.deepEqual(n.events.filter((e) => e.kind === 'snoring').map((e) => [...at(e), e.confidence]), [[30, 53, 90], [90, 93, 60]]);
  assert.equal(n.totals.cough.count, 1);
});

test('other sounds keep their own label and are not joined to each other', () => {
  const n = night([startLine, ...lvl(0, MIN, () => -60), ...det(10 * S, 13 * S, { thunder: 80 }), ...det(14 * S, 17 * S, { constructor: 90 }), { k: 'end', ts: T0 + MIN }]);
  assert.deepEqual(n.events.map((e) => [e.kind, e.label]), [['other', 'thunder'], ['other', 'constructor']]);
});

test('an interruption shows as not recorded, never as a quiet gap', () => {
  const snore = { snoring: 80 };
  const n = night([
    startLine,
    ...lvl(0, 60 * S, () => -40),
    ...det(0, 60 * S, snore),
    { k: 'stop', ts: T0 + 60 * S, why: 'interruption' },
    { k: 'run', ts: T0 + 90 * S },
    ...lvl(90 * S, 150 * S, () => -40),
    ...det(90 * S, 150 * S, snore),
    { k: 'end', ts: T0 + 150 * S },
  ]);
  assert.deepEqual(n.notRecorded.map(at), [[60, 90]]);
  assert.equal(n.recordedMs, 120 * S);
  assert.equal(n.totals.quiet.count, 0);
  assert.deepEqual(n.problems, [{ ts: T0 + 60 * S, why: 'interruption' }]);
});

test('steady snoring that stops and starts again is a quiet gap', () => {
  const lines = (during: number, extra: Line[] = []) => [
    startLine,
    ...lvl(0, 180 * S, (t) => (t >= 60 * S && t < 85 * S ? during : -40)),
    ...det(0, 60 * S, { snoring: 80 }),
    ...extra,
    ...det(85 * S, 180 * S, { snoring: 80 }),
    { k: 'end', ts: T0 + 180 * S },
  ];
  assert.deepEqual(night(lines(-60)).events.filter((e) => e.kind === 'quiet').map(at), [[60, 85]]);
  assert.equal(night(lines(-40)).totals.quiet.count, 0, 'just as loud: something else was going on');
  assert.equal(night(lines(-60, det(70 * S, 73 * S, { speech: 90 }))).totals.quiet.count, 0, 'talking in between');
});

test('a silence after a single snore is not a quiet gap', () => {
  const n = night([
    startLine,
    ...lvl(0, 120 * S, (t) => (t < 10 * S ? -40 : -60)),
    ...det(0, 4.5 * S, { snoring: 80 }),
    ...det(40 * S, 43 * S, { snoring: 80 }),
    { k: 'end', ts: T0 + 120 * S },
  ]);
  assert.equal(n.totals.quiet.count, 0);
});

test('a night cut short by a crash still reads, up to the last thing written', () => {
  const log = text([startLine, ...lvl(0, 5 * MIN, () => -55), { k: 'seg', n: 0, ts: T0, ms: 5 * MIN, file: '000.m4a', bytes: 2_400_000, sha: SHA }]) + '{"k":"lvl","ts":17';
  const n = readNight(log);
  assert.ok(n);
  assert.equal(n.finished, false);
  assert.equal(n.end, T0 + 5 * MIN);
  assert.equal(n.audio.length, 1);
});

test('things that are not a night are refused', () => {
  for (const bad of ['', 'hello', '[]', 'null\n1\n"x"', text([{ ...startLine, id: '../../etc' }]), text(lvl(0, MIN, () => -50))]) {
    assert.equal(readNight(bad), null, bad.slice(0, 30));
  }
  assert.equal(isNightId(`${ID}/..`), false);
  assert.equal(isNightId(ID), true);
});

test('loudness is relative to the quietest part, with nulls where nothing was recorded', () => {
  const n = night([startLine, ...lvl(0, 60 * S, (t) => (t === 30 * S ? -30 : -60)), ...lvl(120 * S, 180 * S, () => -60), { k: 'end', ts: T0 + 180 * S }]);
  assert.equal(n.levels.stepMs, S);
  assert.equal(n.levels.typical[0], 0);
  assert.equal(n.levels.peak[30], 30);
  assert.equal(n.levels.typical[90], null);
  const long = night([startLine, ...lvl(0, 8 * 60 * MIN, () => -60), { k: 'end', ts: T0 + 8 * 60 * MIN }]);
  assert.ok(long.levels.typical.length <= 500);
});

test('finds the audio for a moment', () => {
  const audio = [0, 1].map((n) => ({ n, start: T0 + n * 5 * MIN, end: T0 + (n + 1) * 5 * MIN, bytes: 1, sha256: SHA }));
  assert.deepEqual(clipFor(audio, T0 + 60 * S, T0 + 65 * S), { n: 0, from: 58, to: 67 });
  assert.deepEqual(clipFor(audio, T0 + 5 * MIN + S, T0 + 9 * MIN), { n: 1, from: 0, to: 30 });
  assert.equal(clipFor(audio, T0 + 20 * MIN, T0 + 21 * MIN), null);
});
