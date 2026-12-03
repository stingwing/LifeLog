import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { Alert, Linking, ScrollView, Text } from 'react-native';
import { getKv, queueSize } from '../features/location/queue';
import { syncNow } from '../features/location/sync';
import {
  isTracking,
  permissionState,
  requestPermissions,
  startTracking,
  stopTracking,
  type PermissionState,
} from '../features/location/tracking';
import { preferredUrl } from '../lib/server';
import { getSettings } from '../lib/settings';
import { Button, Card, Row, useTheme } from '../lib/ui';

interface Status {
  tracking: boolean;
  permission: PermissionState;
  queued: number;
  lastFix: number;
  lastSyncOk: number;
  lastSyncError: string;
  lastTaskError: string;
  serverUrl: string;
}

const PERMISSION_TEXT: Record<PermissionState, string> = {
  ok: 'Always',
  'needs-foreground': 'Not granted',
  'needs-always': 'While using only',
  denied: 'Denied',
};

function ago(ts: number) {
  if (!ts) return 'Never';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ts).toLocaleString();
}

export default function LocationScreen() {
  const t = useTheme();
  const [s, setS] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const [tracking, permission, queued, lastFix, lastSyncOk, lastSyncError, lastTaskError, settings] = await Promise.all([
      isTracking(),
      permissionState(),
      queueSize(),
      getKv('lastFix'),
      getKv('lastSyncOk'),
      getKv('lastSyncError'),
      getKv('lastTaskError'),
      getSettings(),
    ]);
    setS({
      tracking,
      permission,
      queued,
      lastFix: Number(lastFix ?? 0),
      lastSyncOk: Number(lastSyncOk ?? 0),
      lastSyncError: lastSyncError ?? '',
      lastTaskError: lastTaskError ?? '',
      serverUrl: await preferredUrl(settings),
    });
  }, []);

  useFocusEffect(
    useCallback(() => {
      refresh();
      const id = setInterval(refresh, 5000);
      return () => clearInterval(id);
    }, [refresh]),
  );

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      Alert.alert('Something went wrong', (e as Error).message);
    } finally {
      setBusy(false);
      refresh();
    }
  }

  async function toggle() {
    if (s?.tracking) return run(stopTracking);
    return run(async () => {
      const p = await requestPermissions();
      if (p !== 'ok') {
        Alert.alert(
          'Allow location "Always"',
          'To record your history in the background, set Location to "Always" for LifeLog in Settings.',
        );
        return;
      }
      await startTracking();
    });
  }

  async function sync() {
    await run(async () => {
      const r = await syncNow();
      Alert.alert(r.error ? 'Sync failed' : 'Synced', r.error ?? `Uploaded ${r.uploaded} points.`);
    });
  }

  if (!s) return null;

  return (
    <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={{ padding: 16 }}>
      <Card>
        <Row label="Recording" value={s.tracking ? 'On' : 'Off'} tone={s.tracking ? 'ok' : 'danger'} />
        <Row label="Permission" value={PERMISSION_TEXT[s.permission]} tone={s.permission === 'ok' ? 'ok' : 'danger'} />
        <Row label="Last location" value={ago(s.lastFix)} />
      </Card>

      <Card>
        <Row label="Waiting to upload" value={String(s.queued)} />
        <Row label="Last upload" value={ago(s.lastSyncOk)} />
        {!!s.lastSyncError && <Row label="Upload problem" value={s.lastSyncError} tone="danger" />}
        {!!s.lastTaskError && <Row label="Background note" value={s.lastTaskError} />}
      </Card>

      <Button title={s.tracking ? 'Stop recording' : 'Start recording'} kind={s.tracking ? 'danger' : 'primary'} onPress={toggle} disabled={busy} />
      <Button title="Upload now" kind="secondary" onPress={sync} disabled={busy} />
      <Button title="Open my timeline" kind="secondary" onPress={() => Linking.openURL(s.serverUrl)} disabled={!s.serverUrl} />

      <Text style={{ color: t.muted, fontSize: 13, marginTop: 8, lineHeight: 18 }}>
        Points are stored on the phone first and only deleted once your server confirms it has them, so being offline
        or away from home loses nothing.
      </Text>
    </ScrollView>
  );
}
