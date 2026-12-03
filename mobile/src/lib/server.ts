import { getKv, setKv } from '../features/location/queue';
import { serverUrls, type ServerSettings } from './settings';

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
  const failures: string[] = [];
  for (const base of urls) {
    let res: Response;
    try {
      res = await fetchWithTimeout(`${base}${path}`, { ...init, headers }, timeoutMs);
    } catch (e) {
      failures.push(`${base}: ${(e as Error).message}`);
      continue; // Unreachable from here: try the next address.
    }
    if (res.status === 401) throw new ServerError('Server rejected the API token.');
    if (!res.ok) throw new ServerError(`Server error ${res.status}`);
    if (base !== last) await setKv('lastGoodUrl', base);
    return { res, base };
  }
  throw new Error(`Server not reachable. ${failures.join(' · ')}`);
}

/** The address that answered most recently, for links like "Open my timeline". */
export async function preferredUrl(s: ServerSettings): Promise<string> {
  const urls = serverUrls(s);
  const last = await getKv('lastGoodUrl');
  return last && urls.includes(last) ? last : (urls[0] ?? '');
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
