# PulseOps desktop client

## Standalone mode

Choose **Monitor this computer** on the first screen (or File → Monitor this computer, `Cmd/Ctrl+Shift+L`) to watch the local machine with no server. The app samples CPU, memory, disk, and load every 2 seconds, keeps the last 30 minutes in memory, raises an alert after three consecutive readings above a threshold, and shows a native notification. Thresholds are stored in the per-user data directory. Nothing leaves the computer. The dashboard follows the OS light or dark appearance and has a manual toggle.

The Electron client provides a native window for an existing PulseOps service. The API, PostgreSQL database, Redis, and host agents remain separate deployment components. A desktop installation is not a local monitoring server.

### System tools (standalone mode)

Standalone mode adds six tabs: Overview, Files, Processes, Network, Startup, and Storage.

- **Files:** browse, search, create folders, rename, copy, move, open, reveal, and move to the Trash or Recycle Bin. Copy and move never overwrite.
- **Processes:** sortable live list, with Quit and Force quit.
- **Network:** interfaces, listening ports and active connections with their processes, ping, and DNS lookup.
- **Startup:** list login items; remove user-level ones.
- **Storage:** measure caches, logs, Trash and Downloads, inspect any folder by size, and move selected items to the Trash.

Safety model: every operation is an allowlisted IPC call accepted only from the local dashboard page. Deleting, quitting a process, removing a startup item, and opening a program file always show a native confirmation dialog that the page cannot bypass. Deletes go to the Trash, never permanent removal. The filesystem root, the home folder, its main folders, and operating system folders cannot be moved, renamed, or removed from the app. Operations run with the signed-in user's own permissions; the app does not elevate privileges. Windows and Linux code paths are written but have only been exercised on macOS.

### History, automation and the tray

- **History:** readings are saved every 10 seconds to `history.db` in the per-user data directory (SQLite, 7 days), so the Overview chart can show 1 hour to 7 days and survives restarts.
- **Automation:** a rule is "when CPU, memory or disk stays above N% for S seconds, notify me" or "ask this app to quit". A rule fires at most once every 10 minutes. Quit rules only target processes you own, match the exact name, and need a confirmation when created.
- **Activity log:** deletes, quits, opened programs, startup removals and rule actions are recorded in the same database and shown in the Automation tab.
- **Tray:** a menu-bar or tray icon shows live CPU and keeps alerts and rules running after the window is closed. Quit from the tray menu.

### Apps, traffic and services

- **Apps:** lists installed apps. On macOS, **Uninstall…** finds the app's leftovers in `~/Library` (support files, caches, preferences, containers, logs, launch agents), lets you untick any, and moves everything to the Trash after a confirmation. Apple system apps and anything outside `/Applications` and `~/Applications` are refused. On Windows the list is shown and removal opens Apps & features.
- **Traffic by app:** bytes received and sent in the last second per app (macOS, from `nettop`). Windows and Linux do not expose this without a privileged helper, so the panel says so.
- **Services:** read-only list of launchd jobs, Windows services, or systemd units.

### Storage analyzer

The Storage tab inspects any folder as a list or a treemap (click a folder tile to drill in), finds the largest files, and finds duplicate files by content (size, then a hash of the first 64 KB, then a full SHA-256). Scans stop after about 25 seconds and say so. They skip symlinks, `.git`, `node_modules`, app bundles, photo libraries, and the macOS `~/Library` folder, and refuse system folders. Removal always goes through the confirmation dialog and the Trash, and the page refuses to select every copy in a duplicate group.

### Health and security

A read-only tab of checks the OS exposes to a normal user: firewall, disk encryption, Gatekeeper and System Integrity Protection (macOS), Defender and BitLocker (Windows), disk SMART status, battery condition, thermal pressure, uptime, and free space. Items that need attention link to the right system settings page; **Check for system updates** runs `softwareupdate -l` on macOS. PulseOps does not install a privileged helper, so temperatures, fan speeds, firewall changes and full SMART data are out of scope by design.

