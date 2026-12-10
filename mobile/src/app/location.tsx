import { router, useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { Alert, ScrollView, Text } from 'react-native';
import { getKv, historyStats, queueSize } from '../features/location/queue';
import { syncNow } from '../features/location/sync';
import {
  isTracking,
  permissionState,
  requestPermissions,
  startTracking,
  stopTracking,
  trackingMode,
  TRACKING_MODE_TEXT,
  type PermissionState,
  type TrackingMode,
} from '../features/location/tracking';
import { Button, Card, Row, useTheme } from '../lib/ui';

interface Status {
  tracking: boolean;
  permission: PermissionState;
  queued: number;
  lastFix: number;
  lastSyncOk: number;
  lastSyncError: string;
  lastTaskError: string;
  stored: number;
  mode: TrackingMode;
  extrasError: string;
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

  // Counting the whole history reads every stored point, so it's done when the tab is opened, not every 5 s.
  const stored = useRef(0);

  const refresh = useCallback(async (countHistory = false) => {
    const [tracking, permission, queued, lastFix, lastSyncOk, lastSyncError, lastTaskError, history, mode, extrasError] = await Promise.all([
      isTracking(),
      permissionState(),
      queueSize(),
      getKv('lastFix'),
      getKv('lastSyncOk'),
      getKv('lastSyncError'),
      getKv('lastTaskError'),
      countHistory ? historyStats() : null,
      trackingMode(),
      getKv('lastExtrasError'),
    ]);
    if (history) stored.current = history.total;
    setS({
      tracking,
      permission,
      queued,
      stored: stored.current,
      lastFix: Number(lastFix ?? 0),
      lastSyncOk: Number(lastSyncOk ?? 0),
      lastSyncError: lastSyncError ?? '',
      lastTaskError: lastTaskError ?? '',
      mode,
      extrasError: extrasError ?? '',
    });
  }, []);

  useFocusEffect(
    useCallback(() => {
      refresh(true);
      const id = setInterval(() => refresh(), 5000);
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
        {s.tracking && <Row label="Tracking" value={TRACKING_MODE_TEXT[s.mode]} />}
        <Row label="Last location" value={ago(s.lastFix)} />
      </Card>

      <Card>
        <Row label="Stored on this phone" value={s.stored.toLocaleString()} />
        <Row label="Waiting to upload" value={String(s.queued)} />
        <Row label="Last upload" value={ago(s.lastSyncOk)} />
        {!!s.lastSyncError && <Row label="Upload problem" value={s.lastSyncError} tone="danger" />}
        {!!s.extrasError && <Row label="Sync note" value={s.extrasError} />}
        {!!s.lastTaskError && <Row label="Background note" value={s.lastTaskError} />}
      </Card>

      <Button title={s.tracking ? 'Stop recording' : 'Start recording'} kind={s.tracking ? 'danger' : 'primary'} onPress={toggle} disabled={busy} />
      <Button title="Upload now" kind="secondary" onPress={sync} disabled={busy} />
      <Button title="Open my timeline" kind="secondary" onPress={() => router.navigate('/')} />

      <Text style={{ color: t.muted, fontSize: 13, marginTop: 8, lineHeight: 18 }}>
        Every point stays on this phone and is also sent to your server, which confirms each one, so being offline
        or away from home loses nothing.
      </Text>
    </ScrollView>
  );
}
