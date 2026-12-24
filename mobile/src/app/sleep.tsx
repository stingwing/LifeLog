import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Alert, Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { eventName, SOUND_KINDS, SOUND_LABEL, type Night, type SoundKind } from '../../../shared/sleep.ts';
import { formatDuration } from '../../../shared/summary.ts';
import { getKv, setKv } from '../features/location/queue';
import { recorder, recorderStatus, startNight, stopNight, type RecorderStatus } from '../features/sleep';
import { playMoment } from '../features/sleep/clips';
import { NightChart } from '../features/sleep/components';
import { localNight, localNights, type LocalNight } from '../features/sleep/store';
import { onUploadProgress, uploadNights, type UploadProgress } from '../features/sleep/upload';
import { Button, Card, Row, useTheme } from '../lib/ui';

const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const day = (ts: number) => new Date(ts).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
/** Both dates when it runs past midnight, so there's no doubt which night it was. */
const when = (n: { start: number; end: number }) =>
  day(n.start) === day(n.end) ? `${day(n.start)}, ${time(n.start)} – ${time(n.end)}` : `${day(n.start)}, ${time(n.start)} – ${day(n.end)}, ${time(n.end)}`;
const short = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : formatDuration(ms));

const SHOWN = 100;
const ROOMS_KEPT = 5;

export default function SleepScreen() {
  const t = useTheme();
  const [status, setStatus] = useState<RecorderStatus>(recorderStatus);
  const [now, setNow] = useState(() => Date.now());
  const [nights, setNights] = useState<LocalNight[]>([]);
  const [rooms, setRooms] = useState<string[]>([]);
  const [room, setRoom] = useState('');
  const [note, setNote] = useState('');
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [open, setOpen] = useState<Night | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    setNights(await localNights());
    setNote((await getKv('lastSleepUploadNote')) ?? '');
  }, []);

  const upload = useCallback(async () => {
    await uploadNights();
    await refresh();
  }, [refresh]);

  useFocusEffect(
    useCallback(() => {
      (async () => {
        const saved = JSON.parse((await getKv('sleepRooms')) ?? '[]') as string[];
        setRooms(saved);
        setRoom((r) => r || (saved[0] ?? ''));
        await refresh();
      })().catch(() => {});
      const id = setInterval(() => {
        setStatus(recorderStatus());
        setNow(Date.now());
      }, 1000);
      return () => clearInterval(id);
    }, [refresh]),
  );
  useEffect(() => onUploadProgress(setProgress), []);

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      Alert.alert('Something went wrong', (e as Error).message);
    } finally {
      setBusy(false);
      setStatus(recorderStatus());
    }
  }

  const start = () =>
    run(async () => {
      if (!(await startNight(room))) {
        Alert.alert('Allow the microphone', 'To record your sleep, turn on Microphone for LifeLog in Settings.', [
          { text: 'Not now', style: 'cancel' },
          { text: 'Open Settings', onPress: () => Linking.openSettings() },
        ]);
        return;
      }
      const list = [room, ...rooms.filter((r) => r !== room)].filter(Boolean).slice(0, ROOMS_KEPT);
      setRooms(list);
      await setKv('sleepRooms', JSON.stringify(list));
    });

  const stop = () =>
    run(async () => {
      await stopNight();
      await refresh();
      upload().catch(() => {}); // carries on by itself; the screen shows how it's going
    });

  const newRoom = () =>
    Alert.prompt('Which room?', undefined, (name) => {
      const clean = name.trim().slice(0, 60);
      if (!clean) return;
      setRooms((r) => [clean, ...r.filter((x) => x !== clean)].slice(0, ROOMS_KEPT));
      setRoom(clean);
    });

  if (!recorder) {
    return (
      <View style={{ flex: 1, backgroundColor: t.bg, padding: 16 }}>
        <Text style={{ color: t.muted }}>Sleep recording is only available on iPhone.</Text>
      </View>
    );
  }
  if (open) return <NightView night={open} onBack={() => setOpen(null)} />;

  const waiting = nights.filter((n) => !n.uploaded).length;
  return (
    <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={{ padding: 16 }}>
      {status.recording ? (
        <Card>
          <Row label="Recording" value={status.paused ? 'Interrupted, trying to carry on' : 'On'} tone={status.paused ? 'danger' : 'ok'} />
          {!!status.start && <Row label="Started" value={`${time(status.start)} (${short(Math.max(0, now - status.start))} ago)`} />}
          {!!status.room && <Row label="Room" value={status.room} />}
          {!status.paused && status.level != null && <Row label="Microphone level" value={`${status.level} dB`} />}
        </Card>
      ) : (
        <Card>
          <Text style={[styles.heading, { color: t.muted }]}>Which room?</Text>
          <View style={styles.chips}>
            {rooms.map((r) => (
              <Chip key={r} text={r} on={r === room} onPress={() => setRoom(r === room ? '' : r)} />
            ))}
            <Chip text="Add a room…" on={false} onPress={newRoom} />
          </View>
        </Card>
      )}

      <Button title={status.recording ? 'Stop recording' : 'Start recording'} kind={status.recording ? 'danger' : 'primary'} onPress={status.recording ? stop : start} disabled={busy} />
      <Text style={[styles.note, { color: t.muted }]}>
        {status.recording
          ? "You can lock the phone. Don't swipe LifeLog away: that ends the recording."
          : 'Put the phone on charge beside the bed, press Start, then lock it. Press Stop in the morning.'}
      </Text>

      <Card>
        <Row label="Waiting to upload" value={waiting ? `${waiting} night${waiting > 1 ? 's' : ''}` : 'Nothing'} />
        {progress && <Row label="Uploading" value={`${progress.done} of ${progress.total} recordings`} />}
        {!progress && !!note && waiting > 0 && <Row label="Upload" value={note} />}
      </Card>
      {waiting > 0 && !status.recording && <Button title="Upload now" kind="secondary" onPress={() => run(upload)} disabled={busy || !!progress} />}
      {progress && <Text style={[styles.note, { color: t.muted }]}>Keep LifeLog open until this finishes. If it stops, it carries on next time you open the app.</Text>}

      <Card>
        <Text style={[styles.heading, { color: t.muted }]}>Nights</Text>
        {!nights.length && <Text style={{ color: t.muted, paddingBottom: 12 }}>Nothing recorded yet.</Text>}
        {nights.map((n) => (
          <Pressable
            key={n.id}
            accessibilityRole="button"
            style={[styles.night, { borderColor: t.line }]}
            onPress={() =>
              run(async () => {
                const night = await localNight(n.id);
                if (!night) throw new Error("That night's log couldn't be read.");
                setOpen(night);
              })
            }>
            <Text style={{ color: t.fg, fontSize: 15, fontWeight: '500' }}>{when(n)}</Text>
            <Text style={{ color: t.muted, fontSize: 13, marginTop: 2 }}>
              {[n.room, `snoring ${n.totals.snoring.count ? short(n.totals.snoring.ms) : 'none'}`, n.uploaded ? 'uploaded' : 'on this phone only'].filter(Boolean).join(' · ')}
            </Text>
          </Pressable>
        ))}
      </Card>
    </ScrollView>
  );
}

