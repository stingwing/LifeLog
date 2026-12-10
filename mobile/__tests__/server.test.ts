// How the app talks to the server: which address it tries, what it sends where, and that the token never goes
// to a plain-HTTP (home network) address. Uses a fake network instead of real requests.
import { healthProof, hmacHex, requestBase, sha256Hex } from '../../shared/sign.js';
import { fetchFrom, fetchWithTimeout, NotYourServer, ServerError, serverFetch } from '../src/lib/server';
import type { ServerSettings } from '../src/lib/settings';

jest.mock('expo-crypto', () => ({
  getRandomBytes: (n: number) => new Uint8Array(require('crypto').randomBytes(n)),
}));

const mockKv = new Map<string, string>();
jest.mock('../src/features/location/queue', () => ({
  getKv: jest.fn(async (k: string) => mockKv.get(k) ?? null),
  setKv: jest.fn(async (k: string, v: string) => void mockKv.set(k, v)),
}));

const TOKEN = 'a3f1'.repeat(16);
const TAILSCALE = 'https://dell.tailnet.ts.net';
const HOME = 'http://192.168.20.10:8787';
const settings = (over: Partial<ServerSettings> = {}): ServerSettings => ({
  serverUrl: TAILSCALE,
  lanUrl: HOME,
  apiToken: TOKEN,
  deviceName: 'iphone',
  ...over,
});

// ---- a fake network ----

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}
interface FakeResponse {
  status: number;
  ok: boolean;
  redirected: boolean;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}
type Handler = (req: Sent) => FakeResponse | 'unreachable';

const reply = (status: number, body: unknown, opts: { type?: string; redirected?: boolean } = {}): FakeResponse => ({
  status,
  ok: status >= 200 && status < 300,
  redirected: opts.redirected ?? false,
  headers: { get: (n) => (n.toLowerCase() === 'content-type' ? (opts.type ?? 'application/json; charset=utf-8') : null) },
  json: async () => body,
});

/** A LifeLog server that checks the token or the signature the way the real one does. */
function lifelog(token = TOKEN, opts: { proves?: boolean } = {}): Handler {
  const seen = new Set<string>();
  return (req) => {
    const u = new URL(req.url);
    if (u.pathname === '/health') {
      const nonce = u.searchParams.get('nonce');
      return reply(200, nonce && opts.proves !== false ? { ok: true, proof: healthProof(token, nonce) } : { ok: true });
    }
    let authorised = req.headers.Authorization === `Bearer ${token}`;
    const sig = req.headers['X-LifeLog-Signature'];
    if (sig) {
      const nonce = req.headers['X-LifeLog-Nonce'];
      const base = requestBase(req.method, u.pathname + u.search, req.headers['X-LifeLog-Time'], nonce, sha256Hex(req.body));
      authorised = sig === hmacHex(token, base) && !seen.has(nonce);
      seen.add(nonce);
    }
    if (!authorised) return reply(401, { error: 'unauthorized' });
    return reply(200, { path: u.pathname, ok: true });
  };
}

let sent: Sent[] = [];
let hosts: Record<string, Handler> = {};

beforeEach(() => {
  sent = [];
  mockKv.clear();
  hosts = { [TAILSCALE]: lifelog(), [HOME]: lifelog() };
  globalThis.fetch = jest.fn(async (url: string, init: RequestInit = {}) => {
    const req: Sent = {
      url,
      method: init.method ?? 'GET',
      headers: { ...(init.headers as Record<string, string>) },
      body: typeof init.body === 'string' ? init.body : '',
    };
    sent.push(req);
    const handler = hosts[new URL(url).origin];
    const res = handler ? handler(req) : 'unreachable';
    if (res === 'unreachable') throw new TypeError('Network request failed');
    // Like expo/fetch: with redirect: 'error', a redirect fails the request instead of being followed.
    if (res.redirected && init.redirect === 'error') throw new TypeError("Redirect is not allowed when redirect mode is 'error'");
    return res;
  }) as unknown as typeof fetch;
});

