import { useEffect, useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, TextInput } from 'react-native';
import { fetchWithTimeout } from '../lib/server';
import { getSettings, saveSettings, serverUrls, type ServerSettings } from '../lib/settings';
import { Button, Card, useTheme } from '../lib/ui';

export default function SettingsScreen() {
  const t = useTheme();
  const [s, setS] = useState<ServerSettings | null>(null);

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

  /** Checks each address on its own, so you can see which ones work from where you are now. */
  async function test() {
    const urls = serverUrls(s!);
    if (!urls.length) return Alert.alert('Enter a server address first');
    const lines = await Promise.all(
      urls.map(async (url) => {
        try {
          const res = await fetchWithTimeout(
            `${url}/api/stats`,
            { headers: { Authorization: `Bearer ${s!.apiToken.trim()}` } },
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
    const ok = lines.some((l) => l.startsWith('✓'));
    Alert.alert(ok ? 'Connected' : 'Could not connect', lines.join('\n\n'));
  }

  return (
    <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={{ padding: 16 }} keyboardShouldPersistTaps="handled">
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
        <Text style={[label, { marginTop: 4 }]}>
          Either one is enough. With both, the app uses whichever it can reach.
        </Text>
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
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  label: { fontSize: 13, marginTop: 12, marginBottom: 6 },
  input: { fontSize: 16, borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, marginBottom: 4 },
});
