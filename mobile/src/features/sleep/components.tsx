import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { SOUND_KINDS, SOUND_LABEL, type Night } from '../../../../shared/sleep.ts';
import { useTheme } from '../../lib/ui';

const LABEL_W = 104;
/** Where the plot starts on the screen: the screen's and the card's padding, then the labels. */
const LEFT = 16 + 16 + LABEL_W;
const PLOT_H = 72;
const COLUMN = 3; // bar plus the gap beside it

/** Round clock times to label under the chart: at most four, on whole hours (or minutes, for a short recording). */
function ticks(start: number, end: number) {
  const steps = [1, 5, 15, 30, 60, 120, 180, 240].map((m) => m * 60_000);
  const step = steps.find((s) => (end - start) / s <= 4) ?? 360 * 60_000;
  const midnight = new Date(start).setHours(0, 0, 0, 0);
  const out: number[] = [];
  for (let t = midnight + Math.ceil((start - midnight) / step) * step; t < end; t += step) out.push(t);
  return out;
}

const clock = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/**
 * The night at a glance: loudness, then one row per kind of sound. Rows are told apart by their labels and
 * position, never by colour, and the two parts of a loudness bar by which is on top.
 */
export function NightChart({ night, onPick }: { night: Night; onPick: (ts: number) => void }) {
  const t = useTheme();
  const [width, setWidth] = useState(0);
  const span = Math.max(1, night.end - night.start);
  const x = (ts: number) => ((ts - night.start) / span) * width;

  // Fold the loudness steps into as many columns as fit.
  const { typical, peak } = night.levels;
  const columns = Math.min(typical.length, Math.floor(width / COLUMN));
  const bars = Array.from({ length: columns }, (_, i) => {
    const a = Math.floor((i * typical.length) / columns);
    const b = Math.max(a + 1, Math.floor(((i + 1) * typical.length) / columns));
    const mids = typical.slice(a, b).filter((v) => v != null);
    const tops = peak.slice(a, b).filter((v) => v != null);
    return tops.length ? { typical: mids.reduce((s, v) => s + v, 0) / mids.length, peak: Math.max(...tops) } : null;
  });
  const top = Math.max(20, ...peak.map((v) => v ?? 0));
  const rows = [
    ...SOUND_KINDS.filter((k) => night.totals[k].count > 0).map((k) => ({ label: SOUND_LABEL[k], spans: night.events.filter((e) => e.kind === k), hollow: false })),
    ...(night.notRecorded.length ? [{ label: 'Not recorded', spans: night.notRecorded, hollow: true }] : []),
  ];

  return (
    <View style={{ paddingVertical: 12 }}>
      <View style={styles.row}>
        <Text style={[styles.label, { color: t.muted }]}>Loudness</Text>
        <Pressable
          style={[styles.plot, { height: PLOT_H, borderColor: t.line }]}
          onPress={(e) => width > 0 && onPick(night.start + (Math.min(width, Math.max(0, e.nativeEvent.pageX - LEFT)) / width) * span)}
          onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
          accessibilityRole="button"
          accessibilityLabel={`Loudness through the night. Loudest: ${Math.round(top)} decibels above the quietest part. Tap to listen.`}>
          {bars.map((b, i) =>
            b ? (
              <View key={i} style={{ position: 'absolute', bottom: 0, left: (i * width) / columns, width: COLUMN - 1, height: Math.max(1, (b.peak / top) * PLOT_H), backgroundColor: t.muted + '99' }}>
                <View style={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: Math.max(1, (b.typical / top) * PLOT_H), backgroundColor: t.accent }} />
              </View>
            ) : null,
          )}
        </Pressable>
      </View>
      {rows.map((r) => (
        <View key={r.label} style={styles.row}>
          <Text style={[styles.label, { color: t.fg }]} numberOfLines={1}>
            {r.label}
          </Text>
          <View style={[styles.plot, { height: 24, borderColor: t.line }]}>
            {width > 0 &&
              r.spans.map((s) => (
                <View
                  key={s.start}
                  style={[
                    { position: 'absolute', top: 5, bottom: 5, left: Math.min(x(s.start), width - 2), width: Math.max(2, x(s.end) - x(s.start)), borderRadius: 2 },
                    r.hollow ? { borderWidth: 1, borderColor: t.fg } : { backgroundColor: t.fg },
                  ]}
                />
              ))}
          </View>
        </View>
      ))}
      <View style={styles.row}>
        <View style={{ width: LABEL_W }} />
        <View style={{ flex: 1, height: 18 }}>
          {width > 0 &&
            ticks(night.start, night.end)
              .filter((ts) => x(ts) < width - 24)
              .map((ts) => (
                <Text key={ts} style={{ position: 'absolute', left: Math.max(0, x(ts) - 30), width: 60, textAlign: x(ts) < 30 ? 'left' : 'center', fontSize: 11, color: t.muted, top: 3 }}>
                  {clock(ts)}
                </Text>
              ))}
        </View>
      </View>
      <Text style={{ color: t.muted, fontSize: 12, marginTop: 6 }}>
        Loudness is above the quietest part of the night. The lower, blue part of each bar is typical; the grey above it is the loudest
        moment (up to {Math.round(top)} dB).
        Tap it to hear 30 seconds from there.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  label: { width: LABEL_W, fontSize: 12, paddingRight: 6 },
  plot: { flex: 1, borderBottomWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
});