const sentTo = (origin: string) => sent.filter((r) => r.url.startsWith(origin));
const mentionsToken = (r: Sent) => JSON.stringify(r).includes(TOKEN);

// ---- tests ----

describe('Tailscale (HTTPS) address', () => {
  test('gets the token as a Bearer header and nothing else', async () => {
    const { base } = await serverFetch(settings({ lanUrl: '' }), '/api/stats');
    expect(base).toBe(TAILSCALE);
    expect(sent).toHaveLength(1);
    expect(sent[0].headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(sent[0].headers['X-LifeLog-Signature']).toBeUndefined();
  });
});

describe('home network (plain HTTP) address', () => {
  test('must prove it is your server, then gets a signed request, never the token', async () => {
    const { base, res } = await serverFetch(settings({ serverUrl: '' }), '/api/stats');
    expect(base).toBe(HOME);
    expect(await res.json()).toEqual({ path: '/api/stats', ok: true });

    expect(sent.map((r) => new URL(r.url).pathname)).toEqual(['/health', '/api/stats']);
    expect(new URL(sent[0].url).searchParams.get('nonce')).toMatch(/^[0-9a-f]{32}$/);
    expect(sent[1].headers['X-LifeLog-Signature']).toMatch(/^[0-9a-f]{64}$/);
    for (const r of sent) {
      expect(r.headers.Authorization).toBeUndefined();
      expect(mentionsToken(r)).toBe(false);
    }
  });

  test('a signed upload covers the body', async () => {
    const body = JSON.stringify({ device: 'iphone', points: [{ ts: 1, lat: -27.4, lon: 153 }] });
    const { res } = await serverFetch(settings({ serverUrl: '' }), '/api/points', { method: 'POST', body });
    expect(res.status).toBe(200);
    const upload = sentTo(HOME)[1];
    expect(upload.body).toBe(body);
    expect(upload.method).toBe('POST');
  });

  test('uses a fresh random challenge and nonce every time', async () => {
    await serverFetch(settings({ serverUrl: '' }), '/api/stats');
    await serverFetch(settings({ serverUrl: '' }), '/api/stats');
    const nonces = sent.map((r) => (r.url.includes('/health') ? new URL(r.url).searchParams.get('nonce') : r.headers['X-LifeLog-Nonce']));
    expect(new Set(nonces).size).toBe(4);
  });

  test.each([
    ['someone else\'s server (other token)', lifelog('b'.repeat(64))],
    ['a device that answers /health with a made-up proof', () => reply(200, { ok: true, proof: '0'.repeat(64) })],
    ['a web page', () => reply(200, '<html>', { type: 'text/html' })],
    ['a JSON service that is not LifeLog', () => reply(200, { status: 'up' })],
  ])('on another network, %s gets nothing, and Tailscale is used instead', async (_name, impostor) => {
    hosts[HOME] = impostor as Handler;
    mockKv.set('lastGoodUrl', HOME); // the home address worked last time, so it's tried first
    const { base } = await serverFetch(settings(), '/api/points', { method: 'POST', body: '{"points":[]}' });
    expect(base).toBe(TAILSCALE);
    const toImpostor = sentTo(HOME);
    expect(toImpostor.map((r) => new URL(r.url).pathname)).toEqual(['/health']);
    expect(toImpostor.some(mentionsToken)).toBe(false);
    expect(toImpostor[0].body).toBe('');
  });

  test('an older LifeLog server that cannot prove itself is skipped, with advice to update it', async () => {
    hosts[HOME] = lifelog(TOKEN, { proves: false });
    await expect(serverFetch(settings({ serverUrl: '' }), '/api/stats')).rejects.toThrow(/update and restart it/);
    expect(sentTo(HOME)).toHaveLength(1);
  });

  test('a wrong token in the app shows up as "couldn\'t prove", without sending the token', async () => {
    const err = await fetchFrom(HOME, settings({ apiToken: 'c'.repeat(64) }), '/api/stats').catch((e) => e);
    expect(err).toBeInstanceOf(NotYourServer);
    expect(err.message).toMatch(/wrong token/);
    expect(sent).toHaveLength(1);
  });
});

describe('choosing an address', () => {
  test('tries the address that worked last time first, and remembers the one that answers', async () => {
    mockKv.set('lastGoodUrl', HOME);
    await serverFetch(settings(), '/api/stats');
    expect(sent[0].url.startsWith(HOME)).toBe(true);

    hosts[HOME] = () => 'unreachable';
    const { base } = await serverFetch(settings(), '/api/stats');
    expect(base).toBe(TAILSCALE);
    expect(mockKv.get('lastGoodUrl')).toBe(TAILSCALE);
  });

  test('a Wi-Fi sign-in page (redirect) is skipped', async () => {
    hosts[TAILSCALE] = () => reply(200, {}, { redirected: true });
    const { base } = await serverFetch(settings(), '/api/stats');
    expect(base).toBe(HOME);
  });

  test('redirects are never followed, so an upload never goes where one points', async () => {
    hosts[TAILSCALE] = () => reply(200, {}, { redirected: true });
    hosts[HOME] = () => reply(200, {}, { redirected: true });
    const err = await serverFetch(settings(), '/api/points', { method: 'POST', body: '{"points":[]}' }).catch((e) => e);
    expect(err.message).toMatch(/redirected somewhere else/);
    const calls = (globalThis.fetch as jest.Mock).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    for (const [, init] of calls) expect(init.redirect).toBe('error');
  });

  test('when nothing answers, says why for each address', async () => {
    hosts = {};
    await expect(serverFetch(settings(), '/api/stats')).rejects.toThrow(
      `Server not reachable. ${TAILSCALE}: Network request failed · ${HOME}: Network request failed`,
    );
  });

  test('not set up yet', async () => {
    await expect(serverFetch(settings({ serverUrl: '', lanUrl: ' ' }), '/api/stats')).rejects.toThrow(ServerError);
    expect(sent).toHaveLength(0);
  });
});

describe('server answers', () => {
  test('a refused token stops there (the other address has the same token)', async () => {
    const err = await serverFetch(settings({ apiToken: 'wrong' }), '/api/stats').catch((e) => e);
    expect(err).toBeInstanceOf(ServerError);
    expect(err.message).toBe('Server rejected the API token.');
    expect(sent).toHaveLength(1);
  });

  test('too many wrong tokens', async () => {
    hosts[TAILSCALE] = () => reply(429, { error: 'too many' });
    await expect(serverFetch(settings(), '/api/stats')).rejects.toThrow(/too many wrong tokens/);
  });

  test('a missing endpoint means the server needs updating', async () => {
    hosts[TAILSCALE] = () => reply(404, { error: 'unknown endpoint' });
    await expect(serverFetch(settings(), '/api/heatmap?from=1')).rejects.toThrow(/doesn't have \/api\/heatmap\)/);
  });

  test('a very old server that answers unknown paths with a web page also means updating', async () => {
    hosts[TAILSCALE] = (req) => (req.url.endsWith('/health') ? reply(200, { ok: true }) : reply(404, 'Cannot GET', { type: 'text/html' }));
    await expect(serverFetch(settings({ lanUrl: '' }), '/api/places')).rejects.toThrow(/older than this app/);
  });

  test('other server errors', async () => {
    hosts[TAILSCALE] = () => reply(500, { error: 'boom' });
    await expect(serverFetch(settings(), '/api/stats')).rejects.toThrow('Server error 500');
  });
});

describe('fetchWithTimeout', () => {
  test('gives up after the time limit', async () => {
    globalThis.fetch = jest.fn(
      (_url: string, init: RequestInit) =>
        new Promise((_res, rej) => {
          init.signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        }),
    ) as unknown as typeof fetch;
    await expect(fetchWithTimeout('http://slow', {}, 20)).rejects.toThrow('no response');
  });
});
