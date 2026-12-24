# LifeLog: your own location history

```
 iPhone / Android app (mobile/)          The Dell (server/)
 ┌──────────────────────────┐   HTTPS   ┌─────────────────────────────┐
 │ background location task │──────────▶│ POST /api/points            │
 │ → local SQLite queue     │ Tailscale │ → SQLite  data/locations.db │
 │ → uploads in batches     │           │ timeline website  /         │
 └──────────────────────────┘           │ GPX export, Google importer │
                                        └─────────────────────────────┘
```

* The phone keeps every point it records (about 20 MB a year) and also uploads it; the server confirms each batch.
  Being offline, out of range or having the Dell switched off loses nothing.
* The server is Node 24 + SQLite (built in) + Express. Your data is one file you can copy.
* Duplicate points are ignored, so re-uploading or re-importing is always safe.

### What it shows you

* **Stays and trips.** Each day is split into places you stayed ("Home, 6:02 pm to 8:15 am") and trips between them.
* **How you travelled.** Each trip is split into legs (walk → train → walk) with a mode: walking, running,
  cycling, driving, bus, train, ferry or flight. In order of trust, the mode comes from your own correction,
  Google's label (imported history), railway/airport maps, the iPhone's motion sensors, or speed. Tap a leg
  to correct it.
* **Named places.** Name a stay (Home, Work…) and every visit there gets the name. Places you keep going
  back to are suggested for naming.
* **Summaries, search and heatmap** (website): distance and time by mode for each day, "when was I last here?",
  "all bike rides in March", and a map of everywhere you've been.
* **Private zones** (app): areas where points are blurred or not recorded at all, applied on the phone.
* **Sleep recording** (iPhone, optional): press Start at night and Stop in the morning to see snoring, coughing,
  talking and long quiet gaps, and listen to them.
* **Export and backup:** GPX/KML from the app and website, a one-tap copy of the phone's data, and server
  backups with a warning when the newest one is old.

The stay/trip/mode logic is in `shared/`, plain TypeScript that both the server and the app use, so they always
agree. The phone works it out from its own data when offline; when the server is reachable (and every point of
the day is uploaded) it shows the server's version, which also knows railways, airports and addresses.

---

## 1. Server on the Dell

Needs **Node.js 24+** (`node -v`).

```powershell
cd server
npm install
copy .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Put that random string into `.env` as `API_TOKEN=...`, then start it. The server won't start with a token
shorter than 32 characters or one that doesn't look random: anyone who can reach the server can test guesses
at it offline, so it has to be unguessable.

```powershell
npm start
```

Open http://localhost:8787 on the Dell and paste the token when asked.

### Reach it from your phone: Tailscale

1. Install Tailscale on the Dell and the iPhone and sign both into the same account.
2. On the Dell, run:

   ```powershell
   tailscale serve --bg 8787
   ```

   This gives you an address like `https://dell.your-tailnet.ts.net` with a real HTTPS certificate.
   Only your own Tailscale devices can reach it; nothing is exposed to the internet.
3. Use that address as the **Server address** in the app.

(The iPhone needs HTTPS: iOS blocks plain `http://` to anything except local addresses.)

### Also reach it on your home network (optional)

The app can also upload straight over your home Wi-Fi, without Tailscale. Put both addresses in the app
and it uses whichever one answers.

1. In `server/.env` set `HOST=0.0.0.0` and restart the server. (Tailscale Serve keeps working.)
2. Allow the port through Windows Firewall, for home ("Private") networks only. In an admin PowerShell:

   ```powershell
   New-NetFirewallRule -DisplayName "LifeLog 8787" -Direction Inbound -Protocol TCP -LocalPort 8787 -Profile Private -Action Allow
   ```

3. Reserve the Dell's IP address in your router so it doesn't change, then use
   `http://<that-ip>:8787` as the **Home network address** in the app.

The home address is plain HTTP, so the token never travels over it. Before sending anything there, the app
asks the server to prove it knows the token (on another Wi-Fi network the same address could be someone else's
device), and then signs each request with the token instead of sending it. The server refuses the plain token
from any other device, so only signed requests work at the home address. Your location data itself is still
unencrypted on the home Wi-Fi, so only do this on a network you trust.

The timeline website doesn't work at the home address: open it at the Tailscale address (or
http://localhost:8787 on the Dell). Over plain HTTP, someone on the Wi-Fi could swap the page's code and read the
token as you type it, so the page won't ask for it there.

After 30 wrong tokens from one address in 10 minutes, the server refuses that address for
the rest of the 10 minutes.

### Keep it running

