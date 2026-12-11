# PulseOps desktop client

## Standalone mode

Choose **Monitor this computer** on the first screen (or File → Monitor this computer, `Cmd/Ctrl+Shift+L`) to watch the local machine with no server. The app samples CPU, memory, disk, and load every 2 seconds, keeps the last 30 minutes in memory, raises an alert after three consecutive readings above a threshold, and shows a native notification. Thresholds are stored in the per-user data directory. Nothing leaves the computer. The dashboard follows the OS light or dark appearance and has a manual toggle.

The Electron client provides a native window for an existing PulseOps service. The API, PostgreSQL database, Redis, and host agents remain separate deployment components. A desktop installation is not a local monitoring server.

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

GitHub release automation builds unsigned installers. Code signing, macOS notarization, automatic updates, and application-store distribution are not configured. Provide and protect platform signing credentials before distributing a signed release. Until signing and notarization are configured, users may see operating-system warnings when installing the app.
