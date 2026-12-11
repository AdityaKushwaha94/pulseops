import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import dns from "node:dns/promises";
import { execFile, type ExecFileOptions } from "node:child_process";

const win = process.platform === "win32";
const mac = process.platform === "darwin";
const MAX_ENTRIES = 5000;

function run(command: string, args: string[], options: ExecFileOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 15000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, ...options, encoding: "utf8" }, (error, stdout) => {
      if (error && !stdout) reject(error);
      else resolve(stdout);
    });
  });
}

export function absPath(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 4096 || value.includes("\0") || !path.isAbsolute(value)) {
    throw new Error("Enter a full path.");
  }
  return path.normalize(value);
}

function validName(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 255 || /[\\/\0]/.test(value) || value === "." || value === "..") {
    throw new Error("Use a name without slashes.");
  }
  return value.trim();
}

const systemRoots = win
  ? ["C:\\Windows", "C:\\Program Files", "C:\\Program Files (x86)", "C:\\ProgramData"]
  : ["/System", "/usr", "/bin", "/sbin", "/etc", "/var", "/Library", "/Applications", "/private", "/opt", "/boot", "/lib", "/dev", "/proc"];

export function isProtected(value: string): boolean {
  const resolved = path.resolve(value);
  const root = path.parse(resolved).root;
  if (resolved === root || resolved === os.homedir() || path.dirname(resolved) === root) return true;
  if (path.dirname(resolved) === os.homedir() && !win) {
    if (["Library", "Desktop", "Documents", "Downloads", "Pictures", "Music", "Movies", ".ssh", ".config"].includes(path.basename(resolved))) return true;
  }
  const lower = resolved.toLowerCase();
  return systemRoots.some((entry) => lower === entry.toLowerCase() || lower.startsWith(entry.toLowerCase() + path.sep));
}

export async function exists(target: string): Promise<boolean> {
  try { await fs.lstat(target); return true; } catch { return false; }
}

export async function listDir(value: unknown): Promise<DirListing> {
  const dir = absPath(value);
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const rows = await Promise.all(entries.slice(0, MAX_ENTRIES).map(async (entry): Promise<DirEntry | null> => {
    try {
      const stat = await fs.lstat(path.join(dir, entry.name));
      return { name: entry.name, dir: entry.isDirectory(), link: entry.isSymbolicLink(), size: stat.size, mtime: stat.mtimeMs };
    } catch { return null; }
  }));
  const parent = path.dirname(dir);
  return { path: dir, parent: parent === dir ? null : parent, entries: rows.filter((row): row is DirEntry => row !== null), truncated: entries.length > MAX_ENTRIES };
}

export async function search({ root, query }: OpMap["search"]["args"]): Promise<SearchResult> {
  const start = absPath(root);
  const needle = String(query ?? "").trim().toLowerCase();
  if (needle.length < 2 || needle.length > 100) throw new Error("Type at least 2 characters to search.");
  const results: SearchResult["results"] = [];
  const queue: { dir: string; depth: number }[] = [{ dir: start, depth: 0 }];
  const deadline = Date.now() + 8000;
  let visited = 0;
  while (queue.length && results.length < 200 && visited < 60000 && Date.now() < deadline) {
    const { dir, depth } = queue.shift()!;
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      visited += 1;
      if (entry.name.toLowerCase().includes(needle)) results.push({ path: path.join(dir, entry.name), dir: entry.isDirectory() });
      if (entry.isDirectory() && !entry.isSymbolicLink() && depth < 8 && !entry.name.startsWith(".")) queue.push({ dir: path.join(dir, entry.name), depth: depth + 1 });
    }
  }
  return { results, partial: queue.length > 0 || Date.now() >= deadline };
}

async function dirSize(target: string, budgetMs: number): Promise<{ bytes: number; partial: boolean }> {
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
    try {
      for (const name of await fs.readdir(current)) stack.push(path.join(current, name));
    } catch { /* unreadable */ }
  }
  return { bytes, partial };
}

export async function sizes(value: unknown): Promise<OpMap["sizes"]["result"]> {
  const dir = absPath(value);
  const names = (await fs.readdir(dir)).slice(0, 400);
  const rows: SizeRow[] = [];
  const queue = names.slice();
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (queue.length) {
      const name = queue.pop()!;
      const full = path.join(dir, name);
      try {
        const stat = await fs.lstat(full);
        const measured = stat.isDirectory() && !stat.isSymbolicLink() ? await dirSize(full, 2500) : { bytes: stat.size, partial: false };
        rows.push({ name, dir: stat.isDirectory(), bytes: measured.bytes, partial: measured.partial });
      } catch { /* skip */ }
    }
  }));
  rows.sort((a, b) => b.bytes - a.bytes);
  return { path: dir, rows };
}

