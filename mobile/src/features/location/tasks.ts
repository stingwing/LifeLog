/**
 * Background tasks. This file must be imported at app start-up (see src/app/_layout.tsx):
 * when iOS/Android wakes the app in the background, no screens are mounted, so the
 * tasks have to be defined at module load time.
 */
import * as Battery from 'expo-battery';
import type { LocationObject } from 'expo-location';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { AppState } from 'react-native';
import { metres } from '../../../../shared/geo.ts';
import { applyZones } from '../../../../shared/privacy.ts';
import { getZones } from '../history/store';
import { enqueue, getKv, logDiag, setKv, type HistoryPoint } from './queue';
import { syncIfDue } from './sync';
import {
  GEOFENCE_TASK,
  LOCATION_TASK,
  moveSafetyFence,
  movingMode,
  setTrackingMode,
  startTracking,
  trackingMode,
} from './tracking';

/** Staying within this distance for STILL_AFTER_MS switches to low-power tracking. */
const STILL_RADIUS_M = 100;
const STILL_AFTER_MS = 10 * 60_000;
/** In low-power mode fixes are coarse (Accuracy.Low); vaguer than this they can't show a move at all. */
const COARSE_MAX_ACCURACY_M = 1500;
/** The safety fence is 200 m across; a vaguer fix than this can't say where to put it. */
const FENCE_MAX_ACCURACY_M = 100;

// Each time iOS starts the app (often in the background, to hand over locations), note it: launches in the
// middle of a drive mean the app had been stopped, which is what leaves gaps in recording.
logDiag('launch', { state: AppState.currentState });

TaskManager.defineTask<{ locations: LocationObject[] }>(LOCATION_TASK, async ({ data, error }) => {
  const began = Date.now();
  if (error) {
    await setKv('lastTaskError', `${new Date().toISOString()} ${error.message}`);
    await logDiag('error', error.message);
    return;
  }
  const locations = data?.locations ?? [];
  if (!locations.length) return;

  let battery: number | null = null;
  let charging = false;
  try {
    const b = await Battery.getBatteryLevelAsync();
    battery = b >= 0 ? b : null;
    const state = await Battery.getBatteryStateAsync();
    charging = state === Battery.BatteryState.CHARGING || state === Battery.BatteryState.FULL;
  } catch {}

  const raw: HistoryPoint[] = locations.map((l) => ({
    ts: l.timestamp,
    lat: l.coords.latitude,
    lon: l.coords.longitude,
    accuracy: l.coords.accuracy,
    altitude: l.coords.altitude,
    speed: l.coords.speed != null && l.coords.speed >= 0 ? l.coords.speed : null,
    heading: l.coords.heading != null && l.coords.heading >= 0 ? l.coords.heading : null,
    battery,
  }));

  // Private zones are applied before anything is stored or uploaded. If they can't be read, this batch is
  // dropped rather than stored unfiltered.
  let zones: Awaited<ReturnType<typeof getZones>> | null = null;
  for (let attempt = 0; attempt < 2 && !zones; attempt++) {
    try {
      zones = await getZones();
    } catch (e) {
      if (attempt) await setKv('lastTaskError', `zones: ${(e as Error).message} (points skipped)`).catch(() => {});
    }
  }
  const zoneList = zones;
  const added = zoneList ? await enqueue(raw.map((p) => applyZones(p, zoneList)).filter((p): p is HistoryPoint => p !== null)) : 0;

  const latest = locations[locations.length - 1];
  await setKv('lastFix', String(latest.timestamp));

  try {
    // Only a fairly precise fix moves the fence: the coarse fixes of low-power mode can land kilometres away,
    // and a fence put there wouldn't notice you leaving.
    const precise = [...locations].reverse().find((l) => (l.coords.accuracy ?? 0) <= FENCE_MAX_ACCURACY_M);
    const fence = JSON.parse((await getKv('fence')) ?? 'null') as { lat: number; lon: number } | null;
    if (precise && (!fence || metres(fence, { lat: precise.coords.latitude, lon: precise.coords.longitude }) > 150)) {
      await moveSafetyFence(precise.coords.latitude, precise.coords.longitude);
    }
  } catch (e) {
    await setKv('lastTaskError', `fence: ${(e as Error).message}`);
  }

  try {
    await adjustTracking(locations, battery, charging);
  } catch (e) {
    await setKv('lastTaskError', `mode: ${(e as Error).message}`);
  }

  await syncIfDue();
  await logDiag('batch', {
    n: locations.length,
    added,
    from: locations[0].timestamp,
    to: latest.timestamp,
    mode: await trackingMode(),
    state: AppState.currentState,
    ms: Date.now() - began,
  });
});

