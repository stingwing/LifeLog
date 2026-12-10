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

const dayDiff = (a: Date, b: Date) =>
  Math.round((new Date(b.getFullYear(), b.getMonth(), b.getDate()).getTime() - new Date(a.getFullYear(), a.getMonth(), a.getDate()).getTime()) / 86_400_000);

/**
 * Pick a day, or a range of days, from a month calendar. Days after `max` can't be chosen.
 * A single day comes back as `onPick(d, d)`; a range as `onPick(first, last)`, both days included.
 */
export function DateSheet({
  visible,
  start: value,
  end,
  max,
  onPick,
  onClose,
}: {
  visible: boolean;
  start: Date;
  end: Date;
  max: Date;
  onPick: (start: Date, end: Date) => void;
  onClose: () => void;
}) {
  const t = useTheme();
  const [month, setMonth] = useState(() => new Date(end.getFullYear(), end.getMonth(), 1));
  const [rangeMode, setRangeMode] = useState(false);
  // In range mode: the first day tapped, then both ends once the second is tapped.
  const [from, setFrom] = useState<Date | null>(null);
  const [to, setTo] = useState<Date | null>(null);
  // Each time it opens, start on the month of what's being shown, in the mode it's showing.
  const [wasVisible, setWasVisible] = useState(visible);
  if (visible !== wasVisible) {
    setWasVisible(visible);
    if (visible) {
      const isRange = !sameDay(value, end);
      setMonth(new Date(end.getFullYear(), end.getMonth(), 1));
      setRangeMode(isRange);
      setFrom(isRange ? value : null);
      setTo(isRange ? end : null);
    }
  }

  function tap(d: Date) {
    if (!rangeMode) return onPick(d, d);
    if (!from || to) {
      // Start a new range.
      setFrom(d);
      setTo(null);
    } else if (d.getTime() < from.getTime()) {
      setTo(from);
      setFrom(d);
    } else {
      setTo(d);
    }
  }
  const lo = rangeMode ? from : value;
  const hi = rangeMode ? (to ?? from) : value;
  const rangeDays = from && to ? dayDiff(from, to) + 1 : 0;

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
    <Sheet visible={visible} onClose={onClose} title={rangeMode ? 'Show a range of days' : 'Go to a day'}>
      <View style={[styles.segmented, { borderColor: t.accent }]}>
        {(['Day', 'Range'] as const).map((label) => {
          const on = (label === 'Range') === rangeMode;
          return (
            <Pressable
              key={label}
              onPress={() => {
                setRangeMode(label === 'Range');
                setFrom(null);
                setTo(null);
              }}
              style={[styles.segment, on && { backgroundColor: t.accent }]}>
              <Text style={{ color: on ? '#fff' : t.accent, fontWeight: '600' }}>{label}</Text>
            </Pressable>
          );
        })}
      </View>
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
            const off = d.getTime() > max.getTime();
            const isLo = !!lo && sameDay(d, lo);
            const isHi = !!hi && sameDay(d, hi);
            const selected = isLo || isHi;
            const inside = !!lo && !!hi && d.getTime() >= lo.getTime() && d.getTime() <= hi.getTime();
            const today = sameDay(d, new Date());
            return (
              <Pressable key={j} style={styles.cell} disabled={off} onPress={() => tap(d)}>
                {inside && !(isLo && isHi) && (
                  <View
                    pointerEvents="none"
                    style={[
                      styles.band,
                      { backgroundColor: t.accent },
                      isLo && { left: '50%' },
                      isHi && { right: '50%' },
                    ]}
                  />
                )}
                <View style={[styles.dayCircle, selected && { backgroundColor: t.accent }]}>
                  <Text
                    style={{
                      fontSize: 16,
                      color: selected ? '#fff' : today ? t.accent : t.fg,
                      fontWeight: today || selected ? '600' : '400',
                      opacity: off ? 0.3 : 1,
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
      {rangeMode ? (
        <>
          <Text style={{ color: t.muted, fontSize: 13, textAlign: 'center', marginBottom: 8 }}>
            {!from
              ? 'Tap the first day'
              : !to
                ? 'Now tap the last day'
                : `${rangeDays} day${rangeDays > 1 ? 's' : ''} selected`}
          </Text>
          <Button
            title={from && to ? `Show ${rangeDays} day${rangeDays > 1 ? 's' : ''}` : 'Show range'}
            disabled={!from || !to}
            onPress={() => from && to && onPick(from, to)}
          />
        </>
      ) : (
        <Button
          title="Today"
          onPress={() => {
            const d = new Date(max.getFullYear(), max.getMonth(), max.getDate());
            onPick(d, d);
          }}
        />
      )}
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
  band: { position: 'absolute', left: 0, right: 0, top: 3, bottom: 3, opacity: 0.18 },
  segmented: { flexDirection: 'row', borderWidth: 1, borderRadius: 9, overflow: 'hidden', marginBottom: 12, alignSelf: 'center' },
  segment: { paddingVertical: 6, paddingHorizontal: 28 },
  dayCircle: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center' },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.35)' },
  sheet: { padding: 16, paddingBottom: 32, borderTopLeftRadius: 16, borderTopRightRadius: 16 },
  title: { fontSize: 17, fontWeight: '600', marginBottom: 12, textAlign: 'center' },
  option: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  input: { fontSize: 17, borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, marginBottom: 12 },
});
