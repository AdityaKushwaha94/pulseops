import os from "node:os";
import { statfs, readFile } from "node:fs/promises";
import { execFile } from "node:child_process";

type Metric = "cpu" | "memory" | "disk";
const HISTORY_LIMIT = 900;
const ALERT_LIMIT = 50;
const BREACH_SAMPLES = 3;
const METRICS: Metric[] = ["cpu", "memory", "disk"];
export const defaultThresholds: Readonly<Thresholds> = Object.freeze({ cpu: 90, memory: 90, disk: 90 });

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const { times } of os.cpus()) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

async function diskPercent(): Promise<number> {
  const target = process.platform === "win32" ? `${process.env.SystemDrive || "C:"}\\` : os.homedir();
  const stats = await statfs(target);
  if (!stats.blocks) return 0;
  return ((stats.blocks - stats.bavail) / stats.blocks) * 100;
}

function vmStat(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("vm_stat", { timeout: 3000, encoding: "utf8" }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

async function memoryInfo(): Promise<{ percent: number; parts?: MemoryParts }> {
  const total = os.totalmem();
  try {
    if (process.platform === "darwin") {
      const out = await vmStat();
      const pageSize = Number(/page size of (\d+)/.exec(out)?.[1]);
      const pages = (label: string): number => Number(new RegExp(`${label}:\\s+(\\d+)`).exec(out)?.[1]);
      const app = (pages("Anonymous pages") - pages("Pages purgeable")) * pageSize;
      const wired = pages("Pages wired down") * pageSize;
      const compressed = pages("Pages occupied by compressor") * pageSize;
      const cached = (pages("File-backed pages") + pages("Pages purgeable")) * pageSize;
      const used = app + wired + compressed;
      if (Number.isFinite(used) && used > 0) {
        const g = (bytes: number): number => Math.round((bytes / 2 ** 30) * 100) / 100;
        const free = Math.max(0, total - used - cached);
        return { percent: (used / total) * 100, parts: { app: g(app), wired: g(wired), compressed: g(compressed), cached: g(cached), free: g(free) } };
      }
    } else if (process.platform === "linux") {
      const available = Number(/MemAvailable:\s+(\d+)/.exec(await readFile("/proc/meminfo", "utf8"))?.[1]) * 1024;
      if (Number.isFinite(available) && available > 0) return { percent: ((total - available) / total) * 100 };
    }
  } catch { /* fall back to the portable estimate */ }
  return { percent: ((total - os.freemem()) / total) * 100 };
}

async function networkBytes(): Promise<{ rx: number; tx: number } | null> {
  const text = (command: string, args: string[]): Promise<string> => new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 3000, encoding: "utf8", windowsHide: true }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
  try {
    if (process.platform === "darwin") {
      const seen = new Set<string>();
      let rx = 0;
      let tx = 0;
      for (const line of (await text("netstat", ["-ib"])).split("\n")) {
        const cols = line.trim().split(/\s+/);
        const name = cols[0] ?? "";
        if (!/^en\d+$/.test(name) || !(cols[2] ?? "").startsWith("<Link#") || seen.has(name) || cols.length < 8) continue;
        seen.add(name);
        rx += Number(cols[cols.length - 5]);
        tx += Number(cols[cols.length - 2]);
      }
      return { rx, tx };
    }
    if (process.platform === "linux") {
      let rx = 0;
      let tx = 0;
      for (const line of (await readFile("/proc/net/dev", "utf8")).split("\n").slice(2)) {
        const [name, rest] = line.split(":");
        if (!rest || name?.trim() === "lo") continue;
        const f = rest.trim().split(/\s+/);
        rx += Number(f[0]);
        tx += Number(f[8]);
      }
      return { rx, tx };
    }
    if (process.platform === "win32") {
      const m = /Bytes\s+(\d+)\s+(\d+)/.exec(await text("netstat", ["-e"]));
      return m ? { rx: Number(m[1]), tx: Number(m[2]) } : null;
    }
  } catch { /* not available */ }
  return null;
}

function round(value: number): number {
  return Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;
}

export function sanitizeThresholds(value: unknown): Thresholds {
  if (!value || typeof value !== "object") throw new Error("Thresholds are invalid.");
  const input = value as Record<string, unknown>;
  const result = {} as Thresholds;
  for (const key of METRICS) {
    const number = Number(input[key]);
    if (!Number.isInteger(number) || number < 1 || number > 100) {
      throw new Error("Each threshold must be a whole number from 1 to 100.");
    }
    result[key] = number;
  }
  return result;
}

interface SamplerOptions { thresholds?: Thresholds; onSample?: (point: SamplePoint, alerts: AlertRecord[]) => void; onAlert?: (alert: AlertRecord) => void }

export function createSampler({ thresholds = defaultThresholds, onSample, onAlert }: SamplerOptions = {}) {
  let current: Thresholds = { ...defaultThresholds, ...thresholds };
  let last = cpuTimes();
  let lastCores = os.cpus().map((c) => ({ idle: c.times.idle, total: c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq }));
  let lastNet: { rx: number; tx: number; t: number } | null = null;
  let timer: NodeJS.Timeout | undefined;
  let nextAlertId = 1;
  const history: SamplePoint[] = [];
  const alerts: AlertRecord[] = [];
  const streak: Record<Metric, number> = { cpu: 0, memory: 0, disk: 0 };
  const open: Partial<Record<Metric, AlertRecord>> = {};

  async function sample(): Promise<SamplePoint> {
    const now = cpuTimes();
    const totalDelta = now.total - last.total;
    const cpu = totalDelta > 0 ? (1 - (now.idle - last.idle) / totalDelta) * 100 : 0;
    last = now;
    const info = await memoryInfo();
    const memory = info.percent;
    const coreNow = os.cpus().map((c) => ({ idle: c.times.idle, total: c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq }));
    const cores = coreNow.map((c, i) => { const p = lastCores[i]; const d = p ? c.total - p.total : 0; return d > 0 ? round((1 - (c.idle - (p?.idle ?? 0)) / d) * 100) : 0; });
    lastCores = coreNow;
    const net = await networkBytes();
    const nowMs = Date.now();
    let netIn = 0;
    let netOut = 0;
    let netInBytes = 0;
    let netOutBytes = 0;
    if (net && lastNet && nowMs > lastNet.t) {
      const seconds = (nowMs - lastNet.t) / 1000;
      netInBytes = Math.max(0, net.rx - lastNet.rx);
      netOutBytes = Math.max(0, net.tx - lastNet.tx);
      netIn = netInBytes / seconds;
      netOut = netOutBytes / seconds;
    }
    if (net) lastNet = { ...net, t: nowMs };
    let disk = history.at(-1)?.disk ?? 0;
    try { disk = await diskPercent(); } catch { /* keep previous reading */ }

    const point: SamplePoint = { t: Date.now(), netIn: Math.round(netIn), netOut: Math.round(netOut), netInBytes, netOutBytes, cores, ...(info.parts ? { mem: info.parts } : {}), cpu: round(cpu), memory: round(memory), disk: round(disk), load: Math.round((os.loadavg()[0] ?? 0) * 100) / 100 };
    history.push(point);
    if (history.length > HISTORY_LIMIT) history.shift();

    for (const metric of METRICS) {
      if (point[metric] > current[metric]) {
        streak[metric] += 1;
        if (streak[metric] >= BREACH_SAMPLES && !open[metric]) {
          const alert: AlertRecord = { id: nextAlertId++, metric, threshold: current[metric], peak: point[metric], openedAt: point.t, resolvedAt: null };
          open[metric] = alert;
          alerts.unshift(alert);
          if (alerts.length > ALERT_LIMIT) alerts.pop();
          onAlert?.(alert);
        } else if (open[metric]) {
          open[metric]!.peak = Math.max(open[metric]!.peak, point[metric]);
        }
      } else {
        streak[metric] = 0;
        if (open[metric]) {
          open[metric]!.resolvedAt = point.t;
          delete open[metric];
        }
      }
    }
    onSample?.(point, alerts);
    return point;
  }

  return {
    start(intervalMs = 2000) {
      if (timer) return;
      timer = setInterval(() => { void sample(); }, intervalMs);
      timer.unref?.();
      void sample();
    },
    stop() { clearInterval(timer); timer = undefined; },
    sample,
    setThresholds(value: unknown) { current = sanitizeThresholds(value); return { ...current }; },
    snapshot(): LocalSnapshot {
      return {
        host: { name: os.hostname(), platform: process.platform, arch: os.arch(), cpus: os.cpus().length, memoryBytes: os.totalmem(), uptime: os.uptime() },
        thresholds: { ...current },
        history: history.slice(),
        alerts: alerts.slice()
      };
    }
  };
}

