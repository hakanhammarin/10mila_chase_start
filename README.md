# Chase Start — Windows install guide

Kiosk-style chase-start display for relay events. Polls an OLA MySQL
database every 60 s, streams the startlist over SSE to a Chrome/Edge browser
in F11 fullscreen on a portrait 1080×1920 display.

See [PLAN.md](PLAN.md) for the design decisions and [TODO.md](TODO.md) for
the original spec.

---

## 1. Prerequisites

- **Windows 10 or 11** (PC, fanless mini-PC, NUC, etc.) connected by HDMI to
  the 42" portrait screen and on the same LAN as the OLA MySQL server.
- **Node.js 20 LTS or newer.** Install from <https://nodejs.org/> (choose the
  LTS MSI for x64). During install accept the defaults; you do **not** need
  the optional "Tools for Native Modules" — chase-start has no native deps.
- **Chrome or Edge** for the kiosk display.
- **A horn sound file** at `public/horn.wav` (operator-supplied; a synth
  fallback fires automatically if the file is missing or fails to decode).

Verify Node:

```cmd
node -v
npm -v
```

Both should print versions; `node -v` must report v20 or higher.

## 2. Get the code

Either clone with Git, or download the folder over the network from the
master copy (e.g., the iCloud / shared drive location used during prep).

```cmd
cd C:\
git clone <repo-url> chase_start
cd chase_start
```

If you don't have Git, copy the entire `chase_start\` folder to `C:\`
manually.

## 3. Install dependencies

```cmd
cd C:\chase_start
npm install
```

This pulls Express, mysql2, and js-yaml (~80 packages, ~6 MB). Repeat after
every `git pull` that changes `package.json`.

## 4. Configure

Copy the example config and edit it:

```cmd
copy config.example.yml config.yml
notepad config.yml
```

Set:

- `mysql.primary` — host, user, password, database for the OLA server.
- `mysql.secondary` — fill in the night before the race; leave `host: ""`
  to disable failover.
- `classes:` — one entry per `eventClassId × relayLeg` you want in the
  dropdown. `label` is what appears in the picker; `cutoff` is the upper
  bound on `results.allocatedStartTime` used in the SQL filter.
- `pps`, `imminent_threshold_s` — defaults are fine for race day.
- `replay.enabled: false` on race day (set `true` to demo with past data;
  see §7).

Do **not** commit `config.yml` — credentials live there.

## 5. Time zone

OLA stores `DATETIME` values in the database server's local time
(`Europe/Stockholm`). The chase-start Node process **must run in the same
TZ** or `allocatedStartTime` will be interpreted incorrectly (e.g., shown
~2 h off).

Windows in Sweden defaults to `(UTC+01:00) Stockholm`, so this normally
works out of the box. To be explicit, set the `TZ` env var before starting
Node:

```cmd
set TZ=Europe/Stockholm
npm start
```

Or set it permanently via System Properties → Environment Variables.

## 6. Run it

```cmd
cd C:\chase_start
npm start
```

You should see something like:

```
INFO  [server] Config loaded from C:\chase_start\config.yml
INFO  [server] Listening on http://0.0.0.0:8081
INFO  [poll] startlist 2-4 updated (rev 1, 314 team(s))
```

Open Chrome (or Edge) on the kiosk PC:

1. Go to `http://localhost:8081/`.
2. Press **F11** for fullscreen.
3. Click the class dropdown (top right) and pick a class. **This click
   also unlocks the audio** — required by Chrome's autoplay policy.
4. Verify the horn by pressing the 🔊 button in the topbar.
5. Press the ⟳ button if you've just updated the OLA seeding and want
   to refresh immediately (otherwise the next 60 s poll picks it up).

Leave the terminal window open — closing it stops the server.

## 7. Replay / demo mode

Useful for testing the kiosk before race day with old data:

```yaml
replay:
  enabled: true
  first_start_offset_s: 30
```

