/**
 * Background tasks. This file must be imported at app start-up (see src/app/_layout.tsx):
 * when iOS/Android wakes the app in the background, no screens are mounted, so the
 * tasks have to be defined at module load time.
 */
import * as Battery from 'expo-battery';
import type { LocationObject } from 'expo-location';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { enqueue, getKv, setKv } from './queue';
import { syncIfDue } from './sync';
import { GEOFENCE_TASK, LOCATION_TASK, moveSafetyFence, startTracking } from './tracking';

TaskManager.defineTask<{ locations: LocationObject[] }>(LOCATION_TASK, async ({ data, error }) => {
  if (error) {
    await setKv('lastTaskError', `${new Date().toISOString()} ${error.message}`);
    return;
  }
  const locations = data?.locations ?? [];
  if (!locations.length) return;

  let battery: number | null = null;
  try {
    const b = await Battery.getBatteryLevelAsync();
    battery = b >= 0 ? b : null;
  } catch {}

  await enqueue(
    locations.map((l) => ({
      ts: l.timestamp,
      lat: l.coords.latitude,
      lon: l.coords.longitude,
      accuracy: l.coords.accuracy,
      altitude: l.coords.altitude,
      speed: l.coords.speed != null && l.coords.speed >= 0 ? l.coords.speed : null,
      heading: l.coords.heading != null && l.coords.heading >= 0 ? l.coords.heading : null,
      battery,
    })),
  );
  const latest = locations[locations.length - 1];
  await setKv('lastFix', String(latest.timestamp));

  try {
    const fence = JSON.parse((await getKv('fence')) ?? 'null') as { lat: number; lon: number } | null;
    if (!fence || metres(fence, { lat: latest.coords.latitude, lon: latest.coords.longitude }) > 150) {
      await moveSafetyFence(latest.coords.latitude, latest.coords.longitude);
    }
  } catch (e) {
    await setKv('lastTaskError', `fence: ${(e as Error).message}`);
  }

  await syncIfDue();
});

TaskManager.defineTask<{ eventType: Location.GeofencingEventType }>(GEOFENCE_TASK, async ({ data, error }) => {
  if (error || data?.eventType !== Location.GeofencingEventType.Exit) return;
  // We left the safety fence. If tracking was stopped by the OS (e.g. app swiped away), restart it.
  try {
    if ((await getKv('trackingEnabled')) === '1' && !(await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK))) {
      await startTracking();
      await setKv('lastRelaunch', String(Date.now()));
    }
  } catch (e) {
    await setKv('lastTaskError', `relaunch: ${(e as Error).message}`);
  }
});

function metres(a: { lat: number; lon: number }, b: { lat: number; lon: number }) {
  const R = 6371000;
  const r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r;
  const dLon = (b.lon - a.lon) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
