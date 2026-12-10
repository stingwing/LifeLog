import { getRandomBytes } from 'expo-crypto';
import { healthProof, signRequest, toHex } from '../../../shared/sign.js';
import { getKv, setKv } from '../features/location/queue';
import { cleanUrl, serverUrls, type ServerSettings } from './settings';

/** The home-network address answers in well under a second when we're home; away, don't wait long for it. */
const LAN_TIMEOUT_MS = 4_000;

/** Thrown when the server answered but refused or failed the request (trying another address won't help). */
export class ServerError extends Error {}

/** Thrown when something answered at a plain-HTTP address but couldn't prove it's your server. */
export class NotYourServer extends Error {}

const isPlainHttp = (base: string) => /^http:\/\//i.test(base);

/**
 * Makes sure a plain-HTTP address (the home network) is your server before anything is sent to it: on another
 * Wi-Fi network the same address can be someone else's device. Only a server that knows the token can answer
 * the random challenge.
 */
async function proveServer(base: string, token: string, ms: number) {
  const nonce = toHex(getRandomBytes(16));
  const res = await fetchWithTimeout(`${base}/health?nonce=${nonce}`, {}, ms);
  const body = (res.headers.get('content-type') ?? '').includes('application/json')
    ? ((await res.json().catch(() => null)) as { ok?: unknown; proof?: unknown } | null)
    : null;
  if (body?.ok !== true) throw new NotYourServer("answered, but it isn't the LifeLog server");
  if (typeof body.proof !== 'string') {
    throw new NotYourServer("is a LifeLog server that can't prove it's yours yet: update and restart it (see the README)");
  }
  if (body.proof !== healthProof(token, nonce)) {
    throw new NotYourServer("answered, but couldn't prove it's your server (wrong token, or someone else's device)");
  }
}

/**
 * Calls one address. HTTPS addresses (Tailscale) get the token as usual. Plain-HTTP addresses must first prove
 * they're your server, and then get a signed request instead of the token, so the token never crosses the
 * home network where others could read it.
 */
export async function fetchFrom(base: string, s: ServerSettings, path: string, init: RequestInit = {}, ms = 15_000) {
  const token = s.apiToken.trim();
  const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
  if (isPlainHttp(base)) {
    await proveServer(base, token, ms);
    const body = typeof init.body === 'string' ? init.body : '';
    Object.assign(headers, signRequest(token, init.method ?? 'GET', path, body, Date.now(), toHex(getRandomBytes(16))));
  } else {
    headers.Authorization = `Bearer ${token}`;
  }
  return fetchWithTimeout(`${base}${path}`, { ...init, headers }, ms);
}

/**
 * Calls the server, trying each configured address (Tailscale, home network) until one answers.
 * The address that answered last time is tried first, so the usual case costs one request (two at home).
 */
export async function serverFetch(s: ServerSettings, path: string, init: RequestInit = {}, timeoutMs = 15_000) {
  const urls = serverUrls(s);
  if (!urls.length) throw new ServerError('Server not set up yet (Settings tab).');
  const last = await getKv('lastGoodUrl');
  if (last && urls.includes(last)) urls.sort((a, b) => Number(b === last) - Number(a === last));

  const lan = cleanUrl(s.lanUrl);
  const failures: string[] = [];
  for (const base of urls) {
    let res: Response;
    try {
      const ms = base === lan ? Math.min(timeoutMs, LAN_TIMEOUT_MS) : timeoutMs;
      res = await fetchFrom(base, s, path, init, ms);
    } catch (e) {
      failures.push(`${base}: ${(e as Error).message}`);
      continue; // Unreachable from here: try the next address.
    }
    // Our server always answers in JSON and never redirects. Anything else (a Wi-Fi sign-in page, some other
    // device at the same home address on a different network) isn't our server: try the next address.
    if (res.redirected || !(res.headers.get('content-type') ?? '').includes('application/json')) {
      // Older servers answer requests they don't know with a web page. If /health answers like ours does,
      // it is our server, just one without this feature yet.
      if (res.status === 404 && !res.redirected && (await isLifeLog(base))) throw outdated(path);
      failures.push(`${base}: answered, but it isn't the LifeLog server`);
      continue;
    }
    if (res.status === 401) throw new ServerError('Server rejected the API token.');
    if (res.status === 429) throw new ServerError('Server is refusing for now: too many wrong tokens recently. Try again in 10 minutes.');
    if (res.status === 404) throw outdated(path);
    if (!res.ok) throw new ServerError(`Server error ${res.status}`);
    if (base !== last) await setKv('lastGoodUrl', base);
    return { res, base };
  }
  throw new Error(`Server not reachable. ${failures.join(' · ')}`);
}

function outdated(path: string) {
  const name = path.split('?')[0];
  return new ServerError(`The server is older than this app (it doesn't have ${name}). Update and restart it (see the README).`);
}

/** Whether a LifeLog server answers at this address (its /health reply is JSON with ok: true). */
async function isLifeLog(base: string) {
  try {
    const res = await fetchWithTimeout(`${base}/health`, {}, 5_000);
    if (!(res.headers.get('content-type') ?? '').includes('application/json')) return false;
    return ((await res.json()) as { ok?: unknown })?.ok === true;
  } catch {
    return false;
  }
}


/**
 * One request, given up after `ms`. Redirects are never followed: our server never redirects, and following one
 * would send the request (its body: your locations) to wherever the redirect points, such as a Wi-Fi sign-in page.
 */
export async function fetchWithTimeout(url: string, init: RequestInit, ms: number) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, redirect: 'error', signal: ctrl.signal });
  } catch (e) {
    const { name, message } = e as Error;
    if (name === 'AbortError') throw new Error('no response');
    throw new Error(/redirect/i.test(message) ? "redirected somewhere else (a Wi-Fi sign-in page?), so it isn't the LifeLog server" : message);
  } finally {
    clearTimeout(t);
  }
}