When enabled, the poller rebases every team's `allocatedStartTime` so the
earliest team starts 30 s after the first successful poll. Cluster timing
and inter-team gaps are preserved.

**Set `enabled: false` on race day.** Otherwise the screen will be useless.

## 8. Autostart on boot (optional)

For a fully unattended kiosk:

**Option A — Startup folder (simplest):**

1. Create `C:\chase_start\start.cmd`:

   ```cmd
   @echo off
   cd /d C:\chase_start
   set TZ=Europe/Stockholm
   npm start
   ```

2. Press `Win+R`, type `shell:startup`, hit Enter.
3. Drop a shortcut to `start.cmd` into the folder that opens.

The server now starts on login. You'll still need to open Chrome manually
(or add a Chrome shortcut to the same Startup folder, pointing at
`--app=http://localhost:8081/` for chromeless launch).

**Option B — Task Scheduler (more robust):**

Create a task that runs `start.cmd` at user logon, with "Run with highest
privileges" if needed for any firewall prompts. Set "Restart the task if
it fails" to recover from crashes.

## 9. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `EADDRINUSE :::8081` on start | Port already in use | Change `http_port` in `config.yml`, or stop the other process |
| `WARN [db] Primary query failed (1/3): ECONNREFUSED` | DB unreachable | Check network, MySQL service, credentials |
| Dropdown empty | Lobby SSE didn't deliver class list | Hard-reload (Ctrl+F5); unregister the Service Worker via DevTools if needed |
| Nothing visible despite "314 team(s)" in log | All start times are in the past | Race already happened — enable replay mode, or wait for race day |
| Horn doesn't fire | AudioContext locked | Click anywhere on the page, or press 🔊 |
| Times appear ~2 h off | TZ mismatch | Set `TZ=Europe/Stockholm` before `npm start` |
| Service Worker serves stale code after update | SW cached old `app.js` | DevTools → Application → Service Workers → Unregister; then hard-reload |

## 10. Topbar controls during a race

- **Class dropdown** — switch between the configured classes; also unlocks
  audio on first click.
- **🔊** — play the horn once as a sound test.
- **⟳** — force an immediate DB poll (otherwise polls every 60 s).
- **NU bar** — the horizontal accent-blue line where each row sits at its
  start time.

## 11. Banners

- **📡 sekundär databas** — primary DB is down, server is serving from the
  secondary pool.
- **💾 endast cache** — both DBs are down, server is serving the last
  successful poll from the on-disk JSON snapshot under `data\`.
- **frånkopplad – återansluter…** — SSE has been disconnected for >5 s;
  client is auto-reconnecting.

## 12. File layout

```
chase_start\
├── config.yml             ← created from config.example.yml; not committed
├── data\                  ← per-class JSON snapshots (auto-created)
├── public\
│   ├── horn.wav           ← operator-supplied
│   ├── index.html
│   ├── app.js
│   ├── styles.css
│   ├── sw.js              ← Service Worker (bump VERSION on deploy)
│   └── manifest.json
├── src\                   ← TypeScript server source
└── dist\                  ← compiled server (created by npm run build)
```

## 13. Updating

```cmd
cd C:\chase_start
git pull
npm install
```

If client-side files changed (`public\app.js`, `styles.css`, `sw.js`),
bump `VERSION` at the top of `public\sw.js` before restarting so the
Service Worker delivers the new shell on next reload.

## 14. TypeScript development

The server source under `src/` is TypeScript. Local import specifiers still end
in `.js`; TypeScript's `NodeNext` resolution maps them to the corresponding
`.ts` source and emits imports that work in Node.

```sh
npm run dev        # run TypeScript source with watch mode
npm run typecheck  # check types without writing dist/
npm run build      # compile the server to dist/
npm run start:dist # run the compiled server
```

`npm start` runs the build automatically and then starts `dist/index.js`, so the
normal Windows installation command is unchanged.

Database integration tests use disposable MySQL containers. See [TESTING.md](TESTING.md)
for prerequisites, commands, and the expected behaviour covered by the suite.