* **Windows Dell:** create a Task Scheduler task that runs at startup ("Run whether user is logged on or not")
  or at log on: program `node`, arguments `--env-file-if-exists=.env src/index.ts`, start in `…\LifeLog\server`.
  Set it to restart on failure and not to stop after 3 days.
* **Linux Dell:** use a systemd service with `WorkingDirectory=/path/to/server` and
  `ExecStart=/usr/bin/node --env-file=.env src/index.ts`, `Restart=always`.

### Backups

```powershell
npm run backup
```

This writes a safe copy to `server/backups/` and keeps the newest 30. **One copy is not a backup**: set
`BACKUP_COPY_DIR` in `.env` to a folder that isn't only on the Dell (a OneDrive folder, a NAS share, a USB
drive) and each backup is copied there too.

Schedule it daily. On Windows, in PowerShell (change the folder to where `server` is):

```powershell
schtasks /Create /TN "LifeLog backup" /SC DAILY /ST 03:00 /TR "cmd /c cd /d C:\Projects\LocationTracking\server && npm run backup >> backups\backup.log 2>&1"
```

On Linux, a cron line such as `0 3 * * * cd /path/to/server && npm run backup`.

The website and the app's Settings tab show when the newest backup was made and warn when it's more than
3 days old (or there are none).

### Trains and flights: railway and airport map (optional)

Speed alone can't tell a train from a car. Download the railway lines and airports for your area from
OpenStreetMap once:

```powershell
npm run fetch-transit
```

With no area given it uses the area covered by your last 90 days of points. For a different area, give
south,west,north,east in degrees, e.g. `npm run fetch-transit -- -27.8,152.7,-27.2,153.4`. This sends only the
area's corners to overpass-api.de. It saves `data/transit.json`, which the server picks up automatically. Run it
again for a new area (each run replaces the file).

### Street addresses for unnamed places (optional, off by default)

Set `GEOCODE=nominatim` in `.env` to show street addresses for stays you haven't named. This sends each unnamed
stay's position, rounded to about 100 m, to OpenStreetMap's nominatim.openstreetmap.org (at most one request a
second). Addresses are cached in the database, so each spot is only looked up once.

### Sleep recordings: where they're kept

Recordings uploaded from the app's Sleep tab take about 230 MB a night and are kept until you delete them. They go in
`server/data/sleep` unless you set another folder in `.env`, for example on a bigger drive:

```
SLEEP_DIR=F:\LifeLog sleep
```

These are recordings of your bedroom, so use a folder that isn't shared and that only your own account can open. To
do that for a new folder, in PowerShell:

```powershell
icacls "F:\LifeLog sleep" /inheritance:r /grant:r "${env:USERNAME}:(OI)(CI)F"
```

(If the server runs as a different account, grant that account instead.) `npm run backup` includes the results but
**not the audio**, so the server has the only copy. Folders and files are named by date and time, such as
`2026-01-05 22.30 0a1b2c3d\000 2026-01-05 22.30.00.m4a`; the server finds them by the code at the end of the folder's name
and the number at the start of the file's, so keep those if you rename any. To delete a night's audio, delete its folder.

### Import your old Google history

Get whichever export you can, then pass the files or folder to the importer:

| Where | What you get |
|---|---|
| takeout.google.com → Location History (Timeline) | `Records.json` and/or `Semantic Location History/…` |
| Android: Settings → Location → Location services → Timeline → Export | `Timeline.json` |
| iPhone: Google Maps → profile → Your Timeline → settings → Export Timeline data (menu names vary by version) | `location-history.json` |

```powershell
npm run import-google -- "C:\path\to\Takeout\Location History"
```

Besides the points, the importer keeps the trips Google labelled with how you were moving (walking, driving,
train, flight…) in an `activities` table, readable at `GET /api/activities?from=&to=`. `Records.json` has no
trips, so it only gives points. Re-import exports you've already imported to pick up their labels; points
already in the database are skipped.

---

## 2. The app (mobile/)

This is an Expo (React Native) app, so it's one codebase for iPhone and Android, and you can build the iPhone
version from Windows using Expo's cloud build service (EAS). Location is a self-contained feature under
`src/features/location/`; add new features as their own folders and new tabs in `src/app/`.

### Free option: SideStore (no Apple Developer account)

`.github/workflows/ios-ipa.yml` builds an unsigned `LifeLog.ipa` on a GitHub macOS runner and attaches it
to a GitHub Release. It runs by itself when you push a version tag, and the release is named after the tag:

```powershell
git tag v1.1
```

```powershell
git push origin v1.1
```

Or run it by hand from the repo's Actions tab, or:

```powershell
gh workflow run ios-ipa.yml
```

