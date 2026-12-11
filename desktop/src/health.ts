import fs from "node:fs/promises";
import os from "node:os";
import { execFile } from "node:child_process";

const win = process.platform === "win32";
const mac = process.platform === "darwin";

function run(command: string, args: string[], timeout = 12000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error && !stdout && !stderr) reject(error);
      else resolve(`${stdout}${stderr}`);
    });
  });
}

type Status = HealthCheck["status"];
const check = (id: string, label: string, status: Status, detail: string, canOpenSettings = false): HealthCheck => ({ id, label, status, detail, canOpenSettings });

async function attempt(id: string, label: string, canOpenSettings: boolean, fn: () => Promise<[Status, string]>): Promise<HealthCheck> {
  try {
    const [status, detail] = await fn();
    return check(id, label, status, detail, canOpenSettings);
  } catch {
    return check(id, label, "unknown", "Could not be read without administrator access.", canOpenSettings);
  }
}

export const settingsLinks: Record<string, string> = mac
  ? {
      firewall: "x-apple.systempreferences:com.apple.preference.security?Firewall",
      encryption: "x-apple.systempreferences:com.apple.preference.security?FDE",
      updates: "x-apple.systempreferences:com.apple.Software-Update-Settings.extension",
      battery: "x-apple.systempreferences:com.apple.preference.battery"
    }
  : win
    ? { firewall: "windowsdefender://network", encryption: "ms-settings:deviceencryption", updates: "ms-settings:windowsupdate", defender: "windowsdefender://threat", battery: "ms-settings:batterysaver" }
    : {};

async function diskUsed(): Promise<number> {
  const stats = await fs.statfs(win ? `${process.env["SystemDrive"] ?? "C:"}\\` : os.homedir());
  return ((stats.blocks - stats.bavail) / stats.blocks) * 100;
}

async function sharedChecks(): Promise<HealthCheck[]> {
  const days = os.uptime() / 86400;
  const used = await diskUsed().catch(() => -1);
  return [
    check("uptime", "Time since restart", days > 30 ? "warn" : "ok", `${days.toFixed(1)} days${days > 30 ? ". A restart applies pending updates." : ""}`),
    used < 0 ? check("diskspace", "Free disk space", "unknown", "Could not be read.") : check("diskspace", "Free disk space", used > 90 ? "warn" : "ok", `${used.toFixed(0)}% used${used > 90 ? ". Low space slows the system." : ""}`)
  ];
}

async function macChecks(): Promise<HealthCheck[]> {
  return Promise.all([
    attempt("firewall", "Firewall", true, async () => {
      const out = await run("/usr/libexec/ApplicationFirewall/socketfilterfw", ["--getglobalstate"]);
      return /enabled/i.test(out) && !/disabled/i.test(out) ? ["ok", "On"] : ["warn", "Off. Incoming connections are not filtered."];
    }),
    attempt("encryption", "Disk encryption (FileVault)", true, async () => {
      const out = await run("fdesetup", ["status"]);
      return /is On/i.test(out) ? ["ok", "On"] : ["warn", "Off. Anyone with the disk can read your files."];
    }),
    attempt("gatekeeper", "Gatekeeper (app signature checks)", false, async () => {
      const out = await run("spctl", ["--status"]);
      return /enabled/i.test(out) ? ["ok", "On"] : ["warn", "Off. Unsigned apps can run without a prompt."];
    }),
    attempt("sip", "System Integrity Protection", false, async () => {
      const out = await run("csrutil", ["status"]);
      return /enabled/i.test(out) ? ["ok", "On"] : ["warn", "Off. System files are not protected."];
    }),
    attempt("smart", "Disk health (SMART)", false, async () => {
      const out = await run("diskutil", ["info", "/"]);
      const match = /SMART Status:\s*(.+)/.exec(out);
      const value = match?.[1]?.trim() ?? "";
      if (/verified/i.test(value)) return ["ok", "Verified"];
      if (/fail/i.test(value)) return ["warn", "The disk reports a failing status. Back up now."];
      return ["unknown", value || "Not reported for this disk."];
    }),
    attempt("battery", "Battery", true, async () => {
      const out = await run("pmset", ["-g", "batt"]);
      const match = /(\d+)%;\s*([^;]+);/.exec(out);
      if (!match) return ["unknown", "No battery found."];
      let health = "";
      try {
        const power = await run("system_profiler", ["SPPowerDataType"], 20000);
        const condition = /Condition:\s*(.+)/.exec(power)?.[1]?.trim();
        const cycles = /Cycle Count:\s*(\d+)/.exec(power)?.[1];
        health = [condition ? `condition ${condition}` : "", cycles ? `${cycles} cycles` : ""].filter(Boolean).join(", ");
      } catch { /* optional detail */ }
      const status: Status = /service|replace|poor/i.test(health) ? "warn" : "ok";
      return [status, `${match[1]}%, ${match[2]?.trim() ?? ""}${health ? ` (${health})` : ""}`];
    }),
    attempt("thermal", "Thermal pressure", false, async () => {
      const out = await run("pmset", ["-g", "therm"]);
      return /No thermal warning level has been recorded/i.test(out) ? ["ok", "No throttling recorded"] : ["warn", out.split("\n").find((l) => /warning|limit/i.test(l))?.trim() ?? "The system has reported thermal limits."];
    })
  ]);
}

