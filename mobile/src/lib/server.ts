import { getKv, setKv } from '../features/location/queue';
import { cleanUrl, serverUrls, type ServerSettings } from './settings';

/** The home-network address answers in well under a second when we're home; away, don't wait long for it. */
const LAN_TIMEOUT_MS = 4_000;

/** Thrown when the server answered but refused or failed the request (trying another address won't help). */
export class ServerError extends Error {}

/**
 * Calls the server, trying each configured address (Tailscale, home network) until one answers.
 * The address that answered last time is tried first, so the usual case costs one request.
 */
export async function serverFetch(s: ServerSettings, path: string, init: RequestInit = {}, timeoutMs = 15_000) {
  const urls = serverUrls(s);
  if (!urls.length) throw new ServerError('Server not set up yet (Settings tab).');
  const last = await getKv('lastGoodUrl');
  if (last && urls.includes(last)) urls.sort((a, b) => Number(b === last) - Number(a === last));

  const headers = { ...(init.headers as Record<string, string>), Authorization: `Bearer ${s.apiToken.trim()}` };
  const lan = cleanUrl(s.lanUrl);
  const failures: string[] = [];
  for (const base of urls) {
    let res: Response;
    try {
      const ms = base === lan ? Math.min(timeoutMs, LAN_TIMEOUT_MS) : timeoutMs;
      res = await fetchWithTimeout(`${base}${path}`, { ...init, headers }, ms);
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


export async function fetchWithTimeout(url: string, init: RequestInit, ms: number) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (e) {
    throw new Error((e as Error).name === 'AbortError' ? 'no response' : (e as Error).message);
  } finally {
    clearTimeout(t);
  }
}
