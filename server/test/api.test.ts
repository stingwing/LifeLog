// Run with: npm test (in server/). Starts the real web server on a spare port with a throwaway database and
// talks to it over HTTP, the way the phone and the timeline page do.
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { healthProof, signRequest } from '../../shared/sign.js';
import { createApp, tokenProblem } from '../src/app.ts';
import { openDb, type Db } from '../src/db.ts';
import { openSleep } from '../src/sleep.ts';
import { readNight } from '../../shared/sleep.ts';

const TOKEN = randomBytes(32).toString('hex');
const MIN = 60_000;
const T0 = Date.UTC(2025, 2, 10, 0, 0); // a Monday, midnight UTC

interface Running {
  url: string;
  store: Db;
  backups: string;
  close: () => Promise<void>;
}

const dirs: string[] = [];
async function start(opts: { isLocalAddress?: (ip: string) => boolean } = {}): Promise<Running> {
  const dir = mkdtempSync(join(tmpdir(), 'lifelog-test-'));
  dirs.push(dir);
  const store = openDb(join(dir, 'data', 'locations.db'));
  const backups = join(dir, 'backups');
  const app = createApp({ token: TOKEN, deps: { store, transit: () => null, geocoder: null }, backupDirs: [backups], sleepDir: join(dir, 'sleep'), ...opts });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    store,
    backups,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => {
          store.db.close();
          r();
        });
      }),
  };
}

