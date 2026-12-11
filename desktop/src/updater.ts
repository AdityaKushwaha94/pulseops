import { app, dialog, net, shell } from "electron";
import { isNewer, parseReleaseTag } from "./version";

const RELEASES_API = "https://api.github.com/repos/AdityaKushwaha94/pulseops/releases/latest";
const RELEASES_PAGE_PREFIX = "https://github.com/AdityaKushwaha94/pulseops/releases/";

interface Latest { version: string; url: string }

async function fetchLatest(): Promise<Latest | "none"> {
  const response = await net.fetch(RELEASES_API, { headers: { Accept: "application/vnd.github+json", "User-Agent": "PulseOps-Desktop" } });
  if (response.status === 404) return "none";
  if (!response.ok) throw new Error(`GitHub answered ${response.status}.`);
  const body = (await response.json()) as { tag_name?: unknown; html_url?: unknown };
  const version = typeof body.tag_name === "string" ? parseReleaseTag(body.tag_name) : null;
  const url = typeof body.html_url === "string" && body.html_url.startsWith(RELEASES_PAGE_PREFIX) ? body.html_url : null;
  if (!version || !url) return "none";
  return { version, url };
}

export async function checkForUpdates(parent?: Electron.BaseWindow): Promise<void> {
  const show = (options: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> => (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options));
  try {
    const latest = await fetchLatest();
    if (latest === "none") {
      await show({ type: "info", message: "No published release found.", detail: `You are running PulseOps ${app.getVersion()}. No newer desktop release has been published.` });
      return;
    }
    if (!isNewer(latest.version, app.getVersion())) {
      await show({ type: "info", message: "PulseOps is up to date.", detail: `You are running ${app.getVersion()}, the latest release.` });
      return;
    }
    const { response } = await show({ type: "info", message: `PulseOps ${latest.version} is available.`, detail: `You are running ${app.getVersion()}. Updates are downloaded and installed by you from the release page; nothing is installed automatically.`, buttons: ["Open release page", "Later"], defaultId: 0, cancelId: 1, noLink: true });
    if (response === 0) await shell.openExternal(latest.url);
  } catch (error) {
    await show({ type: "warning", message: "Could not check for updates.", detail: error instanceof Error ? error.message : "Check your internet connection and try again." });
  }
}
