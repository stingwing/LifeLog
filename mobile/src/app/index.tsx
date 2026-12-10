import Constants from 'expo-constants';
import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Platform, Pressable, ScrollView, StyleSheet, Text, View, type GestureResponderEvent } from 'react-native';
import MapView, { Marker, Polyline } from 'react-native-maps';
import { DEFAULT_PLACE_RADIUS, newId } from '../../../shared/places.ts';
import { cleanRoute, smoothLine } from '../../../shared/route.ts';
import type { Stay, Trip } from '../../../shared/segments.ts';
import { formatDistance, formatDuration } from '../../../shared/summary.ts';
import { MODE_COLOUR, MODE_ICON, MODE_LABEL, type Leg, type TransportMode } from '../../../shared/transport.ts';
import { localDay } from '../features/history/analysis';
import { DateSheet, ModeSheet, NameSheet } from '../features/history/components';
import { pullLabels, pushCorrections, serverDay, syncPlaces, type DayAnalysis } from '../features/history/remote';
import { shareTrack } from '../features/history/share';
import { getPlaces, pendingBetween, saveZone, savePlace, setUserMode } from '../features/history/store';
import { downloadRange } from '../features/location/history';
import { syncNow } from '../features/location/sync';
import { pointsBetween, type HistoryPoint } from '../features/location/queue';
import { ServerError } from '../lib/server';
import { Button, Card, Row, useTheme } from '../lib/ui';

/** On Android the map is Google Maps, which crashes without an API key (app.json → android.config.googleMaps.apiKey). */
const MAP_AVAILABLE = Platform.OS !== 'android' || !!Constants.expoConfig?.android?.config?.googleMaps?.apiKey;

const SOURCE_TEXT: Record<Leg['source'], string> = {
  user: 'set by you',
  google: 'from Google',
  map: 'from railway/airport map',
  motion: 'from motion sensors',
  speed: 'guessed from speed',
};

function startOfDay(d: Date) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function addDays(d: Date, n: number) {
  // Via the calendar, not +24 h, so daylight-saving days still land on midnight.
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
}

/** A short reason for the note under the day. */
function serverProblem(e: unknown) {
  return e instanceof ServerError ? e.message : 'Server not reachable.';
}

/** Whole calendar days from a to b (both local midnights). */
function daysBetween(a: Date, b: Date) {
  return Math.round((b.getTime() - a.getTime()) / 86_400_000);
}

const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const shortDate = (d: Date | number) => new Date(d).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
const isoDate = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const stayName = (s: Stay) => s.placeName ?? s.address ?? `${s.lat.toFixed(4)}, ${s.lon.toFixed(4)}`;

