// Usage: npm run backup
// Writes a consistent, compacted copy of the database to BACKUP_DIR (safe while the server runs)
// and keeps the newest BACKUP_KEEP copies (default 30). If BACKUP_COPY_DIR is set (e.g. a OneDrive folder,
// a NAS share or a USB drive), the new backup is also copied there, with the same clean-up.
// Schedule it daily (see the README); the app and website warn when the newest backup is over 3 days old.
import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

const dbPath = process.env.DB_PATH ?? './data/locations.db';
const dir = resolve(process.env.BACKUP_DIR ?? './backups');
const copyDir = process.env.BACKUP_COPY_DIR ? resolve(process.env.BACKUP_COPY_DIR) : null;
const keep = Number(process.env.BACKUP_KEEP ?? 30);
mkdirSync(dir, { recursive: true });

const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
const target = join(dir, `locations-${stamp}.db`);
const db = new DatabaseSync(dbPath, { readOnly: true });
db.prepare('VACUUM INTO ?').run(target);
db.close();
console.log(`Backed up to ${target}`);

prune(dir);

if (copyDir) {
  try {
    mkdirSync(copyDir, { recursive: true });
    copyFileSync(target, join(copyDir, basename(target)));
    console.log(`Copied to ${copyDir}`);
    prune(copyDir);
  } catch (e) {
    // The local backup is still there; make the scheduled task show as failed so it gets noticed.
    console.error(`Could not copy to ${copyDir}: ${(e as Error).message}`);
    process.exitCode = 1;
  }
}

function prune(folder: string) {
  const old = readdirSync(folder).filter((f) => /^locations-.*\.db$/.test(f)).sort().slice(0, -keep);
  for (const f of old) rmSync(join(folder, f));
  if (old.length) console.log(`Removed ${old.length} old backup(s) from ${folder}.`);
}
