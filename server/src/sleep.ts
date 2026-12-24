import type { DatabaseSync } from 'node:sqlite';
import type { Express, NextFunction, Request, Response } from 'express';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { isNightId, nightSummary, readNight, segmentFile, type AudioSegment, type Night } from '../../shared/sleep.ts';

/**
 * Sleep recordings: each night's log (in the database, so backups include the results) and its audio (plain
 * files in `dir`, so backups don't include it). Everything recorded is kept; see "To revisit" in ROADMAP.md.
 *
 * Folders and files are named for people, in this computer's local time:
 *   2026-01-05 22.30 0a1b2c3d\000 2026-01-05 22.30.00.m4a
 * They're found again by the parts that never change (the end of the night's id, and the file's number), not by the
 * date, so a different time zone or clock change can't lose a recording. Names from before this
 * (<night id>\000.m4a) still work, and are renamed when the server starts.
 */
export function openSleep(db: DatabaseSync, dir: string) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sleep_nights (
      id        TEXT PRIMARY KEY,
      device    TEXT    NOT NULL DEFAULT 'default',
      start_ts  INTEGER NOT NULL,
      log       BLOB    NOT NULL, -- the phone's log, gzipped; see shared/sleep.ts
      received  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sleep_nights_start ON sleep_nights (start_ts);
  `);
  const root = resolve(dir);
  const put = db.prepare(`
    INSERT INTO sleep_nights (id, device, start_ts, log, received) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET log = excluded.log, received = excluded.received
  `);
  const one = db.prepare('SELECT log, received FROM sleep_nights WHERE id = ?');
  const newest = db.prepare('SELECT id FROM sleep_nights ORDER BY start_ts DESC LIMIT ?');

  // Reading a night takes a few milliseconds, which adds up in the list of nights, so keep the results. They're
  // never stored: a restart with new rules reads every night afresh.
  const cache = new Map<string, { received: number; night: Night }>();

  function get(id: string): Night | null {
    const row = one.get(id) as { log: Uint8Array; received: number } | undefined;
    if (!row) return null;
    const hit = cache.get(id);
    if (hit?.received === row.received) return hit.night;
    const night = readNight(gunzipSync(row.log).toString('utf8'));
    if (night) cache.set(id, { received: row.received, night });
    if (cache.size > 400) cache.delete(cache.keys().next().value!);
    return night;
  }

  const pad = (n: number) => String(n).padStart(2, '0');
  /** "2026-01-05 22.30" in local time (Windows doesn't allow colons in names). */
  function stamp(ts: number, seconds = false) {
    const d = new Date(ts);
    const time = [d.getHours(), d.getMinutes(), ...(seconds ? [d.getSeconds()] : [])].map(pad).join('.');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
  }
  const newFolder = (night: Night) => `${stamp(night.start)} ${night.id.slice(-8)}`;
  const newFile = (seg: AudioSegment) => `${segmentFile(seg.n).replace('.m4a', '')} ${stamp(seg.start, true)}.m4a`;

  const list = (path: string) => {
    try {
      return readdirSync(path);
    } catch {
      return []; // not there (yet), or its drive isn't connected
    }
  };

  /** The night's folder, whatever its date says, or null if it has none yet. */
  const folders = new Map<string, string>();
  function folderOf(id: string): string | null {
    const known = folders.get(id);
    if (known && existsSync(known)) return known;
    const name = list(root).find((f) => f === id || f.endsWith(` ${id.slice(-8)}`));
    if (!name) return null;
    folders.set(id, join(root, name));
    return join(root, name);
  }

  /** The night's audio files here, by number. */
  function filesOf(id: string): Map<number, string> {
    const folder = folderOf(id);
    const out = new Map<number, string>();
    for (const f of folder ? list(folder) : []) {
      const m = /^(\d{3})( .*)?\.m4a$/.exec(f);
      if (m) out.set(Number(m[1]), join(folder!, f));
    }
    return out;
  }

  /** Shows the recording's time as the file's date, too. Only for looks, so a failure doesn't matter. */
  function setDate(path: string, ts: number) {
    try {
      utimesSync(path, new Date(ts), new Date(ts));
    } catch {}
  }

  /** Gives recordings stored under the old names the new ones. A file that's open elsewhere keeps its name until next time. */
  function renameOld() {
    for (const id of list(root).filter(isNightId)) {
      const night = get(id);
      if (!night) continue;
      for (const [n, path] of filesOf(id)) {
        const seg = night.audio.find((s) => s.n === n);
        if (!seg) continue;
        try {
          const target = join(root, id, newFile(seg));
          if (path !== target) renameSync(path, target);
          setDate(target, seg.start);
        } catch {}
      }
      try {
        renameSync(join(root, id), join(root, newFolder(night)));
      } catch {}
      folders.delete(id);
    }
  }
  renameOld();

  return {
    get,
    save(log: string, night: Night, device: string) {
      put.run(night.id, device, Math.round(night.start), gzipSync(log), Date.now());
      cache.delete(night.id);
    },
    list(limit: number) {
      return (newest.all(limit) as { id: string }[]).map((r) => get(r.id)).filter((n): n is Night => n !== null);
    },
    /** Where a recording is, or null if it isn't here. */
    audioPath: (id: string, n: number) => filesOf(id).get(n) ?? null,
    /** The segments whose audio is here, complete. (Each file is checked against the log's hash when it arrives.) */
    audioHere(night: Night): number[] {
      const files = filesOf(night.id);
      const size = (n: number) => (files.has(n) ? statSync(files.get(n)!, { throwIfNoEntry: false })?.size : undefined);
      return night.audio.filter((s) => size(s.n) === s.bytes).map((s) => s.n);
    },
    saveAudio(night: Night, seg: AudioSegment, data: Buffer) {
      const folder = folderOf(night.id) ?? join(root, newFolder(night));
      mkdirSync(folder, { recursive: true });
      const path = filesOf(night.id).get(seg.n) ?? join(folder, newFile(seg));
      // Written under another name first, so a power cut can't leave half a file that looks finished.
      writeFileSync(`${path}.part`, data);
      renameSync(`${path}.part`, path);
      setDate(path, seg.start);
    },
  };
}

export type SleepStore = ReturnType<typeof openSleep>;

/** The /api/sleep routes. `isLocal` says whether a request came through this machine (Tailscale Serve, or a browser here). */
export function sleepRoutes(app: Express, store: SleepStore, isLocal: (req: Request) => boolean) {
  // The home-network address is signed but not encrypted, so bedroom audio must never use it, even by mistake.
  app.use('/api/sleep', (req: Request, res: Response, next: NextFunction) => {
    if (isLocal(req)) return next();
    res.status(403).json({ error: 'sleep recordings are only available over Tailscale (https)' });
  });

  /** The night in the URL, or an error reply and null. */
  function nightFor(req: Request, res: Response): Night | null {
    const id = req.params.id;
    const night = isNightId(id) ? store.get(id) : null;
    if (!night) res.status(404).json({ error: 'no such night' });
    return night;
  }

  /** The audio segment in the URL, as described by the night's log. */
  function segmentFor(req: Request, res: Response, night: Night) {
    const seg = /^\d{1,3}$/.test(String(req.params.n)) ? night.audio.find((s) => s.n === Number(req.params.n)) : undefined;
    if (!seg) res.status(404).json({ error: 'no such recording in this night' });
    return seg;
  }

  /** GET /api/sleep?limit=60 — the newest nights, without their details. */
  app.get('/api/sleep', (req, res) => {
    const limit = Math.min(400, Math.max(1, Math.trunc(Number(req.query.limit)) || 60));
    res.json(store.list(limit).map((n) => ({ ...nightSummary(n), audioTotal: n.audio.length, audioHere: store.audioHere(n).length })));
  });

  /** GET /api/sleep/:id — one night, and which of its recordings are here. */
  app.get('/api/sleep/:id', (req, res) => {
    const night = nightFor(req, res);
    if (night) res.json({ night, audioHere: store.audioHere(night) });
  });

  /** PUT /api/sleep/:id/log?device= — the phone's log for a night (sent before its audio). */
  app.put('/api/sleep/:id/log', (req, res) => {
    const log = Buffer.isBuffer(res.locals.raw) ? res.locals.raw.toString('utf8') : '';
    const night = readNight(log);
    if (!night || night.id !== req.params.id) return void res.status(400).json({ error: "that isn't this night's log" });
    const device = typeof req.query.device === 'string' ? req.query.device.slice(0, 64) : 'default';
    store.save(log, night, device);
    res.json({ ok: true, audioHere: store.audioHere(night) });
  });

  /** PUT /api/sleep/:id/audio/:n — one audio file. Kept only if it's exactly the file the log describes. */
  app.put('/api/sleep/:id/audio/:n', (req, res) => {
    const night = nightFor(req, res);
    const seg = night && segmentFor(req, res, night);
    if (!night || !seg) return;
    const data = Buffer.isBuffer(res.locals.raw) ? res.locals.raw : Buffer.alloc(0);
    if (data.length !== seg.bytes || createHash('sha256').update(data).digest('hex') !== seg.sha256) {
      return void res.status(400).json({ error: "the recording doesn't match the log" });
    }
    store.saveAudio(night, seg, data);
    res.json({ ok: true });
  });

  /** GET /api/sleep/:id/audio/:n — one audio file, to play. */
  app.get('/api/sleep/:id/audio/:n', (req, res, next) => {
    const night = nightFor(req, res);
    const seg = night && segmentFor(req, res, night);
    if (!night || !seg) return;
    const path = store.audioPath(night.id, seg.n);
    if (!path) return void res.status(404).json({ error: "that recording isn't on the server" });
    res.set('Cache-Control', 'private, no-store');
    // The folder is wherever the owner put it, perhaps under one starting with a dot.
    res.type('audio/mp4').sendFile(path, { dotfiles: 'allow', cacheControl: false }, (err) => err && !res.headersSent && next(err));
  });
}
