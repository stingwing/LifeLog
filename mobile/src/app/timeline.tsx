import Constants from 'expo-constants';
import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, View, type GestureResponderEvent } from 'react-native';
import MapView, { Marker, Polyline } from 'react-native-maps';
import { downloadRange } from '../features/location/history';
import { pointsBetween, type HistoryPoint } from '../features/location/queue';
import { Card, Row, useTheme } from '../lib/ui';

const DAY = 86_400_000;
/** On Android the map is Google Maps, which crashes without an API key (app.json → android.config.googleMaps.apiKey). */
const MAP_AVAILABLE = Platform.OS !== 'android' || !!Constants.expoConfig?.android?.config?.googleMaps?.apiKey;
/** Fixes vaguer than this (e.g. a cell-tower guess) are left off the route so it doesn't zig-zag. */
const MAX_ACCURACY_M = 250;

function startOfDay(d: Date) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function addDays(d: Date, n: number) {
  // Via the calendar, not +24 h, so daylight-saving days still land on midnight.
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
}

function metresBetween(a: HistoryPoint, b: HistoryPoint) {
  const R = 6_371_000;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

export default function TimelineScreen() {
  const t = useTheme();
  const map = useRef<MapView>(null);
  const [day, setDay] = useState(() => startOfDay(new Date()));
  const [points, setPoints] = useState<HistoryPoint[]>([]);
  const [note, setNote] = useState('');
  // The scrubber remembers a time, not a position, so it stays put when more points arrive.
  const [cursorTs, setCursorTs] = useState<number | null>(null);

  const today = startOfDay(new Date());
  const isToday = day.getTime() === today.getTime();

  // The day on screen now: results for a day the user has already moved away from are dropped.
  const shownDay = useRef(day.getTime());
  shownDay.current = day.getTime();

  const load = useCallback(async (d: Date, fromServer: boolean) => {
    const from = d.getTime();
    const to = addDays(d, 1).getTime();
    const show = (p: HistoryPoint[]) => {
      if (shownDay.current === from) setPoints(p);
    };
    show(await pointsBetween(from, to));
    if (!fromServer) return;
    // Fill in anything this phone doesn't have (older history, Google imports). Offline is fine.
    try {
      const added = await downloadRange(from, to);
      if (added) show(await pointsBetween(from, to));
      if (shownDay.current === from) setNote('');
    } catch {
      if (shownDay.current === from) setNote('Showing what is on this phone (server not reachable).');
    }
  }, []);

  useEffect(() => {
    setCursorTs(null);
    load(day, true);
  }, [day, load]);

  // Coming back to the tab: show anything recorded meanwhile.
  useFocusEffect(
    useCallback(() => {
      load(day, false);
    }, [day, load]),
  );

  const route = useMemo(
    () => points.filter((p) => p.accuracy == null || p.accuracy <= MAX_ACCURACY_M),
    [points],
  );
  const coords = useMemo(() => route.map((p) => ({ latitude: p.lat, longitude: p.lon })), [route]);

  const km = useMemo(() => {
    let m = 0;
    for (let i = 1; i < route.length; i++) m += metresBetween(route[i - 1], route[i]);
    return m / 1000;
  }, [route]);

  // Frame the whole day's route whenever it changes.
  useEffect(() => {
    if (!coords.length) return;
    const id = setTimeout(() => {
      map.current?.fitToCoordinates(coords, {
        edgePadding: { top: 40, right: 40, bottom: 40, left: 40 },
        animated: true,
      });
    }, 250);
    return () => clearTimeout(id);
  }, [coords]);

  const [barWidth, setBarWidth] = useState(1);
  const cursor = useMemo(() => {
    if (cursorTs == null) return null;
    const i = route.findIndex((p) => p.ts === cursorTs);
    return i < 0 ? null : i;
  }, [route, cursorTs]);
  function scrub(e: GestureResponderEvent) {
    if (!route.length) return;
    const f = Math.min(1, Math.max(0, e.nativeEvent.locationX / barWidth));
    setCursorTs(route[Math.round(f * (route.length - 1))].ts);
  }
  const at = cursor != null ? route[cursor] : null;

  const title = isToday
    ? 'Today'
    : day.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });

  return (
    <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={{ padding: 16 }}>
      <View style={styles.nav}>
        <Pressable onPress={() => setDay(addDays(day, -1))} hitSlop={12}>
          <Text style={[styles.arrow, { color: t.accent }]}>‹</Text>
        </Pressable>
        <Pressable onPress={() => setDay(today)} disabled={isToday}>
          <Text style={[styles.day, { color: t.fg }]}>{title}</Text>
        </Pressable>
        <Pressable onPress={() => setDay(addDays(day, 1))} disabled={isToday} hitSlop={12}>
          <Text style={[styles.arrow, { color: t.accent, opacity: isToday ? 0.3 : 1 }]}>›</Text>
        </Pressable>
      </View>

      <View style={[styles.mapWrap, { borderColor: t.line }]}>
        {MAP_AVAILABLE ? (
          <MapView ref={map} style={StyleSheet.absoluteFill} showsUserLocation={isToday} showsCompass={false}>
            {coords.length > 1 && <Polyline coordinates={coords} strokeColor={t.accent} strokeWidth={4} />}
            {coords.length > 0 && <Marker coordinate={coords[0]} pinColor="green" title={`Start ${time(route[0].ts)}`} />}
            {coords.length > 1 && (
              <Marker coordinate={coords[coords.length - 1]} pinColor="red" title={`End ${time(route[route.length - 1].ts)}`} />
            )}
            {at && <Marker coordinate={{ latitude: at.lat, longitude: at.lon }} pinColor={t.accent} title={time(at.ts)} />}
          </MapView>
        ) : (
          <View style={[styles.empty, { backgroundColor: t.card, top: '40%' }]}>
            <Text style={{ color: t.muted, textAlign: 'center' }}>
              The map needs a Google Maps API key on Android (see the README).
            </Text>
          </View>
        )}
        {MAP_AVAILABLE && !coords.length && (
          <View style={[styles.empty, { backgroundColor: t.card }]}>
            <Text style={{ color: t.muted }}>No locations recorded this day.</Text>
          </View>
        )}
      </View>

      {route.length > 1 && (
        <View style={{ marginBottom: 16 }}>
          <View
            style={[styles.bar, { backgroundColor: t.line }]}
            onLayout={(e) => setBarWidth(e.nativeEvent.layout.width || 1)}
            onStartShouldSetResponder={() => true}
            onMoveShouldSetResponder={() => true}
            onResponderGrant={scrub}
            onResponderMove={scrub}
            onResponderTerminationRequest={() => false}>
            {cursor != null && (
              <View
                style={[
                  styles.knob,
                  { backgroundColor: t.accent, left: (cursor / (route.length - 1)) * barWidth - 11 },
                ]}
              />
            )}
          </View>
          <Text style={{ color: t.muted, fontSize: 13, textAlign: 'center', marginTop: 6 }}>
            {at ? `${time(at.ts)}${at.speed != null && at.speed > 0.5 ? ` · ${Math.round(at.speed * 3.6)} km/h` : ''}` : 'Drag along the bar to follow the day'}
          </Text>
        </View>
      )}

      <Card>
        <Row label="Points" value={String(points.length)} />
        <Row label="Distance" value={`${km.toFixed(1)} km`} />
        <Row label="First / last" value={route.length ? `${time(route[0].ts)} – ${time(route[route.length - 1].ts)}` : '–'} />
      </Card>
      {!!note && <Text style={{ color: t.muted, fontSize: 13 }}>{note}</Text>}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  nav: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 },
  arrow: { fontSize: 34, paddingHorizontal: 12, lineHeight: 36 },
  day: { fontSize: 17, fontWeight: '600' },
  mapWrap: { height: 420, borderRadius: 14, overflow: 'hidden', marginBottom: 16, borderWidth: StyleSheet.hairlineWidth },
  empty: { position: 'absolute', alignSelf: 'center', top: '45%', paddingHorizontal: 14, paddingVertical: 8, borderRadius: 10 },
  bar: { height: 8, borderRadius: 4, marginVertical: 10, justifyContent: 'center' },
  knob: { position: 'absolute', width: 22, height: 22, borderRadius: 11, borderWidth: 3, borderColor: '#fff' },
});