function cleanupTargets(): { label: string; path: string }[] {
  const home = os.homedir();
  const list: { label: string; path: string }[] = [];
  if (mac) list.push({ label: "Trash", path: path.join(home, ".Trash") }, { label: "App caches", path: path.join(home, "Library", "Caches") }, { label: "App logs", path: path.join(home, "Library", "Logs") });
  else if (win) list.push({ label: "Temporary files", path: os.tmpdir() }, { label: "App caches", path: path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local")) });
  else list.push({ label: "Trash", path: path.join(home, ".local", "share", "Trash", "files") }, { label: "App caches", path: path.join(home, ".cache") });
  list.push({ label: "Downloads", path: path.join(home, "Downloads") });
  return list;
}

export async function targets(): Promise<CleanupTarget[]> {
  return Promise.all(cleanupTargets().map(async (target) => {
    if (!(await exists(target.path))) return { ...target, bytes: 0, partial: false, missing: true };
    return { ...target, ...(await dirSize(target.path, 4000)) };
  }));
}

function checkTransfer(source: string, destination: string) {
  const from = absPath(source);
  const to = absPath(destination);
  if (isProtected(from)) throw new Error("That item is protected.");
  if (to === from || to.startsWith(from + path.sep)) throw new Error("A folder cannot be placed inside itself.");
  return { from, to };
}

export async function copyItem({ source, folder, name }: OpMap["copyItem"]["args"]) {
  const dir = absPath(folder);
  const from = absPath(source);
  const { to } = checkTransfer(from, path.join(dir, validName(name ?? path.basename(from))));
  if (await exists(to)) throw new Error(`${path.basename(to)} already exists in the destination.`);
  await fs.cp(from, to, { recursive: true, errorOnExist: true, force: false });
  return { path: to };
}

export async function moveItem({ source, folder, name }: OpMap["moveItem"]["args"]) {
  const dir = absPath(folder);
  const from = absPath(source);
  const { to } = checkTransfer(from, path.join(dir, validName(name ?? path.basename(from))));
  if (await exists(to)) throw new Error(`${path.basename(to)} already exists in the destination.`);
  try {
    await fs.rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await fs.cp(from, to, { recursive: true, errorOnExist: true, force: false });
    await fs.rm(from, { recursive: true });
  }
  return { path: to };
}

export async function renameItem({ source, name }: OpMap["renameItem"]["args"]) {
  const from = absPath(source);
  if (isProtected(from)) throw new Error("That item is protected.");
  const to = path.join(path.dirname(from), validName(name));
  if (await exists(to)) throw new Error("An item with that name already exists.");
  await fs.rename(from, to);
  return { path: to };
}

export async function makeFolder({ folder, name }: OpMap["makeFolder"]["args"]) {
  const to = path.join(absPath(folder), validName(name));
  await fs.mkdir(to);
  return { path: to };
}

export async function processes(): Promise<ProcessRow[]> {
  if (win) {
    const out = await run("tasklist", ["/fo", "csv", "/nh"]);
    return out.split(/\r?\n/).filter(Boolean).map((line) => {
      const cells = line.replace(/^"|"$/g, "").split('","');
      return { pid: Number(cells[1]), name: cells[0] ?? "", user: "", cpu: 0, memKb: Number(String(cells[4] ?? "0").replace(/[^\d]/g, "")) };
    }).filter((p) => Number.isInteger(p.pid));
  }
  const out = await run("ps", ["-axo", "pid=,ppid=,pcpu=,rss=,user=,comm="]);
  const rows: ProcessRow[] = [];
  for (const line of out.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), cpu: Number(match[3]), memKb: Number(match[4]), user: match[5] ?? "", name: path.basename(match[6] ?? "") || match[6] || "" });
  }
  return rows;
}

export function killProcess({ pid, force }: { pid: unknown; force?: boolean }) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) throw new Error("Invalid process id.");
  if (pid === process.pid || pid === process.ppid) throw new Error("PulseOps will not stop itself.");
  process.kill(pid, force ? "SIGKILL" : "SIGTERM");
  return { pid };
}

export function interfaces(): NetInterface[] {
  const rows: NetInterface[] = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const item of list ?? []) rows.push({ name, family: item.family, address: item.address, mac: item.mac, internal: item.internal });
  }
  return rows;
}