export default function TimelineScreen() {
  const t = useTheme();
  const map = useRef<MapView>(null);
  // The days on screen: one day, or a range picked in the calendar (both ends included).
  const [sel, setSel] = useState(() => {
    const d = startOfDay(new Date());
    return { start: d, end: d };
  });
  const [points, setPoints] = useState<HistoryPoint[]>([]);
  const [analysis, setAnalysis] = useState<DayAnalysis | null>(null);
  const [fromServer, setFromServer] = useState(false);
  const [pending, setPending] = useState(0);
  const [note, setNote] = useState('');
  // The scrubber remembers a time, not a position, so it stays put when more points arrive.
  const [cursorTs, setCursorTs] = useState<number | null>(null);
  const [legToFix, setLegToFix] = useState<Leg | null>(null);
  const [stayToName, setStayToName] = useState<Stay | null>(null);
  const [picking, setPicking] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);

  const today = startOfDay(new Date());
  const days = daysBetween(sel.start, sel.end) + 1;
  const isRange = days > 1;
  // Whether the days shown reach today (the live location dot, and nothing later to step to).
  const isToday = sel.end.getTime() === today.getTime();
  // In a range, times need their day too.
  const when = (ts: number) => (isRange ? `${shortDate(ts)}, ${time(ts)}` : time(ts));

  // The days on screen now: results for days the user has already moved away from are dropped.
  const key = `${sel.start.getTime()}-${sel.end.getTime()}`;
  const shownKey = useRef(key);
  shownKey.current = key;

  const load = useCallback(async (start: Date, end: Date, askServer: boolean) => {
    const from = start.getTime();
    const to = addDays(end, 1).getTime();
    const range = end.getTime() !== start.getTime();
    const current = () => shownKey.current === `${from}-${end.getTime()}`;

    // Counting visits to each stay is the slow part (it reads every point ever recorded near it), so the
    // in-between views skip it and it's done once, for the view that stays on screen. Ranges never count them.
    const countVisits = !range;

    // What's on the phone, straight away.
    const [pts, local, waitingHere] = await Promise.all([
      pointsBetween(from, to),
      localDay(from, to, countVisits && !askServer),
      pendingBetween(from, to),
    ]);
    if (!current()) return;
    setPoints(pts);
    setPending(waitingHere);
    setAnalysis(local);
    setFromServer(false);
    if (!askServer) return;

    // 0. Upload this range's waiting points first (shares the run started when the app was opened), so the
    //    server has the whole day and its view can be used. If it fails, the phone's view stays.
    let waiting = waitingHere;
    if (waiting) {
      await syncNow();
      waiting = await pendingBetween(from, to);
      if (!current()) return;
      setPending(waiting);
    }

    /** The phone's view is the one that stays: work it out once more, with the visit counts. */
    const finishOnPhone = async () => {
      if (!countVisits) return;
      const done = await localDay(from, to, true);
      if (current()) setAnalysis(done);
    };
    // The server's view comes with its own visit counts. Until all of the day's points are uploaded the phone has
    // the more complete picture, so the phone's view stays. The server works out one day at a time, so a range
    // stays as the phone worked it out.
    const askServerView = !waiting && !range;

    // Then the server, in steps, so whatever arrives is shown even if a later step fails.
    // 1. Points the phone doesn't have (older history, Google imports, other devices).
    try {
      if (await downloadRange(from, to)) {
        const [more, again] = await Promise.all([pointsBetween(from, to), localDay(from, to, false)]);
        if (!current()) return;
        setPoints(more);
        setAnalysis(again);
      }
    } catch (e) {
      if (!current()) return;
      setNote(`Showing what is on this phone. ${serverProblem(e)}`);
      return finishOnPhone();
    }
    // 2. Google's labels, corrections made on the website, and named places: redo the phone's own view with them.
    const pulled = await Promise.allSettled([pullLabels(from, to), syncPlaces()]);
    if (!askServerView) {
      if (!current()) return;
      setNote('');
      // A range has no visit counts to add, so it's redone here if anything new came; a day is redone below.
      if (countVisits) return finishOnPhone();
      if (pulled.some((r) => r.status === 'fulfilled')) {
        const again = await localDay(from, to, false);
        if (current()) setAnalysis(again);
      }
      return;
    }
    if (pulled.some((r) => r.status === 'fulfilled')) {
      const again = await localDay(from, to, false);
      if (!current()) return;
      setAnalysis(again);
    }
    // 3. The server's own view, which also knows railways, airports and addresses.
    try {
      const server = await serverDay(from, to);
      if (!current()) return;
      setAnalysis(server);
      setFromServer(true);
      setNote('');
    } catch (e) {
      if (!current()) return;
      setNote(`Worked out on this phone. ${serverProblem(e)}`);
      await finishOnPhone();
    }
  }, []);

  // One load each time the tab is shown or the days change: the server is asked when the days are new, and
  // coming back to the same days just shows anything recorded meanwhile.
  const loadedKey = useRef<string | null>(null);
  useFocusEffect(
    useCallback(() => {
      const fresh = loadedKey.current !== `${sel.start.getTime()}-${sel.end.getTime()}`;
      loadedKey.current = `${sel.start.getTime()}-${sel.end.getTime()}`;
      if (fresh) setCursorTs(null);
      load(sel.start, sel.end, fresh);
    }, [sel, load]),
  );

  /** Steps back or forward by as many days as are shown, never past today. */
  function step(dir: -1 | 1) {
    let end = addDays(sel.end, dir * days);
    if (end.getTime() > today.getTime()) end = today;
    setSel({ start: addDays(end, -(days - 1)), end });
  }

  const route = useMemo(() => cleanRoute(points), [points]);
  const segments = useMemo(() => analysis?.segments ?? [], [analysis]);
  const trips = useMemo(() => segments.filter((s): s is Trip => s.kind === 'trip'), [segments]);
  const stays = useMemo(() => segments.filter((s): s is Stay => s.kind === 'stay'), [segments]);

  // One coloured line per leg, smoothed for drawing.
  const lines = useMemo(
    () =>
      trips.flatMap((trip) =>
        trip.legs.map((leg) => {
          const pts = trip.path.filter((p) => p.ts >= leg.start && p.ts <= leg.end);
          return {
            key: `${leg.start}-${leg.mode}`,
            colour: MODE_COLOUR[leg.mode],
            coords: smoothLine(pts).map((p) => ({ latitude: p.lat, longitude: p.lon })),
          };
        }),
      ),
    [trips],
  );

  const frame = useMemo(
    () => [
      ...route.map((p) => ({ latitude: p.lat, longitude: p.lon })),
      ...stays.map((s) => ({ latitude: s.lat, longitude: s.lon })),
    ],
    [route, stays],
  );

  // Frame the whole day whenever it changes.
  useEffect(() => {
    if (!frame.length) return;
    const id = setTimeout(() => {
      map.current?.fitToCoordinates(frame, { edgePadding: { top: 40, right: 40, bottom: 40, left: 40 }, animated: true });
    }, 250);
    return () => clearTimeout(id);
  }, [frame]);

  const [barWidth, setBarWidth] = useState(1);
  // The bar runs on the clock, from the first point to the last, so an hour is the same width all day.
  const first = route[0]?.ts ?? 0;
  const span = Math.max(1, (route[route.length - 1]?.ts ?? 0) - first);
  const at = useMemo(() => {
    if (cursorTs == null || !route.length) return null;
    // Nearest point to the chosen time.
    let lo = 0;
    let hi = route.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (route[mid].ts < cursorTs) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && cursorTs - route[lo - 1].ts < route[lo].ts - cursorTs) lo--;
    return route[lo];
  }, [route, cursorTs]);
  function scrub(e: GestureResponderEvent) {
    if (!route.length) return;
    const f = Math.min(1, Math.max(0, e.nativeEvent.locationX / barWidth));
    setCursorTs(first + f * span);
  }
  const atStay = at ? stays.find((s) => at.ts >= s.start && at.ts <= s.end) : undefined;
  const knobX = ((cursorTs ?? first) - first) / span;

  async function fixMode(mode: TransportMode) {
    const leg = legToFix;
    setLegToFix(null);
    if (!leg) return;
    await setUserMode(leg.start, leg.end, mode);
    await pushCorrections().catch(() => {});
    load(sel.start, sel.end, true);
  }

  function stayActions(s: Stay) {
    const buttons: { text: string; onPress?: () => void; style?: 'cancel' | 'destructive' }[] = [
      { text: s.placeId ? 'Rename this place' : 'Name this place', onPress: () => setStayToName(s) },
      { text: 'Make it a private zone', onPress: () => privateZone(s) },
      { text: 'Cancel', style: 'cancel' },
    ];
    const visits = s.visits ? `\nYou've been here ${s.visits} time${s.visits > 1 ? 's' : ''}.` : '';
    Alert.alert(stayName(s), `${when(s.start)} – ${when(s.end)} (${formatDuration(s.end - s.start)})${visits}`, buttons);
  }

  async function nameStay(name: string) {
    const s = stayToName;
    setStayToName(null);
    if (!s) return;
    const existing = s.placeId ? (await getPlaces()).find((p) => p.id === s.placeId) : null;
    await savePlace(
      existing
        ? { ...existing, name }
        : { id: newId(), name, lat: s.lat, lon: s.lon, radius: DEFAULT_PLACE_RADIUS },
    );
    await syncPlaces().catch(() => {});
    load(sel.start, sel.end, true);
  }

  function privateZone(s: Stay) {
    const save = async (action: 'blur' | 'skip') => {
      await saveZone({ id: newId(), name: stayName(s), lat: s.lat, lon: s.lon, radius: 150, action });
      Alert.alert('Private zone added', 'Applies to new points from now on. Change or remove it in Settings → Private zones.');
    };
    Alert.alert(
      'Private zone (150 m)',
      'Applies on this phone before anything is stored or uploaded. Points already recorded stay as they are.',
      [
        { text: 'Blur: record only that I was here', onPress: () => save('blur') },
        { text: "Don't record here at all", onPress: () => save('skip') },
        { text: 'Cancel', style: 'cancel' },
      ],
    );
  }

  async function share(format: 'gpx' | 'kml') {
    const label = isRange ? `${isoDate(sel.start)}_to_${isoDate(sel.end)}` : isoDate(sel.start);
    try {
      const n = await shareTrack(sel.start.getTime(), addDays(sel.end, 1).getTime(), format, label);
      if (!n) Alert.alert('Nothing to export', `No points on this phone for ${isRange ? 'these days' : 'this day'}.`);
    } catch (e) {
      Alert.alert('Could not export', (e as Error).message);
    }
  }

  const dayMonth = (d: Date) => d.toLocaleDateString([], { day: 'numeric', month: 'short' });
  const title = isRange
    ? `${dayMonth(sel.start)} – ${isToday ? 'Today' : sel.end.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })}`
    : isToday
      ? 'Today'
      : sel.start.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  const summary = analysis?.summary;

  return (
    <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={{ padding: 16 }} scrollEnabled={!scrubbing}>
      <View style={styles.nav}>
        <Pressable onPress={() => step(-1)} hitSlop={12}>
          <Text style={[styles.arrow, { color: t.accent }]}>‹</Text>
        </Pressable>
        <Pressable onPress={() => setPicking(true)} hitSlop={12} style={styles.dayButton}>
          <Text style={[styles.day, { color: t.fg }]}>{title}</Text>
          <Text style={{ color: t.accent, fontSize: 13 }}>▾</Text>
        </Pressable>
        <Pressable onPress={() => step(1)} disabled={isToday} hitSlop={12}>
          <Text style={[styles.arrow, { color: t.accent, opacity: isToday ? 0.3 : 1 }]}>›</Text>
        </Pressable>
      </View>

      <View style={[styles.mapWrap, { borderColor: t.line }]}>
        {MAP_AVAILABLE ? (
          <MapView ref={map} style={StyleSheet.absoluteFill} showsUserLocation={isToday} showsCompass={false}>
            {lines.map((l) => l.coords.length > 1 && <Polyline key={l.key} coordinates={l.coords} strokeColor={l.colour} strokeWidth={5} />)}
            {stays.map((s) => (
              <Marker
                key={`${s.start}`}
                coordinate={{ latitude: s.lat, longitude: s.lon }}
                pinColor={s.placeId ? 'orange' : 'gray'}
                title={stayName(s)}
                description={`${when(s.start)} – ${when(s.end)}`}
              />
            ))}
            {at && <Marker coordinate={{ latitude: at.lat, longitude: at.lon }} pinColor={t.accent} title={when(at.ts)} />}
          </MapView>
        ) : (
          <View style={[styles.empty, { backgroundColor: t.card, top: '40%' }]}>
            <Text style={{ color: t.muted, textAlign: 'center' }}>
              The map needs a Google Maps API key on Android (see the README).
            </Text>
          </View>
        )}
        {MAP_AVAILABLE && !frame.length && (
          <View style={[styles.empty, { backgroundColor: t.card }]}>
            <Text style={{ color: t.muted }}>{isRange ? 'No locations recorded in these days.' : 'No locations recorded this day.'}</Text>
          </View>
        )}
      </View>

      {route.length > 1 && (
        <View style={{ marginBottom: 16 }}>
          {/* A tall touch area around a thin bar, so it's easy to grab; the page stops scrolling while you drag. */}
          <View
            style={styles.track}
            onLayout={(e) => setBarWidth(e.nativeEvent.layout.width || 1)}
            onStartShouldSetResponder={() => true}
            onMoveShouldSetResponder={() => true}
            onStartShouldSetResponderCapture={() => true}
            onResponderGrant={(e) => {
              setScrubbing(true);
              scrub(e);
            }}
            onResponderMove={scrub}
            onResponderRelease={() => setScrubbing(false)}
            onResponderTerminate={() => setScrubbing(false)}
            onResponderTerminationRequest={() => false}>
            <View pointerEvents="none" style={[styles.bar, { backgroundColor: t.line }]}>
              <View style={[styles.fill, { backgroundColor: t.accent, width: knobX * barWidth }]} />
            </View>
            <View
              pointerEvents="none"
              style={[styles.knob, { backgroundColor: t.accent, left: knobX * barWidth - 11, opacity: at ? 1 : 0.5 }]}
            />
          </View>
          <View style={styles.ends}>
            <Text style={{ color: t.muted, fontSize: 12 }}>{when(first)}</Text>
            <Text style={{ color: t.muted, fontSize: 12 }}>{when(first + span)}</Text>
          </View>
          <Text style={{ color: t.muted, fontSize: 13, textAlign: 'center', marginTop: 2 }}>
            {at
              ? atStay
                ? `${when(at.ts)} · ${stayName(atStay)}`
                : `${when(at.ts)}${at.speed != null && at.speed > 0.5 ? ` · ${Math.round(at.speed * 3.6)} km/h` : ''}`
              : isRange ? 'Drag along the bar to follow these days' : 'Drag along the bar to follow the day'}
          </Text>
        </View>
      )}

      {summary && segments.length > 0 && (
        <Card>
          <Row label="Travelled" value={`${formatDistance(summary.distance)} · ${formatDuration(summary.movingMs)}`} />
          {summary.byMode.map((m) => (
            <Row key={m.mode} label={`${MODE_ICON[m.mode]}  ${MODE_LABEL[m.mode]}`} value={`${formatDistance(m.distance)} · ${formatDuration(m.ms)}`} />
          ))}
          {summary.places.slice(0, 3).map((p, i) => (
            <Row key={i} label={p.name ?? 'Unnamed place'} value={formatDuration(p.ms)} />
          ))}
        </Card>
      )}

      {segments.length > 0 && (
        <Card>
          {segments.map((s, i) => [
            // In a range, a heading each time the list moves on to a new day.
            isRange && (i === 0 || startOfDay(new Date(s.start)).getTime() !== startOfDay(new Date(segments[i - 1].start)).getTime()) && (
              <Text key={`d${s.start}`} style={[styles.dayHead, { color: t.fg, borderColor: t.line }]}>
                {shortDate(s.start)}
              </Text>
            ),
            s.kind === 'stay' ? (
              <Pressable key={`s${s.start}`} onPress={() => stayActions(s)} style={[styles.item, { borderColor: t.line }]}>
                <Text style={[styles.when, { color: t.muted }]}>{time(s.start)}</Text>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.what, { color: t.fg }]}>📍 {stayName(s)}</Text>
                  <Text style={{ color: t.muted, fontSize: 13 }}>
                    {formatDuration(s.end - s.start)}, until{' '}
                    {isRange && startOfDay(new Date(s.end)).getTime() !== startOfDay(new Date(s.start)).getTime() ? when(s.end) : time(s.end)}
                    {!s.placeId && (s.visits ?? 0) >= 3 ? ` · been here ${s.visits} times, tap to name it` : ''}
                  </Text>
                </View>
              </Pressable>
            ) : (
              <View key={`t${s.start}`} style={[styles.item, { borderColor: t.line }]}>
                <Text style={[styles.when, { color: t.muted }]}>{time(s.start)}</Text>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.what, { color: t.fg }]}>
                    {s.legs.map((l) => MODE_ICON[l.mode]).join(' → ') || '➜'}  {formatDistance(s.distance)} · {formatDuration(s.end - s.start)}
                  </Text>
                  {s.legs.map((l) => (
                    <Pressable key={l.start} onPress={() => setLegToFix(l)} style={styles.leg} hitSlop={4}>
                      <View style={[styles.dot, { backgroundColor: MODE_COLOUR[l.mode] }]} />
                      <Text style={{ color: t.fg, fontSize: 14 }}>{MODE_LABEL[l.mode]}</Text>
                      <Text style={{ color: t.muted, fontSize: 13, flexShrink: 1 }}>
                        {formatDistance(l.distance)} · {formatDuration(l.end - l.start)} · {SOURCE_TEXT[l.source]}
                      </Text>
                      <Text style={{ color: t.accent, fontSize: 13, marginLeft: 'auto' }}>Change</Text>
                    </Pressable>
                  ))}
                </View>
              </View>
            ),
          ])}
        </Card>
      )}

      <Card>
        <Row label="Points" value={String(points.length)} />
        <Row
          label="Upload"
          value={pending ? `${pending} point${pending > 1 ? 's' : ''} waiting` : points.length ? 'All on the server' : '–'}
          tone={pending ? undefined : 'ok'}
        />
        <Row label="Worked out by" value={fromServer ? 'Server' : 'This phone'} />
      </Card>

      {points.length > 0 && (
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <View style={{ flex: 1 }}>
            <Button title="Share GPX" kind="secondary" onPress={() => share('gpx')} />
          </View>
          <View style={{ flex: 1 }}>
            <Button title="Share KML" kind="secondary" onPress={() => share('kml')} />
          </View>
        </View>
      )}
      {!!note && <Text style={{ color: t.muted, fontSize: 13 }}>{note}</Text>}

      <ModeSheet visible={!!legToFix} current={legToFix?.mode ?? null} onPick={fixMode} onClose={() => setLegToFix(null)} />
      <NameSheet
        visible={!!stayToName}
        initial={stayToName?.placeName ?? ''}
        title={stayToName?.placeId ? 'Rename this place' : 'Name this place'}
        onSave={nameStay}
        onClose={() => setStayToName(null)}
      />
      <DateSheet
        visible={picking}
        start={sel.start}
        end={sel.end}
        max={today}
        onPick={(a, b) => {
          setPicking(false);
          setSel({ start: startOfDay(a), end: startOfDay(b) });
        }}
        onClose={() => setPicking(false)}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  nav: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 },
  arrow: { fontSize: 34, paddingHorizontal: 12, lineHeight: 36 },
  day: { fontSize: 17, fontWeight: '600' },
  dayButton: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 4, paddingHorizontal: 8 },
  mapWrap: { height: 380, borderRadius: 14, overflow: 'hidden', marginBottom: 16, borderWidth: StyleSheet.hairlineWidth },
  empty: { position: 'absolute', alignSelf: 'center', top: '45%', paddingHorizontal: 14, paddingVertical: 8, borderRadius: 10 },
  track: { height: 44, justifyContent: 'center' },
  bar: { height: 6, borderRadius: 3, overflow: 'hidden' },
  fill: { height: 6 },
  knob: { position: 'absolute', top: 11, width: 22, height: 22, borderRadius: 11, borderWidth: 3, borderColor: '#fff' },
  ends: { flexDirection: 'row', justifyContent: 'space-between' },
  dayHead: { fontSize: 14, fontWeight: '700', paddingTop: 12, paddingBottom: 4, borderBottomWidth: StyleSheet.hairlineWidth },
  item: { flexDirection: 'row', gap: 10, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth },
  when: { width: 62, fontSize: 13, paddingTop: 2, fontVariant: ['tabular-nums'] },
  what: { fontSize: 15, fontWeight: '600', marginBottom: 2 },
  leg: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 6 },
  dot: { width: 10, height: 10, borderRadius: 5 },
});
