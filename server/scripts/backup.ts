// Usage: npm run backup
// Writes a consistent, compacted copy of the database to BACKUP_DIR (safe while the server runs)
// and keeps the newest 30 copies. Schedule it daily; copy BACKUP_DIR somewhere off the Dell too.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const dbPath = process.env.DB_PATH ?? './data/locations.db';
const dir = resolve(process.env.BACKUP_DIR ?? './backups');
const keep = Number(process.env.BACKUP_KEEP ?? 30);
mkdirSync(dir, { recursive: true });

const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
const target = join(dir, `locations-${stamp}.db`);
const db = new DatabaseSync(dbPath, { readOnly: true });
db.prepare('VACUUM INTO ?').run(target);
db.close();
console.log(`Backed up to ${target}`);

const old = readdirSync(dir).filter((f) => /^locations-.*\.db$/.test(f)).sort().slice(0, -keep);
for (const f of old) rmSync(join(dir, f));
if (old.length) console.log(`Removed ${old.length} old backup(s).`);
