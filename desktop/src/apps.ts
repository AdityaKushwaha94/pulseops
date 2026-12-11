import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";

const win = process.platform === "win32";
const mac = process.platform === "darwin";

function run(command: string, args: string[], timeout = 15000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: "utf8" }, (error, stdout) => {
      if (error && !stdout) reject(error);
      else resolve(stdout);
    });
  });
}

const appFolders = (): string[] => [path.join("/Applications"), path.join(os.homedir(), "Applications")];

async function bundleField(app: string, key: string): Promise<string> {
  try { return (await run("plutil", ["-extract", key, "raw", "-o", "-", path.join(app, "Contents", "Info.plist")], 5000)).trim(); } catch { return ""; }
}

export async function listApps(): Promise<OpMap["apps"]["result"]> {
  if (mac) {
    const apps: AppInfo[] = [];
    for (const folder of appFolders()) {
      let names: string[] = [];
      try { names = await fs.readdir(folder); } catch { continue; }
      for (const name of names.filter((n) => n.endsWith(".app"))) {
        const full = path.join(folder, name);
        const [bundleId, version] = await Promise.all([bundleField(full, "CFBundleIdentifier"), bundleField(full, "CFBundleShortVersionString")]);
        apps.push({ name: name.replace(/\.app$/, ""), path: full, bundleId, version });
      }
    }
    apps.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    return { supported: true, note: "", apps };
  }
  if (win) {
    const script = "Get-ItemProperty 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName } | Select-Object DisplayName,DisplayVersion | ConvertTo-Json -Compress";
    try {
      const parsed = JSON.parse((await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], 30000)) || "[]") as { DisplayName: string; DisplayVersion?: string } | { DisplayName: string; DisplayVersion?: string }[];
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const apps = list.map((a) => ({ name: a.DisplayName, path: "", bundleId: "", version: a.DisplayVersion ?? "" })).sort((a, b) => a.name.localeCompare(b.name));
      return { supported: true, note: "Windows removes apps through its own Apps & features page.", apps };
    } catch { return { supported: false, note: "Could not read the installed apps.", apps: [] }; }
  }
  return { supported: false, note: "The app list is available on macOS and Windows.", apps: [] };
}

function checkAppPath(value: string): string {
  const full = path.normalize(value);
  const parent = path.dirname(full);
  if (!mac || !full.endsWith(".app") || !appFolders().includes(parent)) throw new Error("Only apps in the Applications folders can be removed.");
  return full;
}

async function sizeOf(target: string, budgetMs: number): Promise<{ bytes: number; partial: boolean }> {
  const deadline = Date.now() + budgetMs;
  let bytes = 0;
  let partial = false;
  const stack = [target];
  while (stack.length) {
    if (Date.now() > deadline) { partial = true; break; }
    const current = stack.pop()!;
    let stat;
    try { stat = await fs.lstat(current); } catch { continue; }
    if (stat.isSymbolicLink()) continue;
    if (!stat.isDirectory()) { bytes += stat.size; continue; }
    try { for (const name of await fs.readdir(current)) stack.push(path.join(current, name)); } catch { /* unreadable */ }
  }
  return { bytes, partial };
}

export async function appLeftovers(app: string): Promise<{ bundleId: string; leftovers: Leftover[] }> {
  const full = checkAppPath(app);
  const bundleId = await bundleField(full, "CFBundleIdentifier");
  if (bundleId.startsWith("com.apple.")) throw new Error("Apple system apps cannot be removed here.");
  if (bundleId.length < 5 || !bundleId.includes(".") || /[\\/\0]/.test(bundleId)) throw new Error("This app has no usable identifier, so its leftovers cannot be found safely.");
  const name = path.basename(full, ".app");
  const lib = path.join(os.homedir(), "Library");
  const candidates: [string, string][] = [
    ["Application Support", bundleId], ["Application Support", name], ["Caches", bundleId], ["Caches", name], ["Preferences", `${bundleId}.plist`],
    ["Containers", bundleId], ["Logs", name], ["Saved Application State", `${bundleId}.savedState`], ["HTTPStorages", bundleId], ["WebKit", bundleId], ["Application Scripts", bundleId]
  ];
  const found = new Map<string, string>();
  for (const [folder, item] of candidates) {
    if (/[\\/\0]/.test(item)) continue;
    const target = path.join(lib, folder, item);
    try { await fs.lstat(target); found.set(target, `${folder}/${item}`); } catch { /* absent */ }
  }
  try {
    for (const item of await fs.readdir(path.join(lib, "LaunchAgents"))) if (item.startsWith(bundleId)) found.set(path.join(lib, "LaunchAgents", item), `LaunchAgents/${item}`);
  } catch { /* none */ }
  const leftovers = await Promise.all([...found].map(async ([target, label]) => ({ path: target, label, bytes: (await sizeOf(target, 1500)).bytes })));
  return { bundleId, leftovers: leftovers.sort((a, b) => b.bytes - a.bytes) };
}

