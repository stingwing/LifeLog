import { dirname, join } from 'node:path';
import { transitLoader, type AnalyseDeps } from './analysis.ts';
import { createApp, tokenProblem } from './app.ts';
import { openDb } from './db.ts';
import { nominatim } from './geocode.ts';

const PORT = Number(process.env.PORT ?? 8787);
const TOKEN = process.env.API_TOKEN ?? '';
const DB_PATH = process.env.DB_PATH ?? './data/locations.db';
const TRANSIT_PATH = process.env.TRANSIT_PATH ?? join(dirname(DB_PATH), 'transit.json');
const BACKUP_DIRS = [process.env.BACKUP_DIR ?? './backups', process.env.BACKUP_COPY_DIR].filter(Boolean) as string[];

// Sleep recordings are about 230 MB a night, so this can be on another drive.
const SLEEP_DIR = process.env.SLEEP_DIR || join(dirname(DB_PATH), 'sleep');

const problem = tokenProblem(TOKEN);
if (problem) {
  console.error(`${problem} Set API_TOKEN in server/.env to a long random secret, made with:`);
  console.error(`  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`);
  console.error('Then run npm run phone-setup again and paste the new setup into the app.');
  process.exit(1);
}

const store = openDb(DB_PATH);
const deps: AnalyseDeps = {
  store,
  transit: transitLoader(TRANSIT_PATH),
  geocoder: process.env.GEOCODE === 'nominatim' ? nominatim(store, 'LifeLog self-hosted location diary') : null,
};
const app = createApp({ token: TOKEN, deps, backupDirs: BACKUP_DIRS, sleepDir: SLEEP_DIR });

// Default: only this machine can connect; Tailscale Serve provides HTTPS access for your devices.
const HOST = process.env.HOST ?? '127.0.0.1';
app.listen(PORT, HOST, () => {
  console.log(`Location server listening on http://${HOST}:${PORT}  (db: ${DB_PATH})`);
});