On the iPhone, download `LifeLog.ipa` from the release (signed in to GitHub in Safari) and save it to
Files. With LocalDevVPN connected, open SideStore → My Apps → **+** and pick the file. Install it as its own
app, not inside LiveContainer, so iOS gives it background location. A free Apple ID signs apps for 7 days,
so refresh in SideStore every few days. Refreshing keeps the app's data.

### What you need for the iPhone (paid route)

* An **Apple Developer Program** membership (AU$149/year). It's needed to install your own app on an iPhone
  without a Mac. (The free alternative requires a Mac with Xcode, and the app expires every 7 days.)
* A free **Expo account** (expo.dev).

### Build and install

```powershell
cd mobile
npm install
```

Edit `app.json` and replace `com.yourname.lifelog` (iOS `bundleIdentifier`, Android `package`) with something
unique to you, e.g. `com.<your-name>.lifelog`.

```powershell
npx eas-cli@latest login
```

```powershell
npx eas-cli@latest device:create
```

Open the link it gives you on your iPhone to register the phone. Then:

```powershell
npx eas-cli@latest build --platform ios --profile preview
```

EAS asks to sign in to your Apple account and creates the certificates for you. When the build finishes,
open the install link on the iPhone. (iOS may ask you to turn on Developer Mode: Settings → Privacy &
Security → Developer Mode.)

Alternative: `build --profile production` then `npx eas-cli@latest submit -p ios` to install via TestFlight.

For Android: `npx eas-cli@latest build --platform android --profile preview` gives you an APK to install directly.
The Timeline map on Android is Google Maps, which needs an API key (Maps SDK for Android, from Google Cloud):
put it in `mobile/app.json` under `"android": { "config": { "googleMaps": { "apiKey": "…" } } }` before building.
Without one the Timeline tab shows a note instead of the map.

### First run

1. On the Dell, in `server`, run `npm run phone-setup`. It prints a setup block (server address, home
   network address, token) and saves it as `phone-setup.txt`. Copy the block to the phone (e.g. email it to
   yourself), then in the app: **Settings → Paste setup**, or **Import setup file** for the .txt. It fills in,
   saves and tests everything. Delete `phone-setup.txt` afterwards: it contains the token.
   (Or type the addresses and token in by hand → *Test connection* → *Save*.)
   If iOS asks to find devices on your local network, allow it.
2. **Location** tab: *Start recording*, then allow **"Always"** when iOS asks (or in Settings → LifeLog → Location).
3. Leave **Background App Refresh** on for LifeLog.
4. Optional: **Settings → Copy full history to this phone** to also keep older history (or Google imports)
   from the server on the phone. The **Timeline** tab shows any day on a map, even offline.
5. Optional (iPhone): **Settings → Turn on motion detection**, and allow Motion & Fitness when iOS asks. This
   makes walking/cycling/driving much more reliable than guessing from speed.

### Using the Timeline

* Routes are coloured by how you travelled; the list under the map shows each stay and trip.
* Tap a trip's leg → **Change** to correct the mode (e.g. it was a bus, not a car). Corrections go to the server
  and win over everything else, on the phone and the website.
* Tap a stay to **name the place**, or to make it a **private zone**. Private zones are also in Settings, where
  you can add one where you are now, switch it between *blur* and *don't record*, or remove it.
* **Share GPX / KML** exports the day. **Settings → Export and backup** exports the last 7 or 30 days or
  everything, and **Back up this phone's data** makes a complete copy to save in Files or iCloud Drive.

### Sleep recording

