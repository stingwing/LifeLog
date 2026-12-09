import * as Clipboard from 'expo-clipboard';
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import * as Location from 'expo-location';
import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Alert, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { newId } from '../../../shared/places.ts';
import type { PrivateZone } from '../../../shared/privacy.ts';
import { syncMotion } from '../features/history/remote';
import { shareDatabaseBackup, shareTrack } from '../features/history/share';
import { deleteZone, getZones, saveZone } from '../features/history/store';
import { downloadAll } from '../features/location/history';
import { getAccuracyPrefs, setAccuracyPrefs, type AccuracyPrefs } from '../features/location/tracking';
import { motionAvailable, motionPermission } from '../features/motion';
import { fetchWithTimeout, serverFetch } from '../lib/server';
import { getSettings, saveSettings, serverUrls, type ServerSettings } from '../lib/settings';
import { parseSetupBlock, setupProblem } from '../lib/setupBlock';
import { Button, Card, Row, useTheme } from '../lib/ui';

const DAY = 86_400_000;

function backupText(ts: number | null | undefined) {
  if (!ts) return 'No backups found';
  const days = Math.floor((Date.now() - ts) / DAY);
  return days < 1 ? 'Today' : `${days} day${days > 1 ? 's' : ''} ago`;
}

const MOTION_TEXT: Record<string, string> = {
  authorized: 'On',
  notDetermined: 'Not turned on yet',
  denied: 'Off (see below)',
  restricted: 'Not allowed on this phone',
  unavailable: 'Not available on this phone',
};

/** Checks each address on its own, so you can see which ones work from where you are now. */
async function checkAddresses(s: ServerSettings): Promise<{ ok: boolean; report: string }> {
  const urls = serverUrls(s);
  if (!urls.length) return { ok: false, report: 'Enter a server address first.' };
  const lines = await Promise.all(
    urls.map(async (url) => {
      try {
        const res = await fetchWithTimeout(
          `${url}/api/stats`,
          { headers: { Authorization: `Bearer ${s.apiToken.trim()}` } },
          10_000,
        );
        if (res.status === 401) return `✗ ${url}\n   reachable, but the token is wrong`;
        if (!res.ok) return `✗ ${url}\n   server error ${res.status}`;
        const stats = await res.json();
        return `✓ ${url}\n   ${stats.total} points stored · last backup: ${backupText(stats.lastBackup)}`;
      } catch (e) {
        return `✗ ${url}\n   ${(e as Error).message}`;
      }
    }),
  );
  return { ok: lines.some((l) => l.startsWith('✓')), report: lines.join('\n\n') };
}

