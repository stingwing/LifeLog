// Must be first: registers background tasks before anything else runs.
import '../features/location/tasks';

import { Tabs } from 'expo-router';
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { syncOnOpen } from '../features/location/sync';

// The Timeline is the home screen (index.tsx), so it's the first tab and the one the app opens on.
export default function RootLayout() {
  // Upload whenever the app is opened or brought back to the front (background launches by iOS don't count).
  useEffect(() => {
    if (AppState.currentState === 'active') syncOnOpen().catch(() => {});
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') syncOnOpen().catch(() => {});
    });
    return () => sub.remove();
  }, []);

  return (
    <Tabs screenOptions={{ headerTitleAlign: 'center' }}>
      <Tabs.Screen name="index" options={{ title: 'Timeline' }} />
      <Tabs.Screen name="location" options={{ title: 'Location' }} />
      <Tabs.Screen name="settings" options={{ title: 'Settings' }} />
    </Tabs>
  );
}
