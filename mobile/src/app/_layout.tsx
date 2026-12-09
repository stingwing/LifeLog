// Must be first: registers background tasks before anything else runs.
import '../features/location/tasks';

import { Tabs } from 'expo-router';

// The Timeline is the home screen (index.tsx), so it's the first tab and the one the app opens on.
export default function RootLayout() {
  return (
    <Tabs screenOptions={{ headerTitleAlign: 'center' }}>
      <Tabs.Screen name="index" options={{ title: 'Timeline' }} />
      <Tabs.Screen name="location" options={{ title: 'Location' }} />
      <Tabs.Screen name="settings" options={{ title: 'Settings' }} />
    </Tabs>
  );
}
