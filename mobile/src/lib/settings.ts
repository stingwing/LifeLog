import * as SecureStore from 'expo-secure-store';

// AFTER_FIRST_UNLOCK so background tasks can read these while the phone is locked.
const opts: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK };

export interface ServerSettings {
  serverUrl: string; // e.g. http://dell.tailnet-name.ts.net:8787
  apiToken: string;
  deviceName: string;
}

const KEYS = { serverUrl: 'serverUrl', apiToken: 'apiToken', deviceName: 'deviceName' } as const;

export async function getSettings(): Promise<ServerSettings> {
  const [serverUrl, apiToken, deviceName] = await Promise.all([
    SecureStore.getItemAsync(KEYS.serverUrl, opts),
    SecureStore.getItemAsync(KEYS.apiToken, opts),
    SecureStore.getItemAsync(KEYS.deviceName, opts),
  ]);
  return { serverUrl: serverUrl ?? '', apiToken: apiToken ?? '', deviceName: deviceName ?? 'iphone' };
}

export async function saveSettings(s: ServerSettings): Promise<void> {
  await Promise.all([
    SecureStore.setItemAsync(KEYS.serverUrl, s.serverUrl.trim().replace(/\/+$/, ''), opts),
    SecureStore.setItemAsync(KEYS.apiToken, s.apiToken.trim(), opts),
    SecureStore.setItemAsync(KEYS.deviceName, s.deviceName.trim() || 'iphone', opts),
  ]);
}
