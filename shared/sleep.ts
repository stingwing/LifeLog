/**
 * Turns a night's recording log into something to look at: sounds, long quiet gaps, loudness and the times that
 * weren't recorded. Used by the server and the app, so both always show the same night.
 *
 * The phone writes the log as the night goes on, one JSON object per line, so a crash loses at most the last few
 * seconds of it. Lines (`ts` is epoch ms):
 *   {"k":"start","ts":…,"id":"…","room":"…","v":1}
 *   {"k":"lvl","ts":…,"db":[-52,-51,…]}               loudness (dBFS), one number per second from ts
 *   {"k":"det","ts":…,"ms":3000,"c":{"snoring":82}}   what the classifier heard in a window, confidence in %
 *   {"k":"seg","n":0,"ts":…,"ms":300000,"bytes":…,"sha":"…"}  a finished audio file (000.m4a, 001.m4a…)
 *   {"k":"stop","ts":…,"why":"interruption"}          recording paused (a phone call, for example)
 *   {"k":"run","ts":…}                                recording carried on
 *   {"k":"end","ts":…,"why":"…"}                      the night was stopped
 *
 * The log keeps everything the classifier was at least a little sure of. The rules below are applied each time
 * it's read, never stored, so they can be tuned later and old nights improve too.
 */

export type SoundKind = 'snoring' | 'breathing' | 'gasp' | 'cough' | 'talking' | 'other' | 'quiet';

/** In the order they're shown. */
export const SOUND_KINDS: SoundKind[] = ['snoring', 'breathing', 'gasp', 'cough', 'talking', 'other', 'quiet'];

export const SOUND_LABEL: Record<SoundKind, string> = {
  snoring: 'Snoring',
  breathing: 'Breathing',
  gasp: 'Gasps',
  cough: 'Coughs, sneezes',
  talking: 'Talking',
  other: 'Other sounds',
  quiet: 'Long quiet gaps',
};

/** The classifier's own labels for each kind; anything else it's sure of is "other". */
const KIND_OF: Record<string, SoundKind> = {
  snoring: 'snoring',
  breathing: 'breathing',
  sigh: 'breathing',
  gasp: 'gasp',
  cough: 'cough',
  sneeze: 'cough',
  speech: 'talking',
  whispering: 'talking',
  shout: 'talking',
  laughter: 'talking',
};

/** How sure (%) the classifier must be, and how far apart two sounds can be and still count as one stretch. */
const RULES: Record<Exclude<SoundKind, 'quiet'>, { min: number; joinMs: number }> = {
  snoring: { min: 50, joinMs: 20_000 },
  breathing: { min: 50, joinMs: 20_000 },
  gasp: { min: 50, joinMs: 3_000 },
  cough: { min: 50, joinMs: 5_000 },
  talking: { min: 60, joinMs: 5_000 },
  other: { min: 60, joinMs: 5_000 },
};

/** A quiet gap: steady snoring or breathing stops for this long, then starts again. */
const QUIET_MIN_MS = 10_000;
const QUIET_MAX_MS = 90_000;
/** "Steady" means at least this many windows of it in the minute before. */
const QUIET_NEEDS = 6;
const BREATH_MIN = 40;
/** The gap has to be at least this much quieter than the breathing around it. */
const QUIET_DROP_DB = 3;

/** Missing loudness for longer than this shows as "not recorded". */
const HOLE_MS = 5_000;

export interface SleepEvent {
  kind: SoundKind;
  start: number;
  end: number;
  /** How sure the classifier was at best, 0–100 (null for quiet gaps, which are worked out, not heard). */
  confidence: number | null;
  /** The classifier's label, for "other" sounds. */
  label?: string;
}

export interface AudioSegment {
  n: number;
  start: number;
  end: number;
  bytes: number;
  sha256: string;
}

export interface Night {
  id: string;
  room: string;
  start: number;
  end: number;
  /** False if the app was stopped mid-night (or is still recording): the log has no end line. */
  finished: boolean;
  /** Why it ended or paused, for anything other than pressing Stop. */
  problems: { ts: number; why: string }[];
  recordedMs: number;
  notRecorded: { start: number; end: number }[];
  events: SleepEvent[];
  totals: Record<SoundKind, { count: number; ms: number }>;
  /** Loudness above the quietest part of the night, in dB, in steps of stepMs. null = not recorded. */
  levels: { start: number; stepMs: number; typical: (number | null)[]; peak: (number | null)[] };
  audio: AudioSegment[];
}

interface Window {
  ts: number;
  end: number;
  c: [label: string, confidence: number][];
}

/** Night ids are made on the phone: the start time and 8 random hex digits. Also a folder name on both sides. */
export const isNightId = (id: unknown): id is string => typeof id === 'string' && /^\d{13}-[0-9a-f]{8}$/.test(id);