let srv: Running;
before(async () => {
  srv = await start();
});
after(async () => {
  await srv.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const nonce = () => randomBytes(16).toString('hex');

/** A request with the token, as the phone does over Tailscale. */
function bearer(path: string, init: RequestInit = {}, token = TOKEN) {
  const headers = { Authorization: `Bearer ${token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) };
  return fetch(`${srv.url}${path}`, { ...init, headers: { ...headers, ...(init.headers as Record<string, string>) } });
}

/** A signed request, as the phone does on the home network. */
function signed(path: string, init: { method?: string; body?: string } = {}, opts: { token?: string; time?: number; signPath?: string } = {}) {
  const sig = signRequest(opts.token ?? TOKEN, init.method ?? 'GET', opts.signPath ?? path, init.body ?? '', opts.time ?? Date.now(), nonce());
  return fetch(`${srv.url}${path}`, { ...init, headers: { ...sig, ...(init.body ? { 'Content-Type': 'application/json' } : {}) } });
}

const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as any });
const post = (path: string, body: unknown, method = 'POST') => bearer(path, { method, body: JSON.stringify(body) }).then(json);
const get = (path: string) => bearer(path).then(json);

describe('health check', () => {
  test('answers without the token, and only proves the token when given a proper nonce', async () => {
    assert.deepEqual((await json(await fetch(`${srv.url}/health`))).body, { ok: true });
    const n = nonce();
    assert.equal((await json(await fetch(`${srv.url}/health?nonce=${n}`))).body.proof, healthProof(TOKEN, n));
    for (const bad of ['ABCDEF'.repeat(6), '12', 'g'.repeat(32), `${n}&x`]) {
      const { body } = await json(await fetch(`${srv.url}/health?nonce=${encodeURIComponent(bad)}`));
      assert.equal(body.proof, undefined, bad);
    }
  });
});

describe('token', () => {
  test('every /api route needs it', async () => {
    for (const path of ['/api/stats', '/api/points?from=0&to=1', '/api/places', '/api/no-such-thing']) {
      assert.equal((await fetch(`${srv.url}${path}`)).status, 401, path);
    }
    assert.equal((await fetch(`${srv.url}/api/points`, { method: 'POST' })).status, 401);
  });

  test('right token works, near misses do not', async () => {
    assert.equal((await bearer('/api/stats')).status, 200);
    assert.equal((await bearer('/api/stats', { headers: { Authorization: `bearer ${TOKEN}` } })).status, 200);
    for (const wrong of [TOKEN.slice(0, -1), `${TOKEN}0`, TOKEN.toUpperCase(), '', ' ']) {
      assert.equal((await bearer('/api/stats', {}, wrong)).status, 401, `token "${wrong.slice(0, 8)}…"`);
    }
    assert.equal((await fetch(`${srv.url}/api/stats`, { headers: { Authorization: TOKEN } })).status, 401, 'missing "Bearer"');
  });
});

describe('signed requests (home network)', () => {
  test('a signed GET and POST are accepted', async () => {
    assert.equal((await signed('/api/stats')).status, 200);
    const body = JSON.stringify({ places: [] });
    assert.equal((await signed('/api/places', { method: 'POST', body })).status, 200);
  });

  test('the same request sent twice is refused the second time', async () => {
    const headers = signRequest(TOKEN, 'GET', '/api/stats', '', Date.now(), nonce());
    assert.equal((await fetch(`${srv.url}/api/stats`, { headers })).status, 200);
    assert.equal((await fetch(`${srv.url}/api/stats`, { headers })).status, 401);
  });

  test('changing anything the signature covers is refused', async () => {
    const body = JSON.stringify({ places: [] });
    const headers = { 'Content-Type': 'application/json', ...signRequest(TOKEN, 'POST', '/api/places', body, Date.now(), nonce()) };
    const send = (path: string, method: string, b: string) => fetch(`${srv.url}${path}`, { method, headers, body: b });
    assert.equal((await send('/api/places', 'POST', JSON.stringify({ places: [1] }))).status, 401, 'body');
    assert.equal((await send('/api/places?x=1', 'POST', body)).status, 401, 'query');
    assert.equal((await send('/api/points', 'POST', body)).status, 401, 'path');
    assert.equal((await send('/api/places', 'PUT', body)).status, 401, 'method');
  });

  test('old, future, wrongly signed or malformed requests are refused', async () => {
    assert.equal((await signed('/api/stats', {}, { time: Date.now() - 6 * MIN })).status, 401, 'too old');
    assert.equal((await signed('/api/stats', {}, { time: Date.now() + 6 * MIN })).status, 401, 'from the future');
    assert.equal((await signed('/api/stats', {}, { token: TOKEN + 'x' })).status, 401, 'other token');
    assert.equal((await signed('/api/stats', {}, { signPath: '/api/places' })).status, 401, 'signed for another path');
    const good = signRequest(TOKEN, 'GET', '/api/stats', '', Date.now(), nonce());
    const tweak = (h: Record<string, string>) => fetch(`${srv.url}/api/stats`, { headers: { ...good, ...h } });
    assert.equal((await tweak({ 'X-LifeLog-Nonce': 'short' })).status, 401, 'bad nonce');
    assert.equal((await tweak({ 'X-LifeLog-Time': 'soon' })).status, 401, 'bad time');
    assert.equal((await tweak({ 'X-LifeLog-Signature': 'ab'.repeat(32) })).status, 401, 'bad signature');
  });

  test('a health proof cannot be passed off as a request signature', async () => {
    const n = nonce();
    const proof = healthProof(TOKEN, n);
    const headers = { 'X-LifeLog-Time': String(Date.now()), 'X-LifeLog-Nonce': n, 'X-LifeLog-Signature': proof };
    assert.equal((await fetch(`${srv.url}/api/stats`, { headers })).status, 401);
  });
});

describe('home network', () => {
  test('the plain token is refused from other devices; a signed request works', async () => {
    const s = await start({ isLocalAddress: () => false });
    try {
      assert.equal((await fetch(`${s.url}/api/stats`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 401);
      const headers = signRequest(TOKEN, 'GET', '/api/stats', '', Date.now(), nonce());
      assert.equal((await fetch(`${s.url}/api/stats`, { headers })).status, 200);
    } finally {
      await s.close();
    }
  });
});

describe('request bodies', () => {
  test('are not parsed before the token is checked', async () => {
    const bad = { method: 'POST', body: '{not json', headers: { 'Content-Type': 'application/json' } };
    assert.equal((await fetch(`${srv.url}/api/points`, bad)).status, 401, 'no token');
    assert.equal((await fetch(`${srv.url}/api/points`, { ...bad, headers: { ...bad.headers, Authorization: 'Bearer wrong' } })).status, 401);
    const stale = signRequest(TOKEN, 'POST', '/api/points', bad.body, Date.now() - 10 * MIN, nonce());
    assert.equal((await fetch(`${srv.url}/api/points`, { ...bad, headers: { ...bad.headers, ...stale } })).status, 401, 'stale signature');
    const res = await bearer('/api/points', { method: 'POST', body: bad.body });
    assert.equal(res.status, 400, 'with the token');
    assert.deepEqual(await res.json(), { error: 'body is not valid JSON' });
  });

  test('a body over 10 MB is refused in JSON', async () => {
    const res = await bearer('/api/points', { method: 'POST', body: JSON.stringify({ points: [], pad: 'x'.repeat(11 * 1024 * 1024) }) });
    assert.equal(res.status, 413);
    assert.deepEqual(await res.json(), { error: 'request too large' });
  });
});

describe('too many wrong tokens', () => {
  test('after 30 wrong tokens an address is refused, even with the right token', async () => {
    const s = await start({ isLocalAddress: () => false });
    try {
      for (let i = 0; i < 30; i++) {
        assert.equal((await fetch(`${s.url}/api/stats`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
      }
      const res = await fetch(`${s.url}/api/stats`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      assert.equal(res.status, 429);
      assert.ok(Number(res.headers.get('retry-after')) > 0);
    } finally {
      await s.close();
    }
  });

  test('wrong tokens from this machine (Tailscale Serve) never lock it out', async () => {
    for (let i = 0; i < 35; i++) await bearer('/api/stats', {}, 'wrong');
    assert.equal((await bearer('/api/stats')).status, 200);
  });
});

describe('web page', () => {
  test('security headers on the page and the API', async () => {
    for (const res of [await fetch(`${srv.url}/`), await bearer('/api/stats'), await fetch(`${srv.url}/health`)]) {
      const csp = res.headers.get('content-security-policy') ?? '';
      assert.match(csp, /script-src 'self';/);
      assert.match(csp, /frame-ancestors 'none'/);
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('x-powered-by'), null);
    }
  });

  test('the page loads its script from files, never inline', async () => {
    const html = await (await fetch(`${srv.url}/`)).text();
    assert.doesNotMatch(html, /<script>/);
    assert.doesNotMatch(html, /\son[a-z]+="/, 'inline event handlers');
    for (const path of ['/app.js', '/vendor/leaflet/leaflet.js']) {
      const res = await fetch(`${srv.url}${path}`);
      assert.equal(res.status, 200, path);
      assert.match(res.headers.get('content-type') ?? '', /javascript/, path);
    }
  });
});

describe('points', () => {
  test('keeps valid points, drops bad ones, and skips duplicates', async () => {
    const good = [
      { ts: T0 + 1 * MIN, lat: -27.47, lon: 153.02, accuracy: 5, battery: 0.8 },
      { ts: T0 + 2 * MIN, lat: -27.471, lon: 153.021, speed: 'fast' }, // bad optional field: kept without it
    ];
    const bad = [
      { ts: T0, lat: 91, lon: 0 },
      { ts: T0, lat: 0, lon: -181 },
      { ts: String(T0), lat: 0, lon: 0 },
      { lat: 0, lon: 0 },
      null,
      'point',
    ];
    let r = await post('/api/points', { device: 'test-phone', points: [...good, ...bad] });
    assert.deepEqual(r.body, { received: 8, valid: 2, added: 2 });
    r = await post('/api/points', { device: 'test-phone', points: good });
    assert.deepEqual(r.body, { received: 2, valid: 2, added: 0 }, 'duplicates');

    const back = (await get(`/api/points?from=${T0}&to=${T0 + 10 * MIN}`)).body;
    assert.equal(back.length, 2);
    assert.equal(back[0].device, 'test-phone');
    assert.equal(back[0].battery, 0.8);
    assert.equal(back[1].speed, null);
  });

  test('a long device name is cut to 64 characters, a missing one is "default"', async () => {
    await post('/api/points', { device: 'x'.repeat(200), points: [{ ts: T0 + 3 * MIN, lat: 1, lon: 1 }] });
    await post('/api/points', { points: [{ ts: T0 + 3 * MIN, lat: 1, lon: 1 }] });
    const devices = (await get(`/api/points?from=${T0 + 3 * MIN}&to=${T0 + 4 * MIN}`)).body.map((p: any) => p.device).sort();
    assert.deepEqual(devices, ['default', 'x'.repeat(64)]);
  });

  test('a body that is not a list of points adds nothing', async () => {
    for (const body of [{}, { points: 'nope' }, { points: { ts: 1 } }]) {
      assert.deepEqual((await post('/api/points', body)).body, { received: 0, valid: 0, added: 0 });
    }
  });

  test('time ranges are checked', async () => {
    for (const q of ['', '?from=1', '?from=5&to=5', '?from=9&to=1', '?from=a&to=b']) {
      assert.equal((await bearer(`/api/points${q}`)).status, 400, q);
    }
    assert.equal((await bearer(`/api/day?from=${T0}&to=${T0 + 3 * 86_400_000}`)).status, 400, 'day too long');
    assert.equal((await bearer(`/api/summary?from=${T0}&to=${T0 + 500 * 86_400_000}`)).status, 400, 'summary too long');
    assert.equal((await bearer('/api/visits?lat=x&lon=1')).status, 400, 'visits without a spot');
  });
});

describe('places', () => {
  const place = { id: 'p1', name: 'Home', lat: -27.47, lon: 153.02, radius: 100, updated: 1000 };

  test('the newest change wins', async () => {
    let list = (await post('/api/places', { places: [place] })).body;
    assert.equal(list.find((p: any) => p.id === 'p1').name, 'Home');
    list = (await post('/api/places', { places: [{ ...place, name: 'Old name', updated: 500 }] })).body;
    assert.equal(list.find((p: any) => p.id === 'p1').name, 'Home', 'older change ignored');
    list = (await post('/api/places', { places: [{ ...place, name: 'House', updated: 2000 }] })).body;
    assert.equal(list.find((p: any) => p.id === 'p1').name, 'House');
  });

  test('deleted places are kept (so other devices remove them too), nameless ones are not saved', async () => {
    await post('/api/places', { places: [{ ...place, id: 'p2', updated: 1 }] });
    const list = (await post('/api/places', { places: [{ ...place, id: 'p2', deleted: true, updated: 2 }, { ...place, id: 'p3', name: '  ' }] })).body;
    assert.equal(list.find((p: any) => p.id === 'p2').deleted, true);
    assert.equal(list.find((p: any) => p.id === 'p3'), undefined);
  });

  test('names, radius and ids are kept within limits', async () => {
    const list = (await post('/api/places', {
      places: [
        { ...place, id: 'big', name: ` ${'n'.repeat(300)} `, radius: 1e9 },
        { ...place, id: 'small', radius: 1 },
        { ...place, id: 'i'.repeat(65) },
        { ...place, id: 'nolat', lat: 'here' },
      ],
    })).body;
    const big = list.find((p: any) => p.id === 'big');
    assert.equal(big.name.length, 100);
    assert.equal(big.radius, 2000);
    assert.equal(list.find((p: any) => p.id === 'small').radius, 20);
    assert.equal(list.find((p: any) => p.id.length > 64), undefined);
    assert.equal(list.find((p: any) => p.id === 'nolat'), undefined);
  });
});

describe('transport modes', () => {
  test('motion readings: bad ones are dropped, the rest stored once', async () => {
    const activities = [
      { start: T0 + 10 * MIN, end: T0 + 20 * MIN, rawType: 'walking', confidence: 2 },
      { start: T0 + 30 * MIN, end: T0 + 20 * MIN, rawType: 'cycling' }, // ends before it starts
      { start: T0, end: T0 + MIN }, // no type
    ];
    assert.equal((await post('/api/activities', { device: 'phone', activities })).body.received, 1);
    assert.equal((await post('/api/activities', { device: 'phone', activities })).body.added, 0);
    const list = (await get(`/api/activities?from=${T0}&to=${T0 + 60 * MIN}`)).body;
    assert.equal(list.length, 1);
    assert.equal(list[0].mode, 'walking');
    assert.equal(list[0].source, 'phone-motion');
  });

  test('your correction is stored, replaced, and removed with "unknown"', async () => {
    const range = `/api/activities?from=${T0 + 100 * MIN}&to=${T0 + 200 * MIN}`;
    const userModes = async () => (await get(range)).body.filter((a: any) => a.source === 'user').map((a: any) => a.mode);
    const put = (mode: string) => post('/api/activities/user', { start: T0 + 110 * MIN, end: T0 + 140 * MIN, mode }, 'PUT');
    assert.equal((await put('cycling')).status, 200);
    assert.deepEqual(await userModes(), ['cycling']);
    await put('train');
    assert.deepEqual(await userModes(), ['train']);
    await put('unknown');
    assert.deepEqual(await userModes(), []);
    assert.equal((await put('teleport')).status, 400);
    assert.equal((await post('/api/activities/user', { start: 5, end: 1, mode: 'walking' }, 'PUT')).status, 400);
  });

  test('an unknown mode in a trip search is ignored, not passed on', async () => {
    const range = `/api/trips?from=${T0}&to=${T0 + 86_400_000}`;
    const odd = await get(`${range}&mode=%3Cscript%3E`);
    assert.equal(odd.status, 200);
    assert.deepEqual(odd.body, (await get(range)).body);
  });
});

describe('days and exports', () => {
  // A day's analysis also looks at the last point before it, so these get a server of their own with no
  // other tests' points in it.
  let main: Running;
  before(async () => {
    main = srv;
    srv = await start();
  });
  after(async () => {
    await srv.close();
    srv = main;
  });

  /** A walk: 40 points a minute apart heading north, then two quiet hours in one spot. */
  async function addWalk(start: number) {
    const points = [];
    for (let i = 0; i < 40; i++) points.push({ ts: start + i * MIN, lat: -27.5 + i * 0.0008, lon: 153.0, accuracy: 5, speed: 1.4 });
    for (let i = 0; i <= 120; i += 5) points.push({ ts: start + 40 * MIN + i * MIN, lat: -27.4688, lon: 153.0, accuracy: 5, speed: 0 });
    await post('/api/points', { device: 'walker', points });
  }

  test('a day comes back as stays and trips with a summary', async () => {
    const day = T0 + 5 * 86_400_000;
    await addWalk(day + 8 * 60 * MIN);
    const { status, body } = await get(`/api/day?from=${day}&to=${day + 86_400_000}`);
    assert.equal(status, 200);
    assert.ok(body.segments.some((s: any) => s.kind === 'trip'), 'has a trip');
    assert.ok(body.segments.some((s: any) => s.kind === 'stay'), 'has a stay');
    assert.ok(body.summary.distance > 2000 && body.summary.distance < 4000, `distance ${body.summary.distance}`);

    const days = (await get('/api/days?tz=0')).body.map((d: any) => d.day);
    assert.ok(days.includes(new Date(day).toISOString().slice(0, 10)));
  });

  test('GPX and KML downloads contain the points', async () => {
    const day = T0 + 5 * 86_400_000;
    const gpx = await bearer(`/api/export.gpx?from=${day}&to=${day + 86_400_000}`);
    assert.match(gpx.headers.get('content-type') ?? '', /gpx/);
    assert.match(gpx.headers.get('content-disposition') ?? '', /locations-2025-03-15\.gpx/);
    const text = await gpx.text();
    assert.equal(text.match(/<trkpt /g)?.length, 65);
    const kml = await (await bearer(`/api/export.kml?from=${day}&to=${day + 86_400_000}`)).text();
    assert.equal(kml.match(/<gx:coord>/g)?.length, 65);
  });

  test('visits near a spot', async () => {
    const { body } = await get('/api/visits?lat=-27.4688&lon=153.0&radius=100');
    assert.equal(body.length, 1);
    assert.ok(body[0].end - body[0].start >= 100 * MIN);
  });
});

describe('stats', () => {
  test('reports the newest backup in the backup folder', async () => {
    assert.equal((await get('/api/stats')).body.lastBackup, null);
    mkdirSync(srv.backups, { recursive: true });
    writeFileSync(join(srv.backups, 'locations-2025-01-01.db'), '');
    writeFileSync(join(srv.backups, 'notes.txt'), '');
    const { body } = await get('/api/stats');
    assert.ok(Math.abs(body.lastBackup - Date.now()) < 60_000);
    assert.ok(body.total > 0);
  });
});

test('unknown API endpoints answer in JSON', async () => {
  const { status, body } = await get('/api/nope');
  assert.equal(status, 404);
  assert.match(body.error, /unknown endpoint GET \/nope/);
});

test('request signatures match an independent HMAC', () => {
  // Guards against the server and app drifting from what's documented in the README.
  const n = nonce();
  const sig = signRequest(TOKEN, 'get', '/api/stats', '', 123, n)['X-LifeLog-Signature'];
  const e3b0 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'; // SHA-256 of nothing
  assert.equal(sig, createHmac('sha256', TOKEN).update(`lifelog-request-v1\nGET\n/api/stats\n123\n${n}\n${e3b0}`).digest('hex'));
});

test('API_TOKEN must be long and random', () => {
  assert.equal(tokenProblem(TOKEN), null);
  assert.equal(tokenProblem(randomBytes(16).toString('hex')), null);
  for (const weak of ['', 'change-me', 'correct horse battery', 'a'.repeat(64), 'abababab'.repeat(8)]) {
    assert.notEqual(tokenProblem(weak), null, weak);
  }
});

describe('sleep recordings', () => {
  const START = Date.UTC(2026, 0, 5, 12, 30);
  const ID = `${START}-0a1b2c3d`;
  const audio = randomBytes(5000);
  const sha = createHash('sha256').update(audio).digest('hex');
  const log = [
    { k: 'start', ts: START, id: ID, room: 'Spare room', v: 1 },
    { k: 'lvl', ts: START, db: Array(60).fill(-55) },
    { k: 'det', ts: START + 5000, ms: 3000, c: { snoring: 80 } },
    { k: 'seg', n: 0, ts: START, ms: 60_000, bytes: audio.length, sha },
    { k: 'end', ts: START + 60_000 },
  ].map((l) => JSON.stringify(l)).join('\n');
  const putLog = (id = ID, body = log) => bearer(`/api/sleep/${id}/log?device=iphone`, { method: 'PUT', body, headers: { 'Content-Type': 'application/x-ndjson' } }).then(json);
  const putAudio = (n: number | string, body: Buffer, id = ID) =>
    bearer(`/api/sleep/${id}/audio/${n}`, { method: 'PUT', body: new Uint8Array(body), headers: { 'Content-Type': 'audio/mp4' } }).then(json);

  test('log, then audio, then both come back; sending them again is fine', async () => {
    assert.equal((await putAudio(0, audio)).status, 404, 'no log yet');
    assert.deepEqual((await putLog()).body, { ok: true, audioHere: [] });
    assert.equal((await putAudio(0, audio)).status, 200);
    assert.equal((await putAudio(0, audio)).status, 200);
    assert.deepEqual((await putLog()).body, { ok: true, audioHere: [0] });

    const [n] = (await get('/api/sleep')).body;
    assert.equal(n.id, ID);
    assert.equal(n.totals.snoring.count, 1);
    assert.deepEqual([n.audioHere, n.audioTotal, n.events], [1, 1, undefined]);
    const one = (await get(`/api/sleep/${ID}`)).body;
    assert.equal(one.night.room, 'Spare room');
    assert.deepEqual(one.audioHere, [0]);
    const back = await bearer(`/api/sleep/${ID}/audio/0`);
    assert.equal(back.headers.get('content-type'), 'audio/mp4');
    assert.deepEqual(Buffer.from(await back.arrayBuffer()), audio);
  });

  test("audio that isn't what the log says is refused and does not replace the good copy", async () => {
    await putLog();
    await putAudio(0, audio);
    for (const bad of [audio.subarray(1), randomBytes(audio.length), Buffer.alloc(0)]) assert.equal((await putAudio(0, bad)).status, 400);
    assert.equal((await putAudio(1, audio)).status, 404, 'not in the log');
    assert.deepEqual(Buffer.from(await (await bearer(`/api/sleep/${ID}/audio/0`)).arrayBuffer()), audio);
  });

  test('odd ids and logs are refused', async () => {
    assert.equal((await putLog(ID, 'hello')).status, 400);
    assert.equal((await putLog(`${START}-ffffffff`)).status, 400, "another night's log");
    for (const id of ['..%2f..%2fdata', 'nul', `${ID}%2f..`]) {
      assert.equal((await get(`/api/sleep/${id}`)).status, 404, id);
      assert.equal((await putAudio(0, audio, id)).status, 404, id);
    }
    assert.equal((await putAudio('0.', audio)).status, 404);
  });

  test('refused on the home network, even when properly signed', async () => {
    const home = await start({ isLocalAddress: () => false });
    try {
      for (const path of ['/api/sleep', `/api/sleep/${ID}`, `/api/sleep/${ID}/audio/0`]) {
        const res = await fetch(`${home.url}${path}`, { headers: signRequest(TOKEN, 'GET', path, '', Date.now(), nonce()) });
        assert.equal(res.status, 403, path);
      }
    } finally {
      await home.close();
    }
  });

  /** A store on its own folder, for looking at the files it makes. */
  function store() {
    const dir = mkdtempSync(join(tmpdir(), 'lifelog-sleep-'));
    dirs.push(dir);
    const db = openDb(join(dir, 'x.db')).db;
    const night = readNight(log)!;
    return { root: join(dir, 'sleep'), db, night, open: () => openSleep(db, join(dir, 'sleep')) };
  }
  const p = (n: number) => String(n).padStart(2, '0');
  const local = new Date(START);
  const day = `${local.getFullYear()}-${p(local.getMonth() + 1)}-${p(local.getDate())} ${p(local.getHours())}.${p(local.getMinutes())}`;

  test('folders and files are named by local date and time', () => {
    const { root, db, night, open } = store();
    const s = open();
    s.save(log, night, 'iphone');
    s.saveAudio(night, night.audio[0], audio);
    s.saveAudio(night, night.audio[0], audio); // sent twice: still one file
    assert.deepEqual(readdirSync(root), [`${day} 0a1b2c3d`]);
    const file = `000 ${day}.${p(local.getSeconds())}.m4a`;
    assert.deepEqual(readdirSync(join(root, `${day} 0a1b2c3d`)), [file]);
    assert.equal(statSync(join(root, `${day} 0a1b2c3d`, file)).mtimeMs, START);
    assert.deepEqual(s.audioHere(night), [0]);
    db.close();
  });

  test('recordings under the old names are renamed when the server starts, and still play', () => {
    const { root, db, night, open } = store();
    open().save(log, night, 'iphone');
    mkdirSync(join(root, ID), { recursive: true });
    writeFileSync(join(root, ID, '000.m4a'), audio);
    mkdirSync(join(root, 'something else'));
    const s = open();
    assert.equal(existsSync(join(root, ID)), false);
    assert.deepEqual(readdirSync(root).sort(), [`${day} 0a1b2c3d`, 'something else'].sort());
    assert.deepEqual(s.audioHere(night), [0]);
    assert.deepEqual(readFileSync(s.audioPath(ID, 0)!), audio);
    db.close();
  });

  test('a recording is still found if its folder shows another date', () => {
    const { root, db, night, open } = store();
    open().save(log, night, 'iphone');
    mkdirSync(join(root, '2001-01-01 00.00 0a1b2c3d'), { recursive: true });
    writeFileSync(join(root, '2001-01-01 00.00 0a1b2c3d', '000 2001-01-01 00.00.00.m4a'), audio);
    const s = open();
    assert.deepEqual(s.audioHere(night), [0]);
    s.saveAudio(night, night.audio[0], audio);
    assert.equal(readdirSync(root).length, 1, 'no second folder');
    db.close();
  });

  test('needs the token', async () => {
    assert.equal((await fetch(`${srv.url}/api/sleep`)).status, 401);
    assert.equal((await fetch(`${srv.url}/api/sleep/${ID}/audio/0`)).status, 401);
  });
});
