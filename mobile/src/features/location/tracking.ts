import * as Location from 'expo-location';
import { Linking } from 'react-native';
import { onFootOrBike } from '../motion';
import { getKv, logDiag, setKv } from './queue';

export const LOCATION_TASK = 'lifelog-location';
export const GEOFENCE_TASK = 'lifelog-geofence';

/**
 * Balanced accuracy (~100 m, Wi-Fi/cell assisted) with a 25 m distance filter. That's
 * plenty for a daily timeline and kind to the battery. Raise it to High if routes look rough.
 */
export const TRACKING_OPTIONS: Location.LocationTaskOptions = {
  accuracy: Location.Accuracy.Balanced,
  distanceInterval: 25,
  // Android only: also take a point at least every 5 min when stationary.
  timeInterval: 5 * 60_000,
  // Hand fixes over in small batches while in the background. They wait in memory until then, so if iOS stops
  // the app they're lost: a short wait keeps that loss small (it was 60 s / 100 m, which lost the end of drives).
  deferredUpdatesInterval: 15_000,
  deferredUpdatesDistance: 0,
  activityType: Location.ActivityType.Other,
  pausesUpdatesAutomatically: false,
  showsBackgroundLocationIndicator: false,
  foregroundService: {
    notificationTitle: 'LifeLog',
    notificationBody: 'Recording your location history',
    killServiceOnDestroy: false,
  },
};

export type PermissionState = 'ok' | 'needs-foreground' | 'needs-always' | 'denied';

export async function permissionState(): Promise<PermissionState> {
  const fg = await Location.getForegroundPermissionsAsync();
  if (!fg.granted) return fg.canAskAgain ? 'needs-foreground' : 'denied';
  const bg = await Location.getBackgroundPermissionsAsync();
  return bg.granted ? 'ok' : 'needs-always';
}

/** Ask for "While Using", then "Always". If iOS won't show the prompt again, open Settings. */
export async function requestPermissions(): Promise<PermissionState> {
  const fg = await Location.requestForegroundPermissionsAsync();
  if (!fg.granted) {
    if (!fg.canAskAgain) await Linking.openSettings();
    return permissionState();
  }
  const bg = await Location.requestBackgroundPermissionsAsync();
  if (!bg.granted) await Linking.openSettings();
  return permissionState();
}

export async function isTracking() {
  return Location.hasStartedLocationUpdatesAsync(LOCATION_TASK);
}

/**
 * normal: while moving (settings above).
 * high: while moving, with GPS ("Always use high accuracy" in Settings).
 * active: GPS, a small distance filter and iOS's fitness filtering, while the motion sensors say you're
 *   walking, running or cycling ("High accuracy on foot and by bike" in Settings).
 * still: you've stayed put for 10 minutes. Coarse, infrequent updates; the 200 m safety geofence and any
 *   clear move switch back straight away.
 * saver: battery under 20% and not charging. Coarse updates even while moving; routes are rougher.
 *   This wins over both high-accuracy settings.
 */
export type TrackingMode = 'normal' | 'high' | 'active' | 'still' | 'saver';

const MODE_OPTIONS: Record<TrackingMode, Location.LocationTaskOptions> = {
  normal: TRACKING_OPTIONS,
  high: {
    ...TRACKING_OPTIONS,
    accuracy: Location.Accuracy.High,
    distanceInterval: 15,
  },
  active: {
    ...TRACKING_OPTIONS,
    accuracy: Location.Accuracy.High,
    distanceInterval: 10,
    // Shorter batches, so switching back when you get in a car or on a train happens sooner.
    deferredUpdatesInterval: 10_000,
    deferredUpdatesDistance: 0,
    activityType: Location.ActivityType.Fitness,
  },
  still: {
    ...TRACKING_OPTIONS,
    // The coarsest setting (~3 km, cell towers only): just enough to keep recording going. Leaving is noticed by
    // the 200 m safety geofence, not by these fixes.
    accuracy: Location.Accuracy.Lowest,
    distanceInterval: 100,
    timeInterval: 15 * 60_000,
    deferredUpdatesInterval: 10 * 60_000,
    deferredUpdatesDistance: 250,
  },
  saver: {
    ...TRACKING_OPTIONS,
    accuracy: Location.Accuracy.Low,
    distanceInterval: 100,
    timeInterval: 10 * 60_000,
    deferredUpdatesInterval: 5 * 60_000,
    deferredUpdatesDistance: 500,
  },
};

