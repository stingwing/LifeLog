# LifeLog roadmap

Everything from the original roadmap is built. This page records what each item became, where it lives,
and what's still open. How to use the features is in the [README](README.md).

The stay/trip/mode logic lives in `shared/` and is used by both the server and the app, so the website and
phone always agree. Tests: `npm test` in `server/`.

---

## Done

### Phase 1: Places and visits
- **Stays and trips:** `shared/segments.ts`. A stay is 5+ minutes within ~100 m; a quiet phone (no points
  for 10+ minutes) counts as still being there. Short GPS wobbles between stays are merged away. The last place
  of the data counts as a stay until "now", since the phone records nothing while you're still.
- **Computed on request, not stored:** a day takes milliseconds to work out, so the server analyses it when
  asked (`GET /api/day`) and the phone does the same offline. Nothing goes stale when new points or labels arrive.
- **Named places:** a `places` table on the server and the phone, kept in step with "newest change wins".
  Name/rename from a stay (app and website), rename/delete on the website's Places tab.
- **Suggestions:** spots where you *stayed* on 3+ days in the last 60 days with no name yet (built from stays,
  so roads you drive along daily don't count). Unnamed stays also show "you've been here N times".
- **Street addresses:** optional (`GEOCODE=nominatim`), cached, one request a second, off by default.

### Phase 2: Transport mode
- **Legs:** trips are split where the speed pattern changes for 2+ minutes (walk → train → walk).
- **Mode, best source first:** your correction → Google's label → railway/airport map → iPhone motion
  sensors → speed. Motion sensors saying "vehicle" never overrule a train or flight found on the map.
- **Google labels** are kept by the importer (`activities` table).
- **Speed rules** in `shared/transport.ts`: walking < 8 km/h, running/cycling by typical and top speed,
  driving above ~30 km/h, train for sustained speeds over ~135 km/h, flight above ~200 km/h.
- **Railways and airports:** `npm run fetch-transit` downloads them from OpenStreetMap once; a leg mostly on
  rail lines is a train, airport to airport over 50 km is a flight. Server only (the phone shows the server's
  answer when it can reach it).
- **Motion sensors:** native iOS module `mobile/modules/motion-activity` reads Core Motion's 7-day history at
  each upload; readings are stored on the phone and sent to the server.
- **Corrections:** one tap on a leg (app) or a dropdown (website); stored as `user` labels and synced both ways.

### Phase 3: Making sense of the history
- **Daily summaries:** distance and time by mode, time at each place. On the timeline (app and website) and
  `GET /api/summary` for a range.
- **Search** (website): visits to a named place or any spot you click on the map; trips by mode and month.
  The app shows the visit count for a stay.
- **Heatmap** (website): last month, last year or all time, on a grid that gets finer as you zoom in.

### Phase 4: Recording quality
- **Battery-aware tracking:** "still" mode after 10 minutes in one spot (coarse, infrequent updates; the 200 m
  geofence or a clear move switches back), "saver" mode below 20% battery when not charging.
- **Route clean-up:** vague fixes (> 250 m), repeated times, out-and-back spikes and faster-than-a-plane jumps
  are left out of routes; lines are smoothed for drawing only. Stored points are never changed.

### Phase 5: Your data, safely
- **Export:** GPX and KML of a day (app and website), GPX of the last 7/30 days or everything (app).
- **Phone backup:** a complete copy of the phone's database to the share sheet (Files, iCloud Drive…).
- **Private zones:** blur or don't record, applied on the phone before storing or uploading.
- **Server backups:** `BACKUP_COPY_DIR` for a second copy, a scheduled-task command in the README, and a warning
  on the website and in the app when the newest backup is over 3 days old.

### Smaller items
- **Upload status** on the app's timeline: points still waiting for the day, and whether the day was worked
  out by the server or the phone.
- **Automatic iOS builds** when a `v*` tag is pushed, released under that tag. (Not `ios-*`: the workflow
  already names its manual releases `ios-<run number>`, and those would have clashed.)

---

## Not checked on a real phone yet

Built and typechecked, the app's JavaScript bundles, and the shared logic has tests, but these need an
iPhone build to confirm:
- The motion-sensor module (Swift can't be compiled on Windows; the GitHub iOS build is its first compile).
- Battery-aware switching in the background, especially waking from "still" mode on the geofence.
- Sharing files (GPX/KML/backup) from the share sheet.

## Sleep recording: built, not yet tried on a phone

The aim is to see whether anything stands out in a night's sleep (snoring, coughing, talking, long quiet gaps).
It's for curiosity: quiet gaps are something to listen to, not evidence of sleep apnoea. How to use it is in the
[README](README.md#sleep-recording).

- **Manual only:** Start and Stop buttons on the app's Sleep tab, and a choice of room. Nothing starts by itself.
- **Recorder:** native iOS module `mobile/modules/sleep-recorder`. iOS's built-in sound classifier (SoundAnalysis)
  runs on the phone; the log and 5-minute audio files are saved as the night goes on. Interruptions show as "not recorded".
- **Rules** for what counts as snoring, a quiet gap and so on are in `shared/sleep.ts` and applied each time a night
  is opened, so tuning them improves old nights too.
- **Upload after Stop, on Wi-Fi only,** and only to the https (Tailscale) address: the home-network address is signed
  but not encrypted, and the server refuses sleep requests there. The phone deletes its audio only once the
  server confirms it has all of it.
- **Audio is stored as files (`SLEEP_DIR`), outside the database,** so backups don't include it. The results are in the
  database, so backups do include them.
- **Kept self-contained,** so it can become its own app if overnight recording turns out to interrupt location
  tracking. The `diag` table's launches show whether it does.

**To revisit: keeping every recording.** For now everything uploaded is kept and nothing is deleted automatically,
at roughly 7 GB a month if used every night. Once the snoring labels have been checked over some real nights, decide
whether to delete full recordings after a set time (14 days was suggested). Clips are played out of the full
recordings, so to keep clips after that, they'd have to be cut out and saved first.

**Next for sleep:**
- Try it: a few minutes first, then a full night. Check locking the phone, a phone call, an alarm, and Stop.
- Tune the rules on real nights, especially with the aircon running.
- Home Assistant: CO2, temperature, humidity and aircon use for the night, fetched by the server.

## Still open

- **Bus vs car:** both show as driving unless Google or you said otherwise. Matching routes to bus lines and
  stops (OpenStreetMap has them) would help.
- **Android motion sensors:** the native module is iPhone-only. Android's Activity Recognition needs a
  background receiver that saves readings as they happen.
- **Train detection on the phone when offline:** the railway data lives on the server. It could be copied to
  the phone for the areas you use.
- **Search and heatmap in the app:** they're on the website only.
- **Learning from corrections:** corrections win for the leg you fixed, but don't yet tune the speed rules.
- **Long silences:** if recording is off for days, the last place shows as a stay until now.
