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

async function memoryPercent(): Promise<number> {
  const total = os.totalmem();
  try {
    if (process.platform === "darwin") {
      const out = await vmStat();
      const pageSize = Number(/page size of (\d+)/.exec(out)?.[1]);
      const pages = (label: string): number => Number(new RegExp(`${label}:\\s+(\\d+)`).exec(out)?.[1]);
      const used = (pages("Anonymous pages") - pages("Pages purgeable") + pages("Pages wired down") + pages("Pages occupied by compressor")) * pageSize;
      if (Number.isFinite(used) && used > 0) return (used / total) * 100;
    } else if (process.platform === "linux") {
      const available = Number(/MemAvailable:\s+(\d+)/.exec(await readFile("/proc/meminfo", "utf8"))?.[1]) * 1024;
      if (Number.isFinite(available) && available > 0) return ((total - available) / total) * 100;
    }
  } catch { /* fall back to the portable estimate */ }
  return ((total - os.freemem()) / total) * 100;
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
    const memory = await memoryPercent();
    let disk = history.at(-1)?.disk ?? 0;
    try { disk = await diskPercent(); } catch { /* keep previous reading */ }

    const point: SamplePoint = { t: Date.now(), cpu: round(cpu), memory: round(memory), disk: round(disk), load: Math.round((os.loadavg()[0] ?? 0) * 100) / 100 };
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

