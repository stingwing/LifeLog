// Must be first: registers background tasks before anything else runs.
import '../features/location/tasks';

import { Tabs } from 'expo-router';
import { useEffect } from 'react';
import { AppState, Platform, Text } from 'react-native';
import { syncOnOpen } from '../features/location/sync';
import { uploadNights } from '../features/sleep/upload';

/** What to send when the app is opened: locations, and sleep recordings (Wi-Fi only). */
function uploadOnOpen() {
  syncOnOpen().catch(() => {});
  uploadNights();
}

/**
 * An emoji as a tab's icon, like the ones on the Timeline. Emoji don't take the tab's colour, so the tabs you're
 * not on are faded instead. Hidden from screen readers, which read the tab's title.
 */
function tabIcon(emoji: string) {
  return function TabIcon({ focused, size }: { focused: boolean; size: number }) {
    return (
      <Text aria-hidden allowFontScaling={false} style={{ fontSize: size * 0.8, lineHeight: size * 1.1, opacity: focused ? 1 : 0.45 }}>
        {emoji}
      </Text>
    );
  };
}
const ICONS = { timeline: tabIcon('🗺️'), location: tabIcon('📍'), sleep: tabIcon('🌙'), settings: tabIcon('⚙️') };

// The Timeline is the home screen (index.tsx), so it's the first tab and the one the app opens on.
export default function RootLayout() {
  // Upload whenever the app is opened or brought back to the front (background launches by iOS don't count).
  useEffect(() => {
    if (AppState.currentState === 'active') uploadOnOpen();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') uploadOnOpen();
    });
    return () => sub.remove();
  }, []);

  return (
    <Tabs screenOptions={{ headerTitleAlign: 'center' }}>
      <Tabs.Screen name="index" options={{ title: 'Timeline', tabBarIcon: ICONS.timeline }} />
      <Tabs.Screen name="location" options={{ title: 'Location', tabBarIcon: ICONS.location }} />
      {/* The sleep recorder is iPhone-only, so Android doesn't get the tab (href: null hides it). */}
      <Tabs.Screen name="sleep" options={{ title: 'Sleep', tabBarIcon: ICONS.sleep, ...(Platform.OS === 'android' && { href: null }) }} />
      <Tabs.Screen name="settings" options={{ title: 'Settings', tabBarIcon: ICONS.settings }} />
    </Tabs>
  );
}
