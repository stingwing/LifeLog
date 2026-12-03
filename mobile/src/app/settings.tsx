import * as Clipboard from 'expo-clipboard';
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import { useEffect, useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, TextInput } from 'react-native';
import { downloadAll } from '../features/location/history';
import { fetchWithTimeout } from '../lib/server';
import { getSettings, saveSettings, serverUrls, type ServerSettings } from '../lib/settings';
import { parseSetupBlock, setupProblem } from '../lib/setupBlock';
import { Button, Card, useTheme } from '../lib/ui';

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
        return `✓ ${url}\n   ${stats.total} points stored`;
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

  useEffect(() => {
    getSettings().then(setS);
  }, []);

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
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  heading: { fontSize: 13, marginBottom: 6, marginLeft: 4 },
  label: { fontSize: 13, marginTop: 12, marginBottom: 6, lineHeight: 18 },
  input: { fontSize: 16, borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, marginBottom: 4 },
});