### Interface

A sidebar groups the sections into Monitor, Manage and Protect. `Cmd/Ctrl+K` opens a command palette to jump anywhere or run a command, and `Cmd/Ctrl+1` to `9` switch sections. The Overview chart has axes and a hover crosshair. Light, dark and automatic themes are supported, and macOS uses an inset title bar. Memory use follows Activity Monitor's definition on macOS and `MemAvailable` on Linux, so cached memory is not counted as used.

### Summary (on-device AI)

The Overview has a **Summary** card. By default it uses a built-in analyzer (no AI model, instant). If [Ollama](https://ollama.com) is running on this computer, its local models appear in the dropdown and the summary is written by the model you pick.

Privacy: the model is reached only at `127.0.0.1:11434`. Models served from Ollama's cloud (names containing `cloud`, or entries with a remote host) are never offered, because they would send data off the computer. The model receives only aggregated numbers and app names: averages and peaks, alert limits, the top apps by CPU and memory, and failing health checks. It never receives file names, paths, user names or process arguments. **What was analyzed** under the summary shows the exact text that was sent.

### Graphs

The Overview shows usage over time (live or 1 hour to 7 days from saved history), internet speed (download and upload, also saved), per-core CPU, a memory breakdown (apps, system, squeezed, cached files, free), a disk ring, the busiest apps by CPU, and the apps using the most memory. Internet speed uses the network adapters' byte counters, so it needs no special permissions.

### Top app and its sub-processes

The Overview picks the app using the most CPU and memory combined, and shows its process count, a ring of its memory by role (for a browser: web pages and tabs, graphics, background services, main process), its own CPU and memory history, and its biggest sub-processes. The dropdown switches to any other top app. Apps are grouped by name, so a browser's helper processes count together.

### Slowdown finder, normal usage and leak watching

- **Why is it slow?** (Summary card) checks memory, compressed memory, swap, CPU, disk, heat, uptime, startup items and apps with very many processes, then lists what it found, biggest first, with the evidence and what to do.
- **Usually X% at this hour** appears on the CPU, memory and disk cards once there are at least 60 saved samples for the current hour of the day from earlier days.
- **Keep an eye on** appears when an app's memory has grown steadily (at least 500 MB, 300 MB per hour, a straight-line fit of 0.8 or better) over 20+ minutes. A one-off jump that then flattens is not flagged. You get one notification per app every 6 hours.

### Data used and speed

The Network page shows download and upload speed right now, data used today, over 7 days, over 30 days and overall with a 14-day chart, data used by app (macOS), and an internet speed test. Totals come from the network adapters' byte counters (all traffic through the main adapter, so they include local-network traffic and protocol overhead of about 10%) and are saved in `history.db` per day, so they survive restarts, but only count while PulseOps is running. Per-app totals come from `nettop` once a minute and can be lower than the overall total.

The speed test runs only when you click it and confirm. It talks to Cloudflare's public speed server (`speed.cloudflare.com`), measures each direction for about 9 seconds over four separate connections (ignoring the first 1.5 seconds of ramp-up), and uses roughly 50 to 100 MB on a fast connection (less on a slow one). Nothing about you or the computer is sent.

### Ask your computer and report export

The Summary panel has an "Ask" box that answers questions about the last 24 hours or 7 days from the recorded history, for example "why was it slow yesterday afternoon?". The history is bucketed in 30 minute steps with the average and the highest reading, so short spikes are not averaged away. With a local Ollama model selected the answer is written in plain language and quotes the real numbers and times; without one, the app shows the matching facts from the history. Nothing leaves the device.

"Export report" saves a PDF (summary, highlights, CPU and memory chart, per-day table, data usage, top apps, health warnings) to a location you choose in the save dialog. The PDF is rendered in a hidden, sandboxed window with scripts disabled.

### Settings

Notifications on or off, quiet hours (also across midnight), how long history is kept (1 to 30 days), open at login, a weekly PDF report saved to Documents/PulseOps Reports, and export or import of alert limits, rules and preferences. Import asks for confirmation and validates every rule. Every notification goes through one gate that honours these settings.

### Battery

Charge, state, time left, health (current against design capacity), cycles and temperature, a 24 hour charge chart, and average energy impact per app while on battery. The page is hidden on computers without a battery. Per-app energy is macOS only (from `top -o power`, sampled every 5 minutes while unplugged). Windows and Linux show charge and state.

### Security review

Under Security: listening TCP ports grouped by program and marked as reachable from other devices or only from this computer, and (macOS) background items whose program is missing, runs from a temporary or download folder, or has a broken or absent signature. It only reads. Without administrator access only your own programs' ports are visible.

### Menu-bar mini dashboard

Clicking the tray icon opens a small popup with CPU, memory, disk, network speed, battery and the top apps. Right click opens the menu. The popup is its own sandboxed page whose only abilities are receiving data and asking to open the app or quit.

### Disk speed and time until full

Storage shows an estimate of when the disk fills, from a straight-line fit of recorded disk usage (needs a day of history, shows its confidence), and an optional write speed test that writes up to 1 GB to the temporary folder, times it, and deletes it. The result is approximate: one sequential write of incompressible data, within about 25 percent of `dd` on the test machine.

## Build locally

Use Node.js 22.13 or newer and install the lockfile with `npm ci`.

```powershell
npm run desktop
npm run desktop:dir
npm run desktop:dist
```

`desktop` opens the connection screen without starting the API. `desktop:dir` creates an unpacked build for the current platform. `desktop:dist` creates platform installers under `release/desktop`. Windows builds use an NSIS installer, macOS builds produce a DMG and ZIP, and Linux builds produce an AppImage and Debian package. Native builds should be produced on the matching operating system; release automation uses an OS matrix.

Remote connections require HTTPS. HTTP is accepted only for `localhost`, `127.0.0.1`, and `::1` for development. Enter only a trusted PulseOps origin; the client rejects URL credentials, query strings, fragments, and path prefixes. Use **File → Change PulseOps server…** or `Ctrl+Shift+S` / `Cmd+Shift+S` to switch deployments.

## Security model

- The server address is stored in the operating system's per-user Electron data directory. The client does not persist a password.
- The connection screen is served from a privileged local protocol with a restrictive content security policy. Its preload exposes only two fixed IPC operations for reading and saving the server address.
- The remote dashboard runs in a sandboxed renderer with Node integration disabled and no preload bridge. Navigation is limited to the configured origin. Popups, embedded web views, downloads, and renderer permissions are blocked.
- Packaged builds disable `ELECTRON_RUN_AS_NODE`, Node runtime override variables, and Node inspector flags, and enable ASAR integrity checks. Cookie encryption remains off until signed macOS builds are configured because Electron requires macOS code signing for reliable keychain access.
- The dashboard's session cookie remains in the desktop browser profile, following the existing server's cookie and session-revocation policy. Sign out in PulseOps or revoke sessions from account management to end a session.
- Remote TLS certificate failures are not bypassed. Deploy a valid certificate for every remote PulseOps server.

## Release constraints

Update `desktop/package.json`'s version and push a tag named `desktop-v<version>` to build platform installers and publish them with a SHA-256 manifest. The release workflow validates the tag, audits production dependencies, builds on native Windows, macOS, and Linux runners, and fails if any platform upload has no artifacts.

Release builds are signed and notarized when the secrets in [docs/desktop-signing.md](desktop-signing.md) exist, and unsigned otherwise. Until then users may see operating-system warnings when installing the app. Help, Check for updates… compares the running version with the newest GitHub release and opens its page; nothing installs automatically.