export async function connections({ state }: OpMap["connections"]["args"]): Promise<Connection[]> {
  const wanted = state === "ESTABLISHED" ? "ESTABLISHED" : "LISTEN";
  if (win) {
    const names = new Map((await processes()).map((p) => [p.pid, p.name]));
    const out = await run("netstat", ["-ano", "-p", "tcp"]);
    const rows = [];
    for (const line of out.split(/\r?\n/)) {
      const m = /^\s*TCP\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d+)/.exec(line);
      if (m && (wanted === "LISTEN" ? m[3] === "LISTENING" : m[3] === "ESTABLISHED")) rows.push({ pid: Number(m[4]), process: names.get(Number(m[4])) ?? "", local: m[1] ?? "", remote: wanted === "LISTEN" ? "" : m[2] ?? "" });
    }
    return rows;
  }
  try {
    const out = await run("lsof", ["-nP", "-iTCP", `-sTCP:${wanted}`, "-F", "pcn"]);
    const rows = [];
    let pid = 0;
    let name = "";
    for (const line of out.split("\n")) {
      if (line[0] === "p") pid = Number(line.slice(1));
      else if (line[0] === "c") name = line.slice(1);
      else if (line[0] === "n") {
        const [local = "", remote = ""] = line.slice(1).split("->");
        rows.push({ pid, process: name, local, remote });
      }
    }
    return rows;
  } catch {
    const out = await run("ss", wanted === "LISTEN" ? ["-H", "-tln"] : ["-H", "-tn", "state", "established"]);
    return out.split("\n").filter(Boolean).map((line) => {
      const cols = line.trim().split(/\s+/);
      return { pid: 0, process: "", local: cols[wanted === "LISTEN" ? 3 : 2] ?? "", remote: wanted === "LISTEN" ? "" : cols[3] ?? "" };
    });
  }
}

const hostPattern = /^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/;
function validHost(value: unknown): string {
  if (typeof value !== "string" || !hostPattern.test(value.trim())) throw new Error("Enter a valid host name or IP address.");
  return value.trim();
}

export async function ping({ host }: OpMap["ping"]["args"]): Promise<OpMap["ping"]["result"]> {
  const target = validHost(host);
  const out = await run("ping", win ? ["-n", "4", target] : ["-c", "4", target], { timeout: 25000 }).catch((error: { stdout?: string; message: string }) => error.stdout || `Ping failed: ${error.message}`);
  return { output: String(out).trim().split(/\r?\n/).slice(-8).join("\n") };
}

export async function lookup({ host }: OpMap["lookup"]["args"]): Promise<OpMap["lookup"]["result"]> {
  const target = validHost(host);
  const addresses = await dns.lookup(target, { all: true });
  return { addresses: addresses.map((a) => `${a.address} (IPv${a.family})`) };
}

export async function startupItems(): Promise<StartupItem[]> {
  const items: StartupItem[] = [];
  if (mac) {
    for (const [dir, scope] of [[path.join(os.homedir(), "Library", "LaunchAgents"), "User"], ["/Library/LaunchAgents", "All users"]] as [string, string][]) {
      try {
        for (const name of await fs.readdir(dir)) if (name.endsWith(".plist")) items.push({ id: path.join(dir, name), name: name.replace(/\.plist$/, ""), scope, kind: "Launch agent", removable: scope === "User", path: path.join(dir, name) });
      } catch { /* folder missing */ }
    }
  } else if (win) {
    for (const hive of ["HKCU", "HKLM"]) {
      try {
        const out = await run("reg", ["query", `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\Run`]);
        for (const line of out.split(/\r?\n/)) {
          const m = /^\s{4}(.+?)\s{4}REG_\w+\s{4}(.*)$/.exec(line);
          if (m) items.push({ id: `${hive}\u0000${m[1] ?? ""}`, name: m[1] ?? "", scope: hive === "HKCU" ? "User" : "All users", kind: "Run key", removable: hive === "HKCU", detail: m[2] ?? "" });
        }
      } catch { /* key missing */ }
    }
  } else {
    const dir = path.join(os.homedir(), ".config", "autostart");
    try {
      for (const name of await fs.readdir(dir)) if (name.endsWith(".desktop")) items.push({ id: path.join(dir, name), name: name.replace(/\.desktop$/, ""), scope: "User", kind: "Autostart entry", removable: true, path: path.join(dir, name) });
    } catch { /* folder missing */ }
  }
  return items;
}

export async function removeRunKey(id: unknown) {
  const [hive, name] = String(id).split("\u0000");
  if (hive !== "HKCU" || !name || name.length > 255) throw new Error("Only user startup entries can be removed.");
  await run("reg", ["delete", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", name, "/f"]);
}