export async function appDetails(app: string): Promise<OpMap["appDetails"]["result"]> {
  const full = checkAppPath(app);
  const [size, { leftovers }] = await Promise.all([sizeOf(full, 4000), appLeftovers(full)]);
  return { ...size, leftovers };
}

export async function netUsage(): Promise<OpMap["netUsage"]["result"]> {
  if (!mac) return { supported: false, note: "Per-app network usage is available on macOS. Windows and Linux do not expose it without a privileged helper.", rows: [] };
  const out = await run("nettop", ["-P", "-d", "-L", "2", "-s", "1", "-x", "-J", "bytes_in,bytes_out"], 20000);
  const blocks = out.split(/^,bytes_in,bytes_out,\s*$/m);
  const last = blocks.at(-1) ?? "";
  const merged = new Map<string, NetUsageRow>();
  for (const line of last.split("\n")) {
    const match = /^(.+)\.(\d+),(\d+),(\d+),/.exec(line.trim());
    if (!match) continue;
    const name = (match[1] ?? "").replace(/ Helper.*$/i, "").replace(/ H$/, "").trim() || (match[1] ?? "");
    const row = merged.get(name) ?? { name, pid: Number(match[2]), inBytes: 0, outBytes: 0 };
    row.inBytes += Number(match[3]);
    row.outBytes += Number(match[4]);
    merged.set(name, row);
  }
  const rows = [...merged.values()];
  return { supported: true, note: "Internet traffic during the last second, grouped by app.", rows: rows.sort((a, b) => b.inBytes + b.outBytes - (a.inBytes + a.outBytes)) };
}

export async function services(): Promise<OpMap["services"]["result"]> {
  if (mac) {
    const out = await run("launchctl", ["list"]);
    const rows: ServiceRow[] = [];
    for (const line of out.split("\n").slice(1)) {
      const [pid, status, ...label] = line.trim().split(/\s+/);
      if (!label.length) continue;
      rows.push({ name: label.join(" "), state: pid && pid !== "-" ? "running" : "idle", detail: pid && pid !== "-" ? `PID ${pid}` : `last exit ${status ?? "?"}` });
    }
    return { kind: "background jobs", supported: true, rows };
  }
  if (win) {
    const script = "Get-Service | Select-Object Name,DisplayName,Status,StartType | ConvertTo-Json -Compress";
    try {
      const parsed = JSON.parse(await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], 30000)) as { Name: string; DisplayName: string; Status: number | string; StartType: number | string }[];
      return { kind: "Windows services", supported: true, rows: parsed.map((s) => ({ name: s.DisplayName || s.Name, state: String(s.Status) === "4" || s.Status === "Running" ? "running" : "stopped", detail: `start type ${String(s.StartType)}` })) };
    } catch { return { kind: "Windows services", supported: false, rows: [] }; }
  }
  try {
    const out = await run("systemctl", ["list-units", "--type=service", "--all", "--no-legend", "--no-pager", "--plain"]);
    return { kind: "systemd services", supported: true, rows: out.split("\n").filter(Boolean).map((line) => { const parts = line.trim().split(/\s+/); return { name: parts[0] ?? "", state: parts[3] ?? "", detail: parts.slice(4).join(" ") }; }) };
  } catch { return { kind: "services", supported: false, rows: [] }; }
}

export async function netCumulative(): Promise<{ key: string; name: string; rx: number; tx: number }[]> {
  if (process.platform !== "darwin") return [];
  const out = await run("nettop", ["-P", "-L", "1", "-x", "-J", "bytes_in,bytes_out"], 20000);
  const rows: { key: string; name: string; rx: number; tx: number }[] = [];
  for (const line of out.split("\n")) {
    const m = /^(.+)\.(\d+),(\d+),(\d+),/.exec(line.trim());
    if (!m) continue;
    const name = (m[1] ?? "").replace(/ Helper.*$/i, "").replace(/ H$/, "").trim() || (m[1] ?? "");
    rows.push({ key: `${m[1]}.${m[2]}`, name, rx: Number(m[3]), tx: Number(m[4]) });
  }
  return rows;
}