/** The audio file for a segment: 000.m4a, 001.m4a… */
export const segmentFile = (n: number) => `${String(n).padStart(3, '0')}.m4a`;

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Reads a log. Returns null if it isn't one; damaged lines (a crash mid-write) are skipped. */
export function readNight(log: string): Night | null {
  let id = '';
  let room = '';
  let start = NaN;
  let end = NaN;
  let last = 0;
  const problems: Night['problems'] = [];
  const seconds: { ts: number; db: number }[] = [];
  const windows: Window[] = [];
  const audio = new Map<number, AudioSegment>();

  for (const line of log.split('\n')) {
    if (!line) continue;
    let r: any;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (!r || typeof r !== 'object' || !isNum(r.ts)) continue;
    if (r.k === 'start') {
      if (id || !isNightId(r.id)) continue;
      id = r.id;
      start = r.ts;
      room = typeof r.room === 'string' ? r.room.slice(0, 60) : '';
      last = Math.max(last, r.ts);
    } else if (r.k === 'lvl' && Array.isArray(r.db)) {
      r.db.forEach((db: unknown, i: number) => isNum(db) && seconds.push({ ts: r.ts + i * 1000, db }));
      last = Math.max(last, r.ts + r.db.length * 1000);
    } else if (r.k === 'det' && isNum(r.ms) && r.c && typeof r.c === 'object') {
      const c = Object.entries(r.c).filter((e): e is [string, number] => isNum(e[1]));
      if (c.length) windows.push({ ts: r.ts, end: r.ts + r.ms, c });
    } else if (r.k === 'seg' && Number.isInteger(r.n) && r.n >= 0 && r.n < 1000 && isNum(r.ms) && isNum(r.bytes) && /^[0-9a-f]{64}$/.test(r.sha)) {
      audio.set(r.n, { n: r.n, start: r.ts, end: r.ts + r.ms, bytes: r.bytes, sha256: r.sha });
      last = Math.max(last, r.ts + r.ms);
    } else if (r.k === 'stop' || r.k === 'end') {
      if (typeof r.why === 'string' && r.why) problems.push({ ts: r.ts, why: r.why.slice(0, 200) });
      if (r.k === 'end') end = r.ts;
      last = Math.max(last, r.ts);
    }
  }
  if (!id) return null;

  const finished = isNum(end);
  if (!finished) end = last;
  end = Math.max(end, start);
  seconds.sort((a, b) => a.ts - b.ts);
  windows.sort((a, b) => a.ts - b.ts);

  const notRecorded = holes(seconds, start, end);
  const missing = notRecorded.reduce((s, h) => s + h.end - h.start, 0);
  const events = [...sounds(windows), ...quietGaps(windows, seconds, notRecorded)].sort((a, b) => a.start - b.start);
  const totals = Object.fromEntries(SOUND_KINDS.map((k) => [k, { count: 0, ms: 0 }])) as Night['totals'];
  for (const e of events) {
    totals[e.kind].count++;
    totals[e.kind].ms += e.end - e.start;
  }
  return {
    id,
    room,
    start,
    end,
    finished,
    problems,
    recordedMs: end - start - missing,
    notRecorded,
    events,
    totals,
    levels: levels(seconds, start, end),
    audio: [...audio.values()].sort((a, b) => a.n - b.n),
  };
}

/** Stretches between start and end with no loudness readings: nothing was being recorded. */
function holes(seconds: { ts: number }[], start: number, end: number) {
  const out: { start: number; end: number }[] = [];
  let covered = start;
  for (const s of seconds) {
    if (s.ts - covered >= HOLE_MS) out.push({ start: covered, end: s.ts });
    covered = Math.max(covered, s.ts + 1000);
  }
  if (end - covered >= HOLE_MS) out.push({ start: covered, end });
  return out;
}

/** Joins windows of the same kind (for "other", the same label) into stretches. */
function sounds(windows: Window[]): SleepEvent[] {
  const out: SleepEvent[] = [];
  const open = new Map<string, SleepEvent>();
  for (const w of windows) {
    for (const [label, confidence] of w.c) {
      const kind = Object.hasOwn(KIND_OF, label) ? KIND_OF[label] : 'other';
      const rule = RULES[kind as Exclude<SoundKind, 'quiet'>];
      if (confidence < rule.min) continue;
      const key = kind === 'other' ? label : kind;
      const e = open.get(key);
      if (e && w.ts - e.end <= rule.joinMs) {
        e.end = Math.max(e.end, w.end);
        e.confidence = Math.max(e.confidence ?? 0, confidence);
      } else {
        const fresh: SleepEvent = { kind, start: w.ts, end: w.end, confidence, ...(kind === 'other' ? { label } : {}) };
        open.set(key, fresh);
        out.push(fresh);
      }
    }
  }
  return out;
}

