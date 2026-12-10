// Uploading queued points: in batches, and only forgetting points once the server confirms every one.
import type { QueuedPoint } from '../src/features/location/queue';
import { syncIfDue, syncNow, syncOnOpen } from '../src/features/location/sync';
import { serverFetch } from '../src/lib/server';

const mockState = {
  queue: [] as QueuedPoint[],
  kv: new Map<string, string>(),
  settings: { serverUrl: 'https://a.ts.net', lanUrl: '', apiToken: 't', deviceName: 'iphone' },
};

jest.mock('../src/features/location/queue', () => ({
  peek: jest.fn(async (n: number) => mockState.queue.slice(0, n)),
  markUploadedUpTo: jest.fn(async (id: number) => {
    mockState.queue = mockState.queue.filter((p) => p.id > id);
  }),
  queueSize: jest.fn(async () => mockState.queue.length),
  getKv: jest.fn(async (k: string) => mockState.kv.get(k) ?? null),
  setKv: jest.fn(async (k: string, v: string) => void mockState.kv.set(k, v)),
}));
jest.mock('../src/lib/settings', () => ({ getSettings: jest.fn(async () => mockState.settings) }));
jest.mock('../src/lib/server', () => ({ serverFetch: jest.fn() }));
jest.mock('../src/features/history/remote', () => ({ syncExtras: jest.fn(async () => {}) }));

const { syncExtras } = jest.requireMock('../src/features/history/remote') as { syncExtras: jest.Mock };
const upload = serverFetch as jest.Mock;

function queuePoints(n: number) {
  mockState.queue = Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    ts: 1_700_000_000_000 + i * 1000,
    lat: -27.4,
    lon: 153,
    accuracy: 5,
    altitude: null,
    speed: null,
    heading: null,
    battery: 0.5,
  }));
}

/** The server confirms whatever it was sent. */
const confirmAll = async (_s: unknown, _path: string, init: RequestInit) => {
  const body = JSON.parse(init.body as string);
  return { res: { json: async () => ({ received: body.points.length }) }, base: 'https://a.ts.net' };
};

beforeEach(() => {
  jest.clearAllMocks();
  mockState.kv.clear();
  mockState.settings = { serverUrl: 'https://a.ts.net', lanUrl: '', apiToken: 't', deviceName: 'iphone' };
  upload.mockImplementation(confirmAll);
});

test('uploads in batches of 500 and empties the queue', async () => {
  queuePoints(1200);
  const r = await syncNow();
  expect(r).toEqual({ uploaded: 1200, remaining: 0 });
  expect(upload.mock.calls.map(([, , init]) => JSON.parse(init.body).points.length)).toEqual([500, 500, 200]);
  expect(syncExtras).toHaveBeenCalledTimes(1);
  expect(mockState.kv.get('lastSyncError')).toBe('');
});

test('sends the device name and the points without their queue ids', async () => {
  queuePoints(2);
  await syncNow();
  const [, path, init] = upload.mock.calls[0];
  expect(path).toBe('/api/points');
  expect(init.method).toBe('POST');
  const body = JSON.parse(init.body);
  expect(body.device).toBe('iphone');
  expect(body.points[0]).not.toHaveProperty('id');
  expect(body.points[0]).toMatchObject({ ts: 1_700_000_000_000, lat: -27.4, lon: 153, battery: 0.5 });
});

test('keeps the points if the server does not confirm all of them', async () => {
  queuePoints(10);
  upload.mockResolvedValue({ res: { json: async () => ({ received: 9 }) }, base: 'x' });
  const r = await syncNow();
  expect(r.uploaded).toBe(0);
  expect(r.remaining).toBe(10);
  expect(r.error).toMatch(/did not confirm/);
  expect(syncExtras).not.toHaveBeenCalled();
});

test('keeps the points if the reply is not JSON', async () => {
  queuePoints(3);
  upload.mockResolvedValue({ res: { json: async () => Promise.reject(new SyntaxError('bad')) }, base: 'x' });
  expect((await syncNow()).remaining).toBe(3);
});

test('a failure part-way keeps what was confirmed and records the error', async () => {
  queuePoints(700);
  upload.mockImplementationOnce(confirmAll).mockRejectedValueOnce(new Error('Server not reachable.'));
  const r = await syncNow();
  expect(r).toEqual({ uploaded: 500, remaining: 200, error: 'Server not reachable.' });
  expect(mockState.kv.get('lastSyncError')).toBe('Server not reachable.');
});

test('does nothing until the server is set up', async () => {
  queuePoints(5);
  mockState.settings = { ...mockState.settings, apiToken: '' };
  const r = await syncNow();
  expect(r.error).toMatch(/not set up/);
  expect(upload).not.toHaveBeenCalled();
});

test('calls made while a sync is running share it', async () => {
  queuePoints(3);
  const [a, b] = [syncNow(), syncNow()];
  expect(await a).toBe(await b);
  expect(upload).toHaveBeenCalledTimes(1);
});

describe('syncIfDue (background task)', () => {
  test('uploads about twice a day, however many points are waiting', async () => {
    const now = Date.now();
    mockState.kv.set('lastSyncOk', String(now - 11 * 3_600_000));
    mockState.kv.set('lastSyncAttempt', String(now - 11 * 3_600_000));
    queuePoints(5000);
    await syncIfDue();
    expect(upload).not.toHaveBeenCalled();

    mockState.kv.set('lastSyncOk', String(now - 13 * 3_600_000));
    mockState.kv.set('lastSyncAttempt', String(now - 13 * 3_600_000));
    queuePoints(1);
    await syncIfDue();
    expect(upload).toHaveBeenCalledTimes(1);
  });

  test('after a failed try, waits an hour before trying again', async () => {
    const now = Date.now();
    mockState.kv.set('lastSyncOk', String(now - 20 * 3_600_000));
    mockState.kv.set('lastSyncAttempt', String(now - 30 * 60_000));
    queuePoints(10);
    await syncIfDue();
    expect(upload).not.toHaveBeenCalled();

    mockState.kv.set('lastSyncAttempt', String(now - 61 * 60_000));
    await syncIfDue();
    expect(upload).toHaveBeenCalledTimes(1);
  });

  test('first upload after install happens straight away', async () => {
    queuePoints(1);
    await syncIfDue();
    expect(upload).toHaveBeenCalledTimes(1);
  });

  test('nothing queued, nothing sent', async () => {
    queuePoints(0);
    await syncIfDue();
    expect(upload).not.toHaveBeenCalled();
  });
});

describe('syncOnOpen (app brought to the front)', () => {
  test('uploads straight away, whatever the twice-daily schedule says', async () => {
    mockState.kv.set('lastSyncOk', String(Date.now() - 60 * 60_000));
    mockState.kv.set('lastSyncAttempt', String(Date.now() - 6 * 60_000));
    queuePoints(3);
    await syncOnOpen();
    expect(upload).toHaveBeenCalledTimes(1);
  });

  test('opening the app again within 5 minutes does not upload again', async () => {
    mockState.kv.set('lastSyncAttempt', String(Date.now() - 2 * 60_000));
    queuePoints(3);
    await syncOnOpen();
    expect(upload).not.toHaveBeenCalled();
  });
});
