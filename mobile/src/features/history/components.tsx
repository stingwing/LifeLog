import { useEffect, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { MODE_ICON, MODE_LABEL, MODES, type TransportMode } from '../../../../shared/transport.ts';
import { Button, useTheme } from '../../lib/ui';

function Sheet({ visible, onClose, title, children }: { visible: boolean; onClose: () => void; title: string; children: React.ReactNode }) {
  const t = useTheme();
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose} />
      <View style={[styles.sheet, { backgroundColor: t.card }]}>
        <Text style={[styles.title, { color: t.fg }]}>{title}</Text>
        {children}
      </View>
    </Modal>
  );
}

/** Pick how a leg of a trip was travelled. */
export function ModeSheet({
  visible,
  current,
  onPick,
  onClose,
}: {
  visible: boolean;
  current: TransportMode | null;
  onPick: (m: TransportMode) => void;
  onClose: () => void;
}) {
  const t = useTheme();
  return (
    <Sheet visible={visible} onClose={onClose} title="How did you travel?">
      <ScrollView style={{ maxHeight: 420 }}>
        {MODES.filter((m) => m !== 'unknown').map((m) => (
          <Pressable key={m} onPress={() => onPick(m)} style={[styles.option, { borderColor: t.line }]}>
            <Text style={{ fontSize: 17, color: t.fg }}>
              {MODE_ICON[m]}  {MODE_LABEL[m]}
            </Text>
            {m === current && <Text style={{ color: t.accent, fontSize: 17 }}>✓</Text>}
          </Pressable>
        ))}
        <Pressable onPress={() => onPick('unknown')} style={[styles.option, { borderColor: t.line }]}>
          <Text style={{ fontSize: 15, color: t.muted }}>Let LifeLog work it out again</Text>
        </Pressable>
      </ScrollView>
      <Button title="Cancel" kind="secondary" onPress={onClose} />
    </Sheet>
  );
}

/** Type a name for a place. */
export function NameSheet({
  visible,
  initial,
  title,
  onSave,
  onClose,
}: {
  visible: boolean;
  initial: string;
  title: string;
  onSave: (name: string) => void;
  onClose: () => void;
}) {
  const t = useTheme();
  const [name, setName] = useState(initial);
  useEffect(() => {
    if (visible) setName(initial);
  }, [visible, initial]);
  return (
    <Sheet visible={visible} onClose={onClose} title={title}>
      <TextInput
        value={name}
        onChangeText={setName}
        placeholder="e.g. Home, Work, Gym"
        placeholderTextColor={t.muted}
        autoFocus
        style={[styles.input, { color: t.fg, borderColor: t.line }]}
        onSubmitEditing={() => name.trim() && onSave(name.trim())}
        returnKeyType="done"
      />
      <Button title="Save" onPress={() => name.trim() && onSave(name.trim())} disabled={!name.trim()} />
      <Button title="Cancel" kind="secondary" onPress={onClose} />
    </Sheet>
  );
}

const WEEKDAYS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** Pick a day from a month calendar. Days after `max` can't be chosen. */
export function DateSheet({
  visible,
  value,
  max,
  onPick,
  onClose,
}: {
  visible: boolean;
  value: Date;
  max: Date;
  onPick: (d: Date) => void;
  onClose: () => void;
}) {
  const t = useTheme();
  const [month, setMonth] = useState(() => new Date(value.getFullYear(), value.getMonth(), 1));
  // Each time it opens, start on the month of the day being shown.
  const [wasVisible, setWasVisible] = useState(visible);
  if (visible !== wasVisible) {
    setWasVisible(visible);
    if (visible) setMonth(new Date(value.getFullYear(), value.getMonth(), 1));
  }

  // Weeks start on Monday; blanks pad the first week.
  const lead = (month.getDay() + 6) % 7;
  const count = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const cells: (Date | null)[] = [
    ...Array.from({ length: lead }, () => null),
    ...Array.from({ length: count }, (_, i) => new Date(month.getFullYear(), month.getMonth(), i + 1)),
  ];
  while (cells.length % 7) cells.push(null);
  const weeks = Array.from({ length: cells.length / 7 }, (_, i) => cells.slice(i * 7, i * 7 + 7));

  const atMax = month.getFullYear() === max.getFullYear() && month.getMonth() === max.getMonth();
  const move = (n: number) => setMonth(new Date(month.getFullYear(), month.getMonth() + n, 1));

  return (
    <Sheet visible={visible} onClose={onClose} title="Go to a day">
      <View style={styles.monthNav}>
        <Pressable onPress={() => move(-1)} hitSlop={12}>
          <Text style={[styles.monthArrow, { color: t.accent }]}>‹</Text>
        </Pressable>
        <Text style={{ color: t.fg, fontSize: 16, fontWeight: '600' }}>
          {month.toLocaleDateString([], { month: 'long', year: 'numeric' })}
        </Text>
        <Pressable onPress={() => move(1)} disabled={atMax} hitSlop={12}>
          <Text style={[styles.monthArrow, { color: t.accent, opacity: atMax ? 0.3 : 1 }]}>›</Text>
        </Pressable>
      </View>
      <View style={styles.week}>
        {WEEKDAYS.map((w, i) => (
          <Text key={i} style={[styles.weekday, { color: t.muted }]}>
            {w}
          </Text>
        ))}
      </View>
      {weeks.map((week, i) => (
        <View key={i} style={styles.week}>
          {week.map((d, j) => {
            if (!d) return <View key={j} style={styles.cell} />;
            const future = d.getTime() > max.getTime();
            const selected = sameDay(d, value);
            const today = sameDay(d, new Date());
            return (
              <Pressable key={j} style={styles.cell} disabled={future} onPress={() => onPick(d)}>
                <View style={[styles.dayCircle, selected && { backgroundColor: t.accent }]}>
                  <Text
                    style={{
                      fontSize: 16,
                      color: selected ? '#fff' : today ? t.accent : t.fg,
                      fontWeight: today || selected ? '600' : '400',
                      opacity: future ? 0.3 : 1,
                    }}>
                    {d.getDate()}
                  </Text>
                </View>
              </Pressable>
            );
          })}
        </View>
      ))}
      <View style={{ height: 12 }} />
      <Button title="Today" onPress={() => onPick(new Date(max.getFullYear(), max.getMonth(), max.getDate()))} />
      <Button title="Cancel" kind="secondary" onPress={onClose} />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  monthNav: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 },
  monthArrow: { fontSize: 30, paddingHorizontal: 12, lineHeight: 32 },
  week: { flexDirection: 'row' },
  weekday: { flex: 1, fontSize: 12, lineHeight: 24, textAlign: 'center' },
  cell: { flex: 1, height: 44, alignItems: 'center', justifyContent: 'center' },
  dayCircle: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center' },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.35)' },
  sheet: { padding: 16, paddingBottom: 32, borderTopLeftRadius: 16, borderTopRightRadius: 16 },
  title: { fontSize: 17, fontWeight: '600', marginBottom: 12, textAlign: 'center' },
  option: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  input: { fontSize: 17, borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, marginBottom: 12 },
});