function Chip({ text, on, onPress }: { text: string; on: boolean; onPress: () => void }) {
  const t = useTheme();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ selected: on }}
      style={[styles.chip, { borderColor: on ? t.accent : t.line, backgroundColor: on ? t.accent : 'transparent' }]}>
      <Text style={{ color: on ? '#fff' : t.fg, fontSize: 14 }}>{on ? `✓ ${text}` : text}</Text>
    </Pressable>
  );
}

function NightView({ night, onBack }: { night: Night; onBack: () => void }) {
  const t = useTheme();
  const kinds = SOUND_KINDS.filter((k) => night.totals[k].count > 0);
  const [kind, setKind] = useState<SoundKind | undefined>(kinds[0]);
  const [playing, setPlaying] = useState<number | null>(null);
  const events = night.events.filter((e) => e.kind === kind);

  // Leaving the night stops the clip.
  useEffect(() => () => void recorder?.stopPlaying().catch(() => {}), []);

  async function play(start: number, end: number) {
    setPlaying(start);
    try {
      await playMoment(night, start, end);
    } catch (e) {
      Alert.alert("Couldn't play that", (e as Error).message);
    } finally {
      setPlaying(null);
    }
  }

  return (
    <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={{ padding: 16 }}>
      <Button title="‹ All nights" kind="secondary" onPress={onBack} />
      <Card>
        <Row label="Night" value={when(night)} />
        {!!night.room && <Row label="Room" value={night.room} />}
        <Row label="Recorded" value={short(night.recordedMs)} />
        {!night.finished && <Row label="Note" value="LifeLog was stopped before you pressed Stop" />}
        {night.problems.map((p) => (
          <Row key={p.ts} label={time(p.ts)} value={p.why} />
        ))}
      </Card>
      <Card>
        <NightChart night={night} onPick={(ts) => play(ts, ts + 30_000)} />
      </Card>
      <Card>
        {kinds.length ? (
          <View style={styles.chips}>
            {kinds.map((k) => (
              <Chip key={k} text={`${SOUND_LABEL[k]} (${night.totals[k].count})`} on={k === kind} onPress={() => setKind(k)} />
            ))}
          </View>
        ) : (
          <Text style={{ color: t.muted, paddingVertical: 12 }}>No sounds were recognised.</Text>
        )}
        {kind === 'quiet' && (
          <Text style={{ color: t.muted, fontSize: 13, paddingBottom: 8 }}>
            Steady breathing or snoring that went quiet, then came back. Turning over looks the same, so these are only something to
            listen to. They aren&apos;t evidence of sleep apnoea.
          </Text>
        )}
        {events.slice(0, SHOWN).map((e) => (
          <Pressable key={`${e.start}-${e.label ?? ''}`} accessibilityRole="button" onPress={() => play(e.start, e.end)} style={[styles.event, { borderColor: t.line }]}>
            <Text style={{ color: t.accent, fontSize: 15, width: 24 }}>{playing === e.start ? '…' : '▶'}</Text>
            <Text style={{ color: t.fg, fontSize: 15, flex: 1 }}>
              {time(e.start)}  {eventName(e)}
            </Text>
            <Text style={{ color: t.muted, fontSize: 13 }}>
              {short(e.end - e.start)}
              {e.confidence != null ? ` · ${e.confidence}% sure` : ''}
            </Text>
          </Pressable>
        ))}
        {events.length > SHOWN && <Text style={{ color: t.muted, paddingVertical: 10 }}>The first {SHOWN} of {events.length}. The website shows them all.</Text>}
      </Card>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  heading: { fontSize: 13, fontWeight: '600', paddingTop: 12, paddingBottom: 8 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingVertical: 10 },
  chip: { borderWidth: 1, borderRadius: 16, paddingHorizontal: 12, paddingVertical: 7 },
  note: { fontSize: 13, lineHeight: 18, marginBottom: 16 },
  night: { paddingVertical: 12, borderTopWidth: StyleSheet.hairlineWidth },
  event: { flexDirection: 'row', alignItems: 'center', paddingVertical: 11, borderTopWidth: StyleSheet.hairlineWidth, gap: 6 },
});
