import { useEffect, useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, TextInput } from 'react-native';
import { getSettings, saveSettings, type ServerSettings } from '../lib/settings';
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

  async function test() {
    try {
      const url = s!.serverUrl.trim().replace(/\/+$/, '');
      const res = await fetch(`${url}/api/stats`, { headers: { Authorization: `Bearer ${s!.apiToken.trim()}` } });
      if (res.status === 401) throw new Error('Server is reachable but the token is wrong.');
      if (!res.ok) throw new Error(`Server error ${res.status}`);
      const stats = await res.json();
      Alert.alert('Connected', `The server has ${stats.total} points stored.`);
    } catch (e) {
      Alert.alert('Could not connect', (e as Error).message);
    }
  }

  return (
    <ScrollView style={{ backgroundColor: t.bg }} contentContainerStyle={{ padding: 16 }} keyboardShouldPersistTaps="handled">
      <Card>
        <Text style={label}>Server address</Text>
        <TextInput
          style={input}
          value={s.serverUrl}
          onChangeText={(v) => setS({ ...s, serverUrl: v })}
          placeholder="http://dell:8787"
          placeholderTextColor={t.muted}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
        />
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
