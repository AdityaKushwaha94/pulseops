import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";

const win = process.platform === "win32";
const mac = process.platform === "darwin";

function run(command: string, args: string[], timeout = 15000): Promise<{ out: string; code: number }> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true, encoding: "utf8" }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1) : 0;
      resolve({ out: `${stdout}${error && !stdout ? stderr : ""}`, code });
    });
  });
}

const isLoopback = (host: string): boolean => host === "127.0.0.1" || host === "[::1]" || host === "::1" || host === "localhost" || host.startsWith("127.");

function parseHostPort(value: string): { host: string; port: number } | null {
  const i = value.lastIndexOf(":");
  if (i < 0) return null;
  const port = Number(value.slice(i + 1));
  return Number.isInteger(port) ? { host: value.slice(0, i), port } : null;
}

async function listeningPorts(): Promise<{ ports: OpenPort[]; note: string }> {
  const rows = new Map<string, OpenPort>();
  const add = (processName: string, pid: number, host: string, port: number): void => {
    const exposed = !isLoopback(host);
    rows.set(`${pid}:${host}:${port}`, { process: processName || "Unknown", pid, port, address: host === "*" || host === "0.0.0.0" || host === "[::]" || host === "::" ? "all networks" : host, exposed });
  };
  if (win) {
    const [net, tasks] = await Promise.all([run("netstat", ["-ano", "-p", "tcp"]), run("tasklist", ["/FO", "CSV", "/NH"])]);
    const names = new Map<number, string>();
    for (const line of tasks.out.split(/\r?\n/)) { const m = /^"([^"]+)","(\d+)"/.exec(line); if (m) names.set(Number(m[2]), m[1] ?? ""); }
    for (const line of net.out.split(/\r?\n/)) {
      const m = /^\s*TCP\s+(\S+)\s+\S+\s+LISTENING\s+(\d+)/i.exec(line);
      const hp = m ? parseHostPort(m[1] ?? "") : null;
      if (m && hp) add(names.get(Number(m[2])) ?? "", Number(m[2]), hp.host, hp.port);
    }
    return { ports: [...rows.values()], note: "" };
  }
  const { out } = await run("lsof", ["-iTCP", "-sTCP:LISTEN", "-nP", "-F", "pcn"]);
  let pid = 0, name = "";
  for (const line of out.split("\n")) {
    const tag = line[0], value = line.slice(1);
    if (tag === "p") pid = Number(value);
    else if (tag === "c") name = value.replace(/\\x20/g, " ");
    else if (tag === "n") { const hp = parseHostPort(value); if (hp) add(name, pid, hp.host, hp.port); }
  }
  return { ports: [...rows.values()], note: "Shows programs running as you. Programs run by the system need administrator access to list." };
}

async function plistProgram(file: string): Promise<{ label: string; program: string } | null> {
  const { out, code } = await run("plutil", ["-convert", "json", "-o", "-", file], 5000);
  if (code !== 0) return null;
  try {
    const data = JSON.parse(out) as { Label?: string; Program?: string; ProgramArguments?: string[] };
    const program = data.Program ?? data.ProgramArguments?.[0] ?? "";
    return { label: data.Label ?? path.basename(file, ".plist"), program };
  } catch { return null; }
}

async function checkAgent(file: string, scope: string): Promise<BackgroundItem | null> {
  const parsed = await plistProgram(file);
  if (!parsed || !parsed.program) return null;
  const { label, program } = parsed;
  const base = { label, path: file, program, scope };
  try { await fs.access(program); } catch { return { ...base, level: "warn", issue: "Points to a program that no longer exists. Safe to remove." }; }
  const home = os.homedir();
  if (/^\/(private\/)?tmp\//.test(program) || program.startsWith(path.join(home, "Downloads") + path.sep) || program.startsWith(path.join(home, "Library", "Caches") + path.sep)) {
    return { ...base, level: "warn", issue: "Runs from a temporary or download folder, which legitimate software rarely does." };
  }
  if (program.startsWith("/System/") || program.startsWith("/usr/") || program.startsWith("/bin/") || program.startsWith("/sbin/")) return null;
  const signed = await run("codesign", ["--verify", "--strict", program], 10000);
  if (signed.code !== 0 && /not signed|invalid|modified|sealed|a resource/i.test(signed.out) && !/permission denied|not permitted/i.test(signed.out)) return { ...base, level: "info", issue: "Not signed by a developer, or changed since it was signed." };
  return null;
}

async function backgroundItems(): Promise<{ items: BackgroundItem[]; scanned: number; supported: boolean }> {
  if (!mac) return { items: [], scanned: 0, supported: false };
  const dirs: [string, string][] = [[path.join(os.homedir(), "Library", "LaunchAgents"), "Your account"], ["/Library/LaunchAgents", "All users"], ["/Library/LaunchDaemons", "System-wide"]];
  const files: [string, string][] = [];
  for (const [dir, scope] of dirs) {
    try { for (const name of await fs.readdir(dir)) if (name.endsWith(".plist")) files.push([path.join(dir, name), scope]); } catch { /* folder missing */ }
  }
  const items: BackgroundItem[] = [];
  for (let i = 0; i < files.length; i += 8) {
    const batch = await Promise.all(files.slice(i, i + 8).map(([file, scope]) => checkAgent(file, scope)));
    for (const item of batch) if (item) items.push(item);
  }
  items.sort((a, b) => (a.level === b.level ? a.label.localeCompare(b.label) : a.level === "warn" ? -1 : 1));
  return { items, scanned: files.length, supported: true };
}

export async function securityReview(): Promise<OpMap["securityReview"]["result"]> {
  const [{ ports, note }, background] = await Promise.all([listeningPorts(), backgroundItems()]);
  ports.sort((a, b) => Number(b.exposed) - Number(a.exposed) || a.port - b.port);
  return { ports, portsNote: note, background: background.items, scanned: background.scanned, backgroundSupported: background.supported };
}