async function winChecks(): Promise<HealthCheck[]> {
  const ps = (script: string): Promise<string> => run("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], 25000);
  return Promise.all([
    attempt("firewall", "Windows Firewall", true, async () => {
      const out = await run("netsh", ["advfirewall", "show", "allprofiles", "state"]);
      const states = [...out.matchAll(/State\s+(\w+)/gi)].map((m) => (m[1] ?? "").toUpperCase());
      return states.length && states.every((s) => s === "ON") ? ["ok", "On for all profiles"] : ["warn", "Off for at least one profile."];
    }),
    attempt("defender", "Microsoft Defender real-time protection", true, async () => {
      const out = (await ps("(Get-MpComputerStatus).RealTimeProtectionEnabled")).trim();
      return out === "True" ? ["ok", "On"] : out === "False" ? ["warn", "Off"] : ["unknown", "Another antivirus may be managing protection."];
    }),
    attempt("encryption", "Drive encryption", true, async () => {
      const out = await ps("(Get-BitLockerVolume -MountPoint $env:SystemDrive).ProtectionStatus");
      return /On|1/.test(out.trim()) ? ["ok", "BitLocker is on"] : ["warn", "BitLocker is off for the system drive."];
    }),
    attempt("smart", "Disk health", false, async () => {
      const out = (await ps("(Get-PhysicalDisk | Select-Object -ExpandProperty HealthStatus) -join ','")).trim();
      return /Healthy/i.test(out) && !/Warning|Unhealthy/i.test(out) ? ["ok", out] : out ? ["warn", out] : ["unknown", "Not reported."];
    }),
    attempt("battery", "Battery", true, async () => {
      const out = (await ps("$b=Get-CimInstance Win32_Battery; if($b){\"$($b.EstimatedChargeRemaining)%\"}")).trim();
      return out ? ["ok", out] : ["unknown", "No battery found."];
    })
  ]);
}

async function linuxChecks(): Promise<HealthCheck[]> {
  const out: HealthCheck[] = [];
  try {
    const capacity = (await fs.readFile("/sys/class/power_supply/BAT0/capacity", "utf8")).trim();
    const status = (await fs.readFile("/sys/class/power_supply/BAT0/status", "utf8")).trim();
    out.push(check("battery", "Battery", "ok", `${capacity}%, ${status.toLowerCase()}`));
  } catch { out.push(check("battery", "Battery", "unknown", "No battery found.")); }
  out.push(check("firewall", "Firewall", "unknown", "Reading it needs administrator access."));
  out.push(check("smart", "Disk health (SMART)", "unknown", "Reading it needs administrator access."));
  return out;
}

export async function healthReport(): Promise<OpMap["health"]["result"]> {
  const [specific, shared] = await Promise.all([mac ? macChecks() : win ? winChecks() : linuxChecks(), sharedChecks()]);
  return { platform: process.platform, checks: [...specific, ...shared] };
}

export async function checkUpdates(): Promise<OpMap["checkUpdates"]["result"]> {
  if (mac) {
    const out = await run("softwareupdate", ["-l"], 60000);
    const updates = out.split("\n").filter((line) => /^\s*\*\s*Label:/.test(line)).map((line) => line.replace(/^\s*\*\s*Label:\s*/, "").trim());
    return { supported: true, updates, note: updates.length ? "" : "macOS reports no updates available." };
  }
  if (win) return { supported: false, updates: [], note: "Windows Update is managed from Settings." };
  return { supported: false, updates: [], note: "Use your distribution's package manager." };
}
