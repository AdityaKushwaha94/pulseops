# Install PulseOps (free)

Download the file for your system from the [latest release](https://github.com/AdityaKushwaha94/pulseops/releases/latest). PulseOps runs on your computer only. It has no account and sends nothing anywhere, except an optional internet speed test you start yourself and the "Check for updates" menu item, which asks GitHub for the newest version number.

## Why you see a security prompt

The installers are not signed with a paid developer certificate (Apple charges 99 USD a year, Windows certificates cost money too), so your system warns before the first launch. This is expected for free software. You can check that your download is exactly what was built by comparing its SHA-256 with `SHA256SUMS.txt` on the release page.

macOS: `shasum -a 256 PulseOps-*.dmg`
Windows (PowerShell): `Get-FileHash PulseOps-*.exe`
Linux: `sha256sum PulseOps-*`

## macOS

1. Open the `.dmg` (use the `arm64` file on Apple silicon Macs, `x64` on Intel) and drag PulseOps to Applications.
2. Open PulseOps. macOS will say it cannot verify the app. Click Done.
3. Open System Settings, then Privacy & Security, scroll down, and click Open Anyway next to PulseOps. Confirm with your password. You only do this once.

If macOS says the app is damaged, run this once in Terminal, then open it again:

```
xattr -dr com.apple.quarantine /Applications/PulseOps.app
```

## Windows

1. Run the `.exe` installer.
2. If Windows SmartScreen says it protected your PC, click More info, then Run anyway.

## Linux

AppImage: make it executable and run it.

```
chmod +x PulseOps-*.AppImage
./PulseOps-*.AppImage
```

Debian and Ubuntu: `sudo apt install ./PulseOps-*.deb`

## Updating

PulseOps does not update itself. Use Help, then Check for updates. It tells you when a newer release exists and opens the release page. Download and install it the same way as the first time.

## What works where

Everything is built for macOS first. Windows and Linux builds are produced automatically, but battery drain by app, the background item signature check and some network details are macOS only, and the Windows and Linux versions have had less testing.