export default function SettingsScreen() {
  const t = useTheme();
  const [s, setS] = useState<ServerSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');

  const [zones, setZones] = useState<PrivateZone[]>([]);
  const [motion, setMotion] = useState(motionPermission());
  const [lastBackup, setLastBackup] = useState<number | null | undefined>(undefined);
  const [accuracy, setAccuracy] = useState<AccuracyPrefs>({ alwaysHigh: false, highWhenActive: false });

  useEffect(() => {
    getSettings().then(setS);
    getAccuracyPrefs().then(setAccuracy);
  }, []);

  async function changeAccuracy(next: AccuracyPrefs) {
    if (next.highWhenActive && !accuracy.highWhenActive && motionPermission() !== 'authorized') {
      if (!motionAvailable()) {
        return Alert.alert('Needs motion detection', 'Motion detection is only available on iPhone.');
      }
      if (motionPermission() === 'notDetermined') await turnOnMotion();
      if (motionPermission() !== 'authorized') {
        return Alert.alert(
          'Needs motion detection',
          'Allow Motion & Fitness for LifeLog (Settings → Privacy & Security → Motion & Fitness), then try again.',
        );
      }
    }
    setAccuracy(next);
    try {
      await setAccuracyPrefs(next);
    } catch (e) {
      Alert.alert('Could not change accuracy', (e as Error).message);
    }
  }

  useFocusEffect(
    useCallback(() => {
      getZones().then(setZones);
      setMotion(motionPermission());
      (async () => {
        try {
          const { res } = await serverFetch(await getSettings(), '/api/stats', {}, 8_000);
          setLastBackup(((await res.json()) as { lastBackup: number | null }).lastBackup);
        } catch {
          setLastBackup(undefined);
        }
      })();
    }, []),
  );

  if (!s) return null;

  const input = [styles.input, { color: t.fg, borderColor: t.line }];
  const label = [styles.label, { color: t.muted }];

  async function save() {
    await saveSettings(s!);
    Alert.alert('Saved');
  }

  async function test() {
    const r = await checkAddresses(s!);
    Alert.alert(r.ok ? 'Connected' : 'Could not connect', r.report);
  }

  /** Fill in, save and test everything from one block of text. */
  async function applyBlock(text: string) {
    const parsed = parseSetupBlock(text);
    const problem = setupProblem(parsed);
    if (problem) return Alert.alert("That doesn't look like a LifeLog setup", problem);
    const next: ServerSettings = {
      // An address the block leaves out keeps whatever is already saved.
      serverUrl: parsed.serverUrl ?? s!.serverUrl,
      lanUrl: parsed.lanUrl ?? s!.lanUrl,
      apiToken: parsed.apiToken!,
      deviceName: parsed.deviceName ?? s!.deviceName,
    };
    await saveSettings(next);
    setS(await getSettings());
    const r = await checkAddresses(next);
    Alert.alert('Setup imported and saved', r.report);
  }

  async function pasteSetup() {
    const text = await Clipboard.getStringAsync();
    if (!text.trim()) {
      return Alert.alert('Clipboard is empty', 'Copy the setup block first (from `npm run phone-setup` on the server).');
    }
    await applyBlock(text);
  }

  async function importFile() {
    const pick = await DocumentPicker.getDocumentAsync({
      type: ['text/plain', 'application/json', 'public.text', '*/*'],
      copyToCacheDirectory: true,
    });
    if (pick.canceled || !pick.assets?.length) return;
    try {
      await applyBlock(await new File(pick.assets[0].uri).text());
    } catch (e) {
      Alert.alert('Could not read that file', (e as Error).message);
    }
  }

  async function copyHistory() {
    setBusy(true);
    setProgress('Starting…');
    try {
      const added = await downloadAll((done, total) => setProgress(`Month ${done} of ${total}…`));
      Alert.alert('History copied', added ? `Added ${added.toLocaleString()} points to this phone.` : 'This phone already had everything.');
    } catch (e) {
      Alert.alert('Could not copy history', (e as Error).message);
    } finally {
      setBusy(false);
      setProgress('');
    }
  }

  async function addZoneHere() {
    const perm = await Location.getForegroundPermissionsAsync();
    if (!perm.granted) return Alert.alert('Location permission needed', 'Start recording on the Location tab first.');
    let here: Location.LocationObject;
    try {
      here = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
    } catch (e) {
      return Alert.alert('Could not get your location', (e as Error).message);
    }
    const save = async (radius: number, action: PrivateZone['action']) => {
      await saveZone({
        id: newId(),
        name: `Zone ${Math.max(0, ...zones.map((z) => Number(/^Zone (\d+)$/.exec(z.name)?.[1] ?? 0))) + 1}`,
        lat: here.coords.latitude,
        lon: here.coords.longitude,
        radius,
        action,
      });
      setZones(await getZones());
    };
    const pickAction = (radius: number) =>
      Alert.alert('What should happen there?', 'Applies to new points from now on.', [
        { text: 'Blur: record only that I was here', onPress: () => save(radius, 'blur') },
        { text: "Don't record here at all", onPress: () => save(radius, 'skip') },
        { text: 'Cancel', style: 'cancel' },
      ]);
    Alert.alert('Private zone around where you are now', 'How big?', [
      { text: '150 m', onPress: () => pickAction(150) },
      { text: '300 m', onPress: () => pickAction(300) },
      { text: '600 m', onPress: () => pickAction(600) },
      { text: 'Cancel', style: 'cancel' },
    ]);
  }

  function zoneActions(z: PrivateZone) {
    Alert.alert(z.name, `${z.radius} m · ${z.action === 'blur' ? 'blurred' : 'not recorded'}`, [
      {
        text: z.action === 'blur' ? "Change to: don't record" : 'Change to: blur',
        onPress: async () => {
          await saveZone({ ...z, action: z.action === 'blur' ? 'skip' : 'blur' });
          setZones(await getZones());
        },
      },
      {
        text: 'Remove zone',
        style: 'destructive',
        onPress: async () => {
          await deleteZone(z.id);
          setZones(await getZones());
        },
      },
      { text: 'Cancel', style: 'cancel' },
    ]);
  }

  async function turnOnMotion() {
    try {
      await syncMotion();
    } catch {
      // Reading worked if permission was given; sending to the server can wait for the next upload.
    }
    const now = motionPermission();
    setMotion(now);
    if (now === 'denied') {
      Alert.alert('Motion & Fitness is off', 'Turn it on in Settings → Privacy & Security → Motion & Fitness → LifeLog.');
    }
  }

  async function exportDays(days: number | null) {
    setBusy(true);
    try {
      const to = Date.now() + 60_000;
      const from = days ? to - days * DAY : 0;
      const n = await shareTrack(from, to, 'gpx', days ? `last-${days}-days` : 'everything');
      if (!n) Alert.alert('Nothing to export', 'No points on this phone for that period.');
    } catch (e) {
      Alert.alert('Could not export', (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function backupPhone() {
    setBusy(true);
    try {
      await shareDatabaseBackup();
    } catch (e) {
      Alert.alert('Could not back up', (e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={{ padding: 16 }} keyboardShouldPersistTaps="handled">
      <Text style={[styles.heading, { color: t.muted }]}>QUICK SETUP</Text>
      <Card>
        <Text style={[label, { marginBottom: 10 }]}>
          On the server run  npm run phone-setup , then copy the block it prints (or send yourself the
          phone-setup.txt file it writes) and import it here. It fills in, saves and tests everything below.
        </Text>
        <Button title="Paste setup" onPress={pasteSetup} />
        <Button title="Import setup file" kind="secondary" onPress={importFile} />
      </Card>

      <Text style={[styles.heading, { color: t.muted }]}>SERVER</Text>
      <Card>
        <Text style={label}>Server address (Tailscale, works anywhere)</Text>
        <TextInput
          style={input}
          value={s.serverUrl}
          onChangeText={(v) => setS({ ...s, serverUrl: v })}
          placeholder="https://dell.your-tailnet.ts.net"
          placeholderTextColor={t.muted}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
        />
        <Text style={label}>Home network address (optional)</Text>
        <TextInput
          style={input}
          value={s.lanUrl}
          onChangeText={(v) => setS({ ...s, lanUrl: v })}
          placeholder="http://192.168.20.10:8787"
          placeholderTextColor={t.muted}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
        />
        <Text style={[label, { marginTop: 4 }]}>Either one is enough. With both, the app uses whichever it can reach.</Text>
        <Text style={label}>API token</Text>
        <TextInput
          style={input}
          value={s.apiToken}
          onChangeText={(v) => setS({ ...s, apiToken: v })}
          placeholder="API_TOKEN from the server's .env"
          placeholderTextColor={t.muted}
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry
        />
        <Text style={label}>Device name</Text>
        <TextInput
          style={input}
          value={s.deviceName}
          onChangeText={(v) => setS({ ...s, deviceName: v })}
          placeholder="iphone"
          placeholderTextColor={t.muted}
          autoCapitalize="none"
        />
      </Card>
      <Button title="Save" onPress={save} />
      <Button title="Test connection" kind="secondary" onPress={test} />

      <Text style={[styles.heading, { color: t.muted, marginTop: 16 }]}>HISTORY</Text>
      <Card>
        <Text style={[label, { marginBottom: 10 }]}>
          This phone keeps every point it records. To also keep what's only on the server (older history, Google
          imports), copy it here once. Running it again only adds what's missing.
        </Text>
        <Button title={progress || 'Copy full history to this phone'} kind="secondary" onPress={copyHistory} disabled={busy} />
      </Card>

      <Text style={[styles.heading, { color: t.muted, marginTop: 16 }]}>HOW YOU TRAVELLED</Text>
      <Card>
        <Row label="Motion sensors" value={MOTION_TEXT[motion] ?? motion} tone={motion === 'authorized' ? 'ok' : undefined} />
        <Text style={[label, { marginBottom: 10 }]}>
          The phone's motion sensors tell walking, running, cycling and driving apart much better than speed alone,
          using very little battery. LifeLog reads them now and then and sends them to your server with your points.
          {motion === 'denied' ? '\n\nTurn it on in Settings → Privacy & Security → Motion & Fitness → LifeLog.' : ''}
        </Text>
        {motionAvailable() && motion === 'notDetermined' && (
          <Button title="Turn on motion detection" kind="secondary" onPress={turnOnMotion} />
        )}
      </Card>

      <Text style={[styles.heading, { color: t.muted, marginTop: 16 }]}>RECORDING ACCURACY</Text>
      <Card>
        <Text style={[label, { marginBottom: 4 }]}>
          Normally LifeLog uses Wi-Fi and mobile towers (accurate to roughly 50–100 m), which is light on the battery
          and fine for driving. GPS (about 5–10 m) gives much cleaner walking and cycling routes but uses noticeably
          more battery while it's on. Either way, accuracy drops while you stay put, and below 20% battery.
        </Text>
        <View style={[styles.switchRow, { borderColor: t.line }]}>
          <View style={{ flex: 1 }}>
            <Text style={{ color: t.fg, fontSize: 15 }}>High accuracy on foot and by bike</Text>
            <Text style={{ color: t.muted, fontSize: 13 }}>
              GPS while the motion sensors say you're walking, running or cycling. Switches over within a minute or two.
            </Text>
          </View>
          <Switch
            value={accuracy.highWhenActive}
            onValueChange={(v) => changeAccuracy({ ...accuracy, highWhenActive: v })}
          />
        </View>
        <View style={[styles.switchRow, { borderColor: t.line, borderBottomWidth: 0 }]}>
          <View style={{ flex: 1 }}>
            <Text style={{ color: t.fg, fontSize: 15 }}>Always use high accuracy</Text>
            <Text style={{ color: t.muted, fontSize: 13 }}>GPS whenever you're moving, including driving. Uses the most battery.</Text>
          </View>
          <Switch value={accuracy.alwaysHigh} onValueChange={(v) => changeAccuracy({ ...accuracy, alwaysHigh: v })} />
        </View>
      </Card>

      <Text style={[styles.heading, { color: t.muted, marginTop: 16 }]}>PRIVATE ZONES</Text>
      <Card>
        <Text style={[label, { marginBottom: 6 }]}>
          Areas where your location is blurred (only "I was here" is kept) or not recorded at all. Applied on this
          phone before anything is stored or uploaded; points already recorded stay as they are.
        </Text>
        {zones.map((z) => (
          <Text key={z.id} onPress={() => zoneActions(z)} style={[styles.zone, { color: t.fg, borderColor: t.line }]}>
            {z.action === 'blur' ? '🌫️' : '🚫'}  {z.name} · {z.radius} m · {z.action === 'blur' ? 'blurred' : 'not recorded'}
          </Text>
        ))}
        <Button title="Add a zone where I am now" kind="secondary" onPress={addZoneHere} />
      </Card>

      <Text style={[styles.heading, { color: t.muted, marginTop: 16 }]}>EXPORT AND BACKUP</Text>
      <Card>
        <Text style={[label, { marginBottom: 10 }]}>
          Share this phone's points as a GPX track (opens in most mapping and fitness apps). A single day can be
          shared from the Timeline as GPX or KML.
        </Text>
        <Button title="Last 7 days" kind="secondary" onPress={() => exportDays(7)} disabled={busy} />
        <Button title="Last 30 days" kind="secondary" onPress={() => exportDays(30)} disabled={busy} />
        <Button title="Everything" kind="secondary" onPress={() => exportDays(null)} disabled={busy} />
        <Text style={[label, { marginBottom: 10 }]}>
          A complete copy of what's on this phone (points, places, zones), to save in Files or iCloud Drive.
        </Text>
        <Button title="Back up this phone's data" kind="secondary" onPress={backupPhone} disabled={busy} />
        {lastBackup !== undefined && (
          <Row
            label="Server's last backup"
            value={backupText(lastBackup)}
            tone={lastBackup && Date.now() - lastBackup < 3 * DAY ? 'ok' : 'danger'}
          />
        )}
      </Card>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  heading: { fontSize: 13, marginBottom: 6, marginLeft: 4 },
  label: { fontSize: 13, marginTop: 12, marginBottom: 6, lineHeight: 18 },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  zone: { fontSize: 15, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth },
  input: { fontSize: 16, borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, marginBottom: 4 },
});
