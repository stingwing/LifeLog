import type { ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View, useColorScheme } from 'react-native';

export function useTheme() {
  const dark = useColorScheme() === 'dark';
  return {
    bg: dark ? '#000' : '#f2f2f7',
    card: dark ? '#1c1c1e' : '#fff',
    fg: dark ? '#f2f2f7' : '#1d1d1f',
    muted: dark ? '#98989d' : '#6e6e73',
    line: dark ? '#38383a' : '#e5e5ea',
    accent: '#0a84ff',
    danger: '#ff453a',
    ok: '#30d158',
  };
}

export function Card({ children }: { children: ReactNode }) {
  const t = useTheme();
  return <View style={[styles.card, { backgroundColor: t.card }]}>{children}</View>;
}

export function Row({ label, value, tone }: { label: string; value: string; tone?: 'ok' | 'danger' }) {
  const t = useTheme();
  return (
    <View style={[styles.row, { borderColor: t.line }]}>
      <Text style={[styles.label, { color: t.muted }]}>{label}</Text>
      <Text style={[styles.value, { color: tone ? t[tone] : t.fg }]}>{value}</Text>
    </View>
  );
}

export function Button({
  title,
  onPress,
  kind = 'primary',
  disabled,
}: {
  title: string;
  onPress: () => void;
  kind?: 'primary' | 'secondary' | 'danger';
  disabled?: boolean;
}) {
  const t = useTheme();
  const bg = kind === 'primary' ? t.accent : kind === 'danger' ? t.danger : 'transparent';
  const fg = kind === 'secondary' ? t.accent : '#fff';
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [
        styles.button,
        { backgroundColor: bg, borderColor: t.accent, opacity: disabled ? 0.4 : pressed ? 0.7 : 1 },
        kind === 'secondary' && { borderWidth: 1 },
      ]}>
      <Text style={[styles.buttonText, { color: fg }]}>{title}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: 14, paddingHorizontal: 16, paddingVertical: 4, marginBottom: 16 },
  row: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, gap: 12 },
  label: { fontSize: 15 },
  value: { fontSize: 15, fontWeight: '500', flexShrink: 1, textAlign: 'right' },
  button: { borderRadius: 12, paddingVertical: 14, alignItems: 'center', marginBottom: 10 },
  buttonText: { fontSize: 16, fontWeight: '600' },
});
