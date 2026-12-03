import type { ServerSettings } from './settings';

/**
 * Reads the "setup block" the server prints with `npm run phone-setup`:
 *
 *   LifeLog setup
 *   server=https://dell.your-tailnet.ts.net
 *   home=http://192.168.20.10:8787
 *   token=abc123...
 *
 * Also accepts `key: value`, a JSON object with the same keys (or the app's own names:
 * serverUrl, lanUrl, apiToken, deviceName), and API_TOKEN=... copied straight from the server's .env.
 * Lines it doesn't recognise are ignored, so a pasted email or note with extra text is fine.
 */
export function parseSetupBlock(text: string): Partial<ServerSettings> {
  const out: Partial<ServerSettings> = {};
  const set = (key: string, value: unknown) => {
    if (typeof value !== 'string' || !value.trim()) return;
    const v = value.trim().replace(/^["']|["']$/g, '');
    const k = key.toLowerCase().replace(/[^a-z]/g, '');
    if (['server', 'serverurl', 'tailscale', 'url'].includes(k)) out.serverUrl = v;
    else if (['home', 'lan', 'lanurl', 'homeurl', 'homenetwork'].includes(k)) out.lanUrl = v;
    else if (['token', 'apitoken'].includes(k)) out.apiToken = v;
    else if (['device', 'devicename'].includes(k)) out.deviceName = v;
  };

  const trimmed = text.trim();
  const json = trimmed.match(/\{[\s\S]*\}/);
  if (json) {
    try {
      const obj = JSON.parse(json[0]);
      if (obj && typeof obj === 'object') for (const [k, v] of Object.entries(obj)) set(k, v);
      if (out.apiToken) return out;
    } catch {
      // Not JSON after all: fall through to line-by-line.
    }
  }

  for (const line of trimmed.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_ ]+?)\s*[=:]\s*(\S.*?)\s*$/);
    if (m) set(m[1], m[2]);
  }
  return out;
}

/** What's wrong with a parsed block, or null if it's usable. */
export function setupProblem(s: Partial<ServerSettings>): string | null {
  if (!s.apiToken) return 'No token found. The block needs a line like  token=…';
  if (!s.serverUrl && !s.lanUrl) return 'No server address found. The block needs  server=https://…  or  home=http://…';
  for (const url of [s.serverUrl, s.lanUrl]) {
    if (url && !/^https?:\/\/\S+$/i.test(url)) return `"${url}" doesn't look like an address (it should start with http:// or https://).`;
  }
  return null;
}
