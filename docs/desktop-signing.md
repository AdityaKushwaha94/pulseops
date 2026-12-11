# Signing and updates

The release workflow builds installers on every `desktop-v*` tag. It signs them when the secrets below exist and builds unsigned installers when they do not, so nothing breaks before you have certificates.

## What you need

| Platform | Needed | Cost |
| --- | --- | --- |
| macOS | Apple Developer Program membership and a **Developer ID Application** certificate exported as a `.p12` | US$99 per year |
| Windows | A code signing certificate (OV or EV) as a `.pfx` | About US$100 to 400 per year; EV removes the SmartScreen warning at once |

## Repository secrets

Add these under Settings, Secrets and variables, Actions. Encode each certificate file with `base64 -i cert.p12 | pbcopy`.

| Secret | Value |
| --- | --- |
| `MAC_CSC_LINK` | base64 of the macOS `.p12` |
| `MAC_CSC_KEY_PASSWORD` | password of that `.p12` |
| `APPLE_ID` | Apple ID email used for notarization |
| `APPLE_APP_SPECIFIC_PASSWORD` | an app-specific password from appleid.apple.com |
| `APPLE_TEAM_ID` | the 10 character team id |
| `WIN_CSC_LINK` | base64 of the Windows `.pfx` |
| `WIN_CSC_KEY_PASSWORD` | password of that `.pfx` |

macOS installers are notarized only when `APPLE_ID` and `MAC_CSC_LINK` are both set. Hardened runtime is already enabled in the build configuration.

## Updates

**Help, Check for updates…** asks the GitHub releases API for the newest `desktop-v*` release, compares it with the running version, and opens the release page if a newer one exists. It runs only when the user chooses it, sends no user data, and installs nothing. Silent auto-install is not enabled: it needs signed builds on macOS and a published update feed, so add it after the first signed release.