export const TRACKING_MODE_TEXT: Record<TrackingMode, string> = {
  normal: 'Normal',
  high: 'High accuracy',
  active: 'High accuracy (on foot or bike)',
  still: 'Low power (staying put)',
  saver: 'Battery saver (battery low)',
};

// ---- accuracy settings (kept in the database so the background task can read them) ----

export interface AccuracyPrefs {
  /** GPS whenever moving. */
  alwaysHigh: boolean;
  /** GPS while the motion sensors say walking, running or cycling (needs motion detection). */
  highWhenActive: boolean;
}

export async function getAccuracyPrefs(): Promise<AccuracyPrefs> {
  const [a, b] = await Promise.all([getKv('alwaysHighAccuracy'), getKv('highAccuracyWhenActive')]);
  return { alwaysHigh: a === '1', highWhenActive: b === '1' };
}

/** Saves the settings and, if recording, applies them straight away (unless staying put or saving battery). */
export async function setAccuracyPrefs(p: AccuracyPrefs) {
  await setKv('alwaysHighAccuracy', p.alwaysHigh ? '1' : '0');
  await setKv('highAccuracyWhenActive', p.highWhenActive ? '1' : '0');
  const current = await trackingMode();
  if (current !== 'still' && current !== 'saver') await setTrackingMode(await movingMode());
}

/** The mode to use while moving, given the accuracy settings and (if needed) what the motion sensors say. */
export async function movingMode(): Promise<TrackingMode> {
  const prefs = await getAccuracyPrefs();
  if (prefs.highWhenActive) {
    try {
      if (await onFootOrBike()) return 'active';
    } catch {}
  }
  return prefs.alwaysHigh ? 'high' : 'normal';
}

export async function startTracking(mode?: TrackingMode) {
  mode ??= await movingMode();
  await Location.startLocationUpdatesAsync(LOCATION_TASK, MODE_OPTIONS[mode]);
  await setKv('trackingEnabled', '1');
  await setKv('trackingMode', mode);
}

/** Switches how often/precisely we record, if it isn't already set that way. Starting again replaces the options. */
export async function setTrackingMode(mode: TrackingMode) {
  const from = await getKv('trackingMode');
  if (from === mode) return;
  if ((await getKv('trackingEnabled')) !== '1') return;
  await logDiag('mode', { from, to: mode });
  await startTracking(mode);
}

export async function trackingMode(): Promise<TrackingMode> {
  return ((await getKv('trackingMode')) as TrackingMode | null) ?? 'normal';
}

export async function stopTracking() {
  await setKv('trackingEnabled', '0');
  if (await Location.hasStartedLocationUpdatesAsync(LOCATION_TASK)) {
    await Location.stopLocationUpdatesAsync(LOCATION_TASK);
  }
  if (await Location.hasStartedGeofencingAsync(GEOFENCE_TASK)) {
    await Location.stopGeofencingAsync(GEOFENCE_TASK);
  }
}

/**
 * iOS stops location updates if you swipe the app away, but it *will* relaunch the app
 * for a geofence event. So we keep one geofence around the latest position; leaving it
 * relaunches us in the background and the geofence task restarts tracking.
 */
export async function moveSafetyFence(lat: number, lon: number) {
  await Location.startGeofencingAsync(GEOFENCE_TASK, [
    { identifier: 'here', latitude: lat, longitude: lon, radius: 200, notifyOnEnter: false, notifyOnExit: true },
  ]);
  await setKv('fence', JSON.stringify({ lat, lon }));
}