iPhone only (Android doesn't show the tab), and only when you start it.

1. **Sleep** tab: pick the room, press **Start recording**, and allow the microphone the first time.
2. Leave the phone on charge beside the bed. You can lock it. **Don't swipe LifeLog away:** that ends the recording.
3. Press **Stop recording** in the morning. On Wi-Fi, with Tailscale connected, it uploads straight away; keep the
   app open until it finishes. Otherwise it uploads the next time you open the app on Wi-Fi.

Open a night, in the app or on the website's **Sleep** tab, to see loudness and each kind of sound through the night.
Play any sound in the list, or tap the loudness chart to hear 30 seconds from there, which is how to check for
snoring it missed.

* The sounds are recognised on the phone by iOS itself. The recordings only ever go to your own server, and only
  over https (Tailscale), never the plain home-network address.
* Other apps' sound and your alarm still work while it records. A phone call pauses it; that time shows as "not recorded".
* The phone deletes its audio once the server confirms it has all of it. The night's results stay on the phone.
  They aren't included in *Back up this phone's data* or in iCloud backups.
* **Quiet gaps** are steady breathing or snoring that stops for 10 to 90 seconds and starts again. Turning over looks
  the same, so they're only something to listen to, not evidence of sleep apnoea.

### How background tracking works (and its limits)

* Uses Balanced accuracy (~100 m, Wi-Fi/cell assisted) with a 25 m distance filter, and lets iOS batch
  updates while in the background. Raise `accuracy` in `src/features/location/tracking.ts` if routes look rough;
  it uses more battery.
* **If you swipe the app away, iOS stops location updates.** To recover from that, the app keeps a 200 m
  geofence around your last position: iOS relaunches the app when you leave it, and the app restarts
  tracking. This is the part most worth checking on a real phone (kill the app, go for a drive, check the
  timeline). The *Background note* row on the Location tab shows any background errors.
* **Battery-aware:** after 10 minutes in one spot, tracking drops to coarse, infrequent updates; leaving the
  200 m geofence or a clear move switches it straight back. Below 20% battery (and not charging) it stays
  coarse even while moving, so routes are rougher until you charge. The *Tracking* row on the Location tab
  shows which mode it's in.
* **High accuracy (optional, Settings → Recording accuracy):** *High accuracy on foot and by bike* switches to
  GPS while the iPhone's motion sensors say you're walking, running or cycling (needs motion detection; it
  takes a minute or two to switch, so the start of each walk is still coarse). *Always use high accuracy*
  uses GPS whenever you're moving. Both use noticeably more battery while GPS is on; staying put and low
  battery still drop to coarse updates.
* Android: there's a persistent "Recording your location history" notification; Android requires it.

---

## Project layout

```
shared/                 plain TypeScript used by both server and app (no dependencies)
  segments.ts           a day's points → stays and trips
  transport.ts          splitting trips into legs, working out the mode, Google's labels
  route.ts              removing bad points, smoothing lines for drawing
  places.ts, privacy.ts named places, visits, private zones
  summary.ts, export.ts day summaries, GPX/KML
  transit.ts            railway/airport matching
  sleep.ts              a night's recording log → sounds, quiet gaps, loudness
  *.test.ts             tests (run with npm test in server/)
server/
  src/index.ts          API + static site
  src/db.ts             SQLite schema and queries
  src/analysis.ts       a day's stays/trips/summary, place suggestions
  src/google.ts         parses all Google export formats
  src/geocode.ts        optional street addresses (Nominatim)
  src/sleep.ts          sleep recordings: storage and API
  scripts/              import-google, backup, phone-setup, fetch-transit
  public/index.html     timeline website (Leaflet + OpenStreetMap)
mobile/
  src/app/              screens (Expo Router tabs)
  src/features/location tracking, background tasks, offline queue, upload
  src/features/history  stays/trips on the phone, places, corrections, zones, export
  src/features/motion   the iPhone's motion-sensor history (native code in modules/motion-activity)
  src/features/sleep    sleep recording, upload and playback (native code in modules/sleep-recorder)
  src/lib/              settings (Keychain), shared UI
```

Checks: `npm test` and `npm run typecheck` in `server/` (shared logic, plus the whole API over HTTP with a throwaway
database); `npm test` and `npm run typecheck` in `mobile/` (Jest: server calls, uploads, sleep uploads, setup block).

### API

All under `/api`, with `Authorization: Bearer <API_TOKEN>` (accepted only from the server's own machine, which
includes Tailscale Serve), or signed with the token from anywhere else (`X-LifeLog-Time`, `X-LifeLog-Nonce`, `X-LifeLog-Signature`; see
`shared/sign.js`). `GET /health?nonce=<32 hex digits>` answers with proof the server knows the token. Times are
epoch milliseconds; a day is its local midnight to the next.

| | |
|---|---|
| `POST /points`, `GET /points?from&to` | upload / read points |
| `GET /day?from&to` | stays, trips with legs and modes, summary |
| `GET /summary?from&to`, `GET /trips?from&to&mode` | per-day summaries; trips (optionally one mode), up to ~13 months |
| `GET /visits?lat&lon&radius` | visits near a spot, newest first |
| `GET /heatmap?from&to&cell` | point counts on a grid |
| `GET /places`, `POST /places`, `GET /places/suggestions?tz` | named places (newest change wins); spots worth naming |
| `GET /activities?from&to`, `POST /activities`, `PUT /activities/user` | mode labels; motion readings; your corrections |
| `GET /export.gpx`, `GET /export.kml` | exports |
| `GET /sleep?limit`, `GET /sleep/:id` | nights, newest first; one night in full. Sleep routes are refused at the home-network address |
| `PUT /sleep/:id/log`, `PUT /sleep/:id/audio/:n`, `GET /sleep/:id/audio/:n` | a night's log; its 5-minute audio files, checked against the log's hashes |
| `GET /stats`, `GET /days?tz` | totals and last backup; days with data |
