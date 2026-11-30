import * as Location from 'expo-location';
import { Linking } from 'react-native';
import { setKv } from './queue';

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
  // Let the OS batch updates while in the background (saves battery).
  deferredUpdatesInterval: 60_000,
  deferredUpdatesDistance: 100,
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

export async function startTracking() {
  await Location.startLocationUpdatesAsync(LOCATION_TASK, TRACKING_OPTIONS);
  await setKv('trackingEnabled', '1');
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
