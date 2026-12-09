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

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.35)' },
  sheet: { padding: 16, paddingBottom: 32, borderTopLeftRadius: 16, borderTopRightRadius: 16 },
  title: { fontSize: 17, fontWeight: '600', marginBottom: 12, textAlign: 'center' },
  option: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  input: { fontSize: 17, borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, padding: 12, marginBottom: 12 },
});