/**
 * Battery-aware tracking: drop to coarse, infrequent updates when you've stayed put or the battery is low,
 * and go back to the moving mode as soon as you clearly move. While moving, the accuracy settings decide
 * between normal, high, and high-on-foot-or-bike (see movingMode).
 */
async function adjustTracking(locations: LocationObject[], battery: number | null, charging: boolean) {
  const current = await trackingMode();
  const low = battery != null && !charging && (current === 'saver' ? battery < 0.25 : battery < 0.2);
  if (low) return setTrackingMode('saver');
  if (current === 'saver') {
    // Battery is fine again. Saver's coarse fixes say nothing about staying put, so start the check afresh.
    await setKv('stillAnchor', 'null');
    return setTrackingMode(await movingMode());
  }

  // Where we've been since `anchor.ts`, within STILL_RADIUS_M. In normal mode only fairly precise fixes count;
  // in still mode fixes are coarse, so accept them and only count a move clearly beyond their accuracy.
  const coarse = current === 'still';
  let anchor = JSON.parse((await getKv('stillAnchor')) ?? 'null') as { lat: number; lon: number; ts: number } | null;
  let moved = false;
  for (const l of locations) {
    const acc = l.coords.accuracy ?? 0;
    if (acc > (coarse ? COARSE_MAX_ACCURACY_M : STILL_RADIUS_M)) continue;
    const here = { lat: l.coords.latitude, lon: l.coords.longitude };
    if (!anchor || metres(anchor, here) > STILL_RADIUS_M + (coarse ? acc : Math.min(acc, 50))) {
      anchor = { ...here, ts: l.timestamp };
      moved = true;
    }
  }
  if (anchor) await setKv('stillAnchor', JSON.stringify(anchor));

  const latest = locations[locations.length - 1];
  if (current === 'still') {
    if (moved) return setTrackingMode(await movingMode());
    return;
  }
  if (anchor && latest.timestamp - anchor.ts >= STILL_AFTER_MS) return setTrackingMode('still');
  // Still moving: switch between normal and high accuracy as the settings and the motion sensors say.
  return setTrackingMode(await movingMode());
}

TaskManager.defineTask<{ eventType: Location.GeofencingEventType }>(GEOFENCE_TASK, async ({ data, error }) => {
  if (error || data?.eventType !== Location.GeofencingEventType.Exit) return;
  try {
    await logDiag('fence-exit', { state: AppState.currentState, tracking: await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK) });
    if ((await getKv('trackingEnabled')) !== '1') return;
    if (!(await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK))) {
      // We left the safety fence and tracking had been stopped by the OS (e.g. app swiped away): restart it.
      await startTracking();
      await setKv('lastRelaunch', String(Date.now()));
    } else if ((await trackingMode()) === 'still') {
      // We were in low-power mode and have now left: back to the moving mode, and start a new "still" check.
      await setKv('stillAnchor', 'null');
      await setTrackingMode(await movingMode());
    }
  } catch (e) {
    await setKv('lastTaskError', `relaunch: ${(e as Error).message}`);
  }
});
