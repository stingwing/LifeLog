import * as SecureStore from 'expo-secure-store';

// AFTER_FIRST_UNLOCK so background tasks can read these while the phone is locked.
const opts: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK };

export interface ServerSettings {
  serverUrl: string; // Tailscale address, works anywhere, e.g. https://dell.tailnet-name.ts.net
  lanUrl: string; // optional home-network address, e.g. http://192.168.20.10:8787
  apiToken: string;
  deviceName: string;
}

const KEYS = { serverUrl: 'serverUrl', lanUrl: 'lanUrl', apiToken: 'apiToken', deviceName: 'deviceName' } as const;

export function cleanUrl(url: string) {
  return url.trim().replace(/\/+$/, '');
}

export async function getSettings(): Promise<ServerSettings> {
  const [serverUrl, lanUrl, apiToken, deviceName] = await Promise.all([
    SecureStore.getItemAsync(KEYS.serverUrl, opts),
    SecureStore.getItemAsync(KEYS.lanUrl, opts),
    SecureStore.getItemAsync(KEYS.apiToken, opts),
    SecureStore.getItemAsync(KEYS.deviceName, opts),
  ]);
  return {
    serverUrl: serverUrl ?? '',
    lanUrl: lanUrl ?? '',
    apiToken: apiToken ?? '',
    deviceName: deviceName ?? 'iphone',
  };
}

export async function saveSettings(s: ServerSettings): Promise<void> {
  await Promise.all([
    SecureStore.setItemAsync(KEYS.serverUrl, cleanUrl(s.serverUrl), opts),
    SecureStore.setItemAsync(KEYS.lanUrl, cleanUrl(s.lanUrl), opts),
    SecureStore.setItemAsync(KEYS.apiToken, s.apiToken.trim(), opts),
    SecureStore.setItemAsync(KEYS.deviceName, s.deviceName.trim() || 'iphone', opts),
  ]);
}

/** The configured server addresses, without blanks or duplicates. */
export function serverUrls(s: Pick<ServerSettings, 'serverUrl' | 'lanUrl'>): string[] {
  return [...new Set([cleanUrl(s.serverUrl), cleanUrl(s.lanUrl)].filter(Boolean))];
}