/**
 * Steady snoring or breathing that stops for 10–90 seconds and starts again, with nothing else heard in between.
 * Only something to listen to: turning over or facing away from the phone looks just the same.
 */
function quietGaps(windows: Window[], seconds: { ts: number; db: number }[], missing: { start: number; end: number }[]): SleepEvent[] {
  const breaths = windows.filter((w) => w.c.some(([l, c]) => c >= BREATH_MIN && ['snoring', 'breathing', 'gasp'].includes(l)));
  const loudness = (from: number, to: number) => {
    let sum = 0;
    let n = 0;
    for (let i = firstAt(seconds, from); i < seconds.length && seconds[i].ts < to; i++) {
      sum += seconds[i].db;
      n++;
    }
    return n ? sum / n : null;
  };
  const out: SleepEvent[] = [];
  let end = -Infinity;
  for (let i = 0; i < breaths.length; i++) {
    const start = end;
    const next = breaths[i];
    end = Math.max(end, next.end);
    if (next.ts - start < QUIET_MIN_MS || next.ts - start > QUIET_MAX_MS) continue;
    if (i < QUIET_NEEDS || breaths[i - QUIET_NEEDS].ts < start - 60_000) continue;
    if (missing.some((h) => h.start < next.ts && h.end > start)) continue;
    // Anything else heard clearly in between (talking, a car) means it wasn't quiet.
    if (windows.some((w) => w.ts < next.ts && w.end > start && !breaths.includes(w) && w.c.some(([, c]) => c >= 60))) continue;
    const before = loudness(start - 20_000, start);
    const during = loudness(start, next.ts);
    if (before == null || during == null || before - during < QUIET_DROP_DB) continue;
    out.push({ kind: 'quiet', start, end: next.ts, confidence: null });
  }
  return out;
}

/** Index of the first second at or after `ts`. */
function firstAt(seconds: { ts: number }[], ts: number) {
  let lo = 0;
  let hi = seconds.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (seconds[mid].ts < ts) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300].map((s) => s * 1000);

/** Loudness in at most ~500 steps, above the quietest part of the night (its 5th percentile). */
function levels(seconds: { ts: number; db: number }[], start: number, end: number): Night['levels'] {
  const stepMs = STEPS.find((s) => (end - start) / s <= 500) ?? STEPS[STEPS.length - 1];
  const n = Math.min(2000, Math.max(0, Math.ceil((end - start) / stepMs)));
  const sorted = seconds.map((s) => s.db).sort((a, b) => a - b);
  const floor = sorted[Math.floor(sorted.length * 0.05)] ?? 0;
  const groups: number[][] = Array.from({ length: n }, () => []);
  for (const s of seconds) groups[Math.floor((s.ts - start) / stepMs)]?.push(Math.max(0, s.db - floor));
  const round = (v: number) => Math.round(v * 10) / 10;
  return {
    start,
    stepMs,
    typical: groups.map((g) => (g.length ? round(g.sort((a, b) => a - b)[g.length >> 1]) : null)),
    peak: groups.map((g) => (g.length ? round(g[g.length - 1]) : null)),
  };
}

/** The few numbers shown in the list of nights. */
export type NightSummary = Pick<Night, 'id' | 'room' | 'start' | 'end' | 'finished' | 'recordedMs' | 'totals'>;
export function nightSummary({ id, room, start, end, finished, recordedMs, totals }: Night): NightSummary {
  return { id, room, start, end, finished, recordedMs, totals };
}

/** Which audio file to play for a moment, and how far into it, starting a couple of seconds early. */
export function clipFor(audio: AudioSegment[], from: number, to: number): { n: number; from: number; to: number } | null {
  const seg = audio.find((s) => from >= s.start && from < s.end) ?? audio.find((s) => s.start < to && s.end > from);
  if (!seg) return null;
  const length = (seg.end - seg.start) / 1000;
  const begin = Math.max(0, (from - seg.start) / 1000 - 2);
  // Long stretches of snoring: half a minute is plenty to judge by.
  const stop = Math.min(length, begin + 30, (to - seg.start) / 1000 + 2);
  return { n: seg.n, from: begin, to: stop };
}

/** "other" sounds by their label, e.g. "door_slam" → "Door slam". */
export function eventName(e: SleepEvent): string {
  if (e.kind !== 'other' || !e.label) return e.kind === 'cough' ? 'Cough or sneeze' : e.kind === 'gasp' ? 'Gasp' : e.kind === 'quiet' ? 'Quiet gap' : SOUND_LABEL[e.kind];
  const s = e.label.replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}
