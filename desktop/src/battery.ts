import { execFile } from "node:child_process";
import fs from "node:fs/promises";

function run(command: string, args: string[], timeout = 8000): Promise<string> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true, encoding: "utf8" }, (error, stdout) => resolve(error ? "" : stdout));
  });
}

const none: BatteryInfo = { present: false, percent: 0, state: "none", minutesRemaining: null, cycles: null, healthPct: null, tempC: null };
const num = (text: string, key: string): number | null => {
  const m = new RegExp(`"${key}" = (-?\\d+)`).exec(text);
  return m ? Number(m[1]) : null;
};

async function macInfo(): Promise<BatteryInfo> {
  const batt = await run("pmset", ["-g", "batt"]);
  const m = /(\d+)%;\s*([a-z ]+?);\s*(?:(\d+):(\d+) remaining|\(no estimate\)|\S.*)?\s*present: true/i.exec(batt) ?? /(\d+)%;\s*([a-z ]+)/i.exec(batt);
  if (!m || !/InternalBattery/.test(batt)) return none;
  const status = (m[2] ?? "").trim().toLowerCase();
  const remaining = /(\d+):(\d+) remaining/.exec(batt);
  const ioreg = await run("ioreg", ["-rn", "AppleSmartBattery", "-w0"]);
  const design = num(ioreg, "DesignCapacity");
  const rawMax = num(ioreg, "AppleRawMaxCapacity");
  const temp = num(ioreg, "Temperature");
  const state = status.startsWith("charging") ? "charging" : status.startsWith("discharging") ? "discharging" : status.includes("charged") ? "charged" : "plugged in";
  return {
    present: true,
    percent: Number(m[1]),
    state,
    minutesRemaining: remaining && state === "discharging" ? Number(remaining[1]) * 60 + Number(remaining[2]) : null,
    cycles: num(ioreg, "CycleCount"),
    healthPct: design && rawMax ? Math.min(100, Math.round((rawMax / design) * 100)) : null,
    tempC: temp !== null && temp > 0 ? Math.round(temp) / 100 : null
  };
}

async function windowsInfo(): Promise<BatteryInfo> {
  const out = await run("powershell.exe", ["-NoProfile", "-Command", "Get-CimInstance Win32_Battery | Select-Object EstimatedChargeRemaining,BatteryStatus,EstimatedRunTime | ConvertTo-Json -Compress"]);
  try {
    const parsed = JSON.parse(out) as { EstimatedChargeRemaining?: number; BatteryStatus?: number; EstimatedRunTime?: number } | { EstimatedChargeRemaining?: number; BatteryStatus?: number; EstimatedRunTime?: number }[];
    const b = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!b || typeof b.EstimatedChargeRemaining !== "number") return none;
    const charging = b.BatteryStatus === 2 || (b.BatteryStatus !== undefined && b.BatteryStatus >= 6 && b.BatteryStatus <= 9);
    const run2 = b.EstimatedRunTime ?? 0;
    return { ...none, present: true, percent: b.EstimatedChargeRemaining, state: charging ? "charging" : b.BatteryStatus === 3 ? "charged" : "discharging", minutesRemaining: !charging && run2 > 0 && run2 < 71582788 ? run2 : null };
  } catch { return none; }
}

async function linuxInfo(): Promise<BatteryInfo> {
  try {
    const names = (await fs.readdir("/sys/class/power_supply")).filter((n) => /^BAT/.test(n));
    const dir = names[0];
    if (!dir) return none;
    const read = async (file: string): Promise<string> => (await fs.readFile(`/sys/class/power_supply/${dir}/${file}`, "utf8").catch(() => "")).trim();
    const status = (await read("status")).toLowerCase();
    const full = Number(await read("energy_full")), design = Number(await read("energy_full_design")), cycles = Number(await read("cycle_count"));
    return { ...none, present: true, percent: Number(await read("capacity")), state: status === "charging" ? "charging" : status === "full" ? "charged" : status === "discharging" ? "discharging" : "plugged in", cycles: cycles > 0 ? cycles : null, healthPct: full && design ? Math.min(100, Math.round((full / design) * 100)) : null };
  } catch { return none; }
}

export function batteryInfo(): Promise<BatteryInfo> {
  return process.platform === "darwin" ? macInfo() : process.platform === "win32" ? windowsInfo() : linuxInfo();
}

export async function energyByApp(): Promise<{ name: string; score: number }[]> {
  if (process.platform !== "darwin") return [];
  const out = await run("top", ["-l", "2", "-n", "20", "-o", "power", "-stats", "pid,command,power"], 20000);
  const block = out.split(/^PID\s+COMMAND\s+POWER/m).pop() ?? "";
  const totals = new Map<string, number>();
  for (const line of block.split("\n")) {
    const m = /^\s*\d+\s+(.+?)\s+(\d+(?:\.\d+)?)\s*$/.exec(line);
    if (!m) continue;
    const name = (m[1] ?? "").replace(/ Helper.*$/i, "").replace(/\s*\((?:Renderer|GPU|Plugin)[^)]*$/i, "").trim();
    const score = Number(m[2]);
    if (!name || name === "top" || !(score > 0)) continue;
    totals.set(name, (totals.get(name) ?? 0) + score);
  }
  return [...totals.entries()].map(([name, score]) => ({ name, score })).sort((a, b) => b.score - a.score);
}
