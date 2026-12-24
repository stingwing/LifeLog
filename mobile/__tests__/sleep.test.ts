// Uploading sleep recordings: Wi-Fi and https only, resuming, and never deleting audio the server hasn't got.
import { getKv } from '../src/features/location/queue';
import { uploadNights } from '../src/features/sleep/upload';
import { fetchFrom } from '../src/lib/server';

const mockId = '1766502420000-0a1b2c3d';
const mockState = {
  wifi: true,
  uploaded: false,
  files: new Set<number>(),
  finished: [] as string[],
  kv: new Map<string, string>(),
  settings: { serverUrl: 'https://dell.ts.net/', lanUrl: 'http://192.168.20.10:8787', apiToken: 't', deviceName: 'my iphone' },
};
const mockLog = [
  { k: 'start', ts: 1766502420000, id: mockId, room: 'Lounge', v: 1 },
  ...[0, 1, 2].map((n) => ({ k: 'seg', n, ts: 1766502420000 + n * 300_000, ms: 300_000, bytes: 3, sha: 'ab'.repeat(32) })),
  { k: 'end', ts: 1766502420000 + 900_000 },
].map((l) => JSON.stringify(l)).join('\n');

jest.mock('../src/features/sleep/index', () => ({ recorder: { onWifi: jest.fn(async () => mockState.wifi) } }));
jest.mock('../src/features/sleep/store', () => ({
  localNights: jest.fn(async () => [{ id: mockId, uploaded: mockState.uploaded }]),
  readLog: jest.fn(async () => mockLog),
  audioFile: jest.fn((_id: string, n: number) => ({ exists: mockState.files.has(n), bytes: async () => new Uint8Array([n, n, n]) })),
  finishUpload: jest.fn(async (id: string) => void mockState.finished.push(id)),
}));
jest.mock('../src/features/location/queue', () => ({
  getKv: jest.fn(async (k: string) => mockState.kv.get(k) ?? null),
  setKv: jest.fn(async (k: string, v: string) => void mockState.kv.set(k, v)),
}));
jest.mock('../src/lib/settings', () => ({
  ...jest.requireActual('../src/lib/settings'),
  getSettings: jest.fn(async () => mockState.settings),
}));
jest.mock('expo-secure-store', () => ({}));
jest.mock('../src/lib/server', () => ({ ServerError: class extends Error {}, fetchFrom: jest.fn() }));

const net = fetchFrom as jest.Mock;
let onServer: Set<number>;
const reply = (status: number, body: unknown) => ({ ok: status < 300, status, headers: { get: () => 'application/json' }, json: async () => body });
const sentAudio = () => net.mock.calls.filter(([, , path, init]) => init?.method === 'PUT' && path.includes('/audio/')).map(([, , path]) => Number(path.split('/').pop()));

beforeEach(() => {
  jest.clearAllMocks();
  onServer = new Set();
  Object.assign(mockState, { wifi: true, uploaded: false, files: new Set([0, 1, 2]), finished: [] });
  mockState.settings.serverUrl = 'https://dell.ts.net/';
  mockState.kv.clear();
  net.mockImplementation(async (_base: string, _s: unknown, path: string, init: RequestInit = {}) => {
    if (init.method === 'PUT' && path.includes('/audio/')) onServer.add(Number(path.split('/').pop()));
    return reply(200, { ok: true, audioHere: [...onServer] });
  });
});

test('sends the log, then each recording, then frees the space', async () => {
  expect(await uploadNights()).toBe('');
  expect(net.mock.calls[0][2]).toBe(`/api/sleep/${mockId}/log?device=my%20iphone`);
  expect(sentAudio()).toEqual([0, 1, 2]);
  expect(mockState.finished).toEqual([mockId]);
});

test('only ever uses the https address', async () => {
  await uploadNights();
  expect(new Set(net.mock.calls.map(([base]) => base))).toEqual(new Set(['https://dell.ts.net']));
  net.mockClear();
  for (const url of ['', 'http://192.168.20.10:8787']) {
    mockState.settings.serverUrl = url;
    expect(await uploadNights()).toMatch(/Tailscale/);
  }
  expect(net).not.toHaveBeenCalled();
});

test('sends nothing without Wi-Fi, and says so', async () => {
  mockState.wifi = false;
  expect(await uploadNights()).toBe('Waiting for Wi-Fi.');
  expect(net).not.toHaveBeenCalled();
  expect(await getKv('lastSleepUploadNote')).toBe('Waiting for Wi-Fi.');
});

test('stops when Wi-Fi goes, keeps everything, and later sends only the rest', async () => {
  net.mockImplementation(async (_b: string, _s: unknown, path: string, init: RequestInit = {}) => {
    if (init.method === 'PUT' && path.includes('/audio/')) {
      onServer.add(Number(path.split('/').pop()));
      mockState.wifi = false;
    }
    return reply(200, { ok: true, audioHere: [...onServer] });
  });
  expect(await uploadNights()).toBe('Waiting for Wi-Fi.');
  expect(mockState.finished).toEqual([]);
  mockState.wifi = true;
  net.mockClear();
  net.mockImplementation(async (_b: string, _s: unknown, path: string, init: RequestInit = {}) => {
    if (init.method === 'PUT' && path.includes('/audio/')) onServer.add(Number(path.split('/').pop()));
    return reply(200, { ok: true, audioHere: [...onServer] });
  });
  expect(await uploadNights()).toBe('');
  expect(sentAudio()).toEqual([1, 2]);
  expect(mockState.finished).toEqual([mockId]);
});

test('keeps the audio if the server turns out not to have it all', async () => {
  net.mockImplementation(async () => reply(200, { ok: true, audioHere: [0] }));
  expect(await uploadNights()).toMatch(/did not confirm/);
  expect(mockState.finished).toEqual([]);
});

test('a refused recording keeps the audio and gives the reason', async () => {
  net.mockImplementation(async (_b: string, _s: unknown, path: string) =>
    path.includes('/audio/') ? reply(400, { error: "the recording doesn't match the log" }) : reply(200, { ok: true, audioHere: [] }),
  );
  expect(await uploadNights()).toMatch(/doesn't match the log/);
  expect(mockState.finished).toEqual([]);
});

test('an older server is named as the problem', async () => {
  net.mockImplementation(async () => reply(404, { error: 'unknown endpoint PUT /sleep/x/log' }));
  expect(await uploadNights()).toMatch(/older than this app/);
});

test('a recording lost from the phone does not block the rest', async () => {
  mockState.files.delete(1);
  expect(await uploadNights()).toBe('');
  expect(sentAudio()).toEqual([0, 2]);
  expect(mockState.finished).toEqual([mockId]);
});

test('uploaded nights are not sent again', async () => {
  mockState.uploaded = true;
  expect(await uploadNights()).toBe('');
  expect(net).not.toHaveBeenCalled();
});
