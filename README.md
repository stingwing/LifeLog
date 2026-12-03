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

---

## 1. Server on the Dell

Needs **Node.js 24+** (`node -v`).

```powershell
cd server
npm install
copy .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Put that random string into `.env` as `API_TOKEN=...`, then start it:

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

On the home network the token travels unencrypted over your Wi-Fi, so only do this on a network you trust.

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

This writes a safe copy to `server/backups/` and keeps the newest 30. Schedule it daily, and
copy that folder somewhere other than the Dell (OneDrive, a USB drive, a NAS).
**One copy is not a backup.**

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

---

## 2. The app (mobile/)

This is an Expo (React Native) app, so it's one codebase for iPhone and Android, and you can build the iPhone
version from Windows using Expo's cloud build service (EAS). Location is a self-contained feature under
`src/features/location/`; add new features as their own folders and new tabs in `src/app/`.

### Free option: SideStore (no Apple Developer account)

`.github/workflows/ios-ipa.yml` builds an unsigned `LifeLog.ipa` on a GitHub macOS runner and attaches it
to a GitHub Release. Run it from the repo's Actions tab, or:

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

### How background tracking works (and its limits)

* Uses Balanced accuracy (~100 m, Wi-Fi/cell assisted) with a 25 m distance filter, and lets iOS batch
  updates while in the background. Raise `accuracy` in `src/features/location/tracking.ts` if routes look rough;
  it uses more battery.
* **If you swipe the app away, iOS stops location updates.** To recover from that, the app keeps a 200 m
  geofence around your last position: iOS relaunches the app when you leave it, and the app restarts
  tracking. This is the part most worth checking on a real phone (kill the app, go for a drive, check the
  timeline). The *Background note* row on the Location tab shows any background errors.
* Android: there's a persistent "Recording your location history" notification; Android requires it.

---

## Project layout

```
server/
  src/index.ts          API + static site
  src/db.ts             SQLite schema and queries
  src/google.ts         parses all Google export formats
  scripts/              import-google, backup, phone-setup
  public/index.html     timeline website (Leaflet + OpenStreetMap)
mobile/
  src/app/              screens (Expo Router tabs)
  src/features/location tracking, background tasks, offline queue, upload
  src/lib/              settings (Keychain), shared UI
```
