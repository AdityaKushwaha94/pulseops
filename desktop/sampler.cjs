const os = require("node:os");
const { statfs } = require("node:fs/promises");

const HISTORY_LIMIT = 900;
const ALERT_LIMIT = 50;
const BREACH_SAMPLES = 3;
const METRICS = ["cpu", "memory", "disk"];
const defaultThresholds = Object.freeze({ cpu: 90, memory: 90, disk: 90 });

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const { times } of os.cpus()) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

async function diskPercent() {
  const target = process.platform === "win32" ? `${process.env.SystemDrive || "C:"}\\` : os.homedir();
  const stats = await statfs(target);
  if (!stats.blocks) return 0;
  return ((stats.blocks - stats.bavail) / stats.blocks) * 100;
}

function round(value) {
  return Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;
}

function sanitizeThresholds(value) {
  if (!value || typeof value !== "object") throw new Error("Thresholds are invalid.");
  const result = {};
  for (const key of METRICS) {
    const number = Number(value[key]);
    if (!Number.isInteger(number) || number < 1 || number > 100) {
      throw new Error("Each threshold must be a whole number from 1 to 100.");
    }
    result[key] = number;
  }
  return result;
}

function createSampler({ thresholds = defaultThresholds, onSample, onAlert } = {}) {
  let current = { ...defaultThresholds, ...thresholds };
  let last = cpuTimes();
  let timer;
  let nextAlertId = 1;
  const history = [];
  const alerts = [];
  const streak = { cpu: 0, memory: 0, disk: 0 };
  const open = {};

  async function sample() {
    const now = cpuTimes();
    const totalDelta = now.total - last.total;
    const cpu = totalDelta > 0 ? (1 - (now.idle - last.idle) / totalDelta) * 100 : 0;
    last = now;
    const totalMemory = os.totalmem();
    const memory = ((totalMemory - os.freemem()) / totalMemory) * 100;
    let disk = history.length ? history[history.length - 1].disk : 0;
    try { disk = await diskPercent(); } catch { /* keep previous reading */ }

    const point = { t: Date.now(), cpu: round(cpu), memory: round(memory), disk: round(disk), load: Math.round(os.loadavg()[0] * 100) / 100 };
    history.push(point);
    if (history.length > HISTORY_LIMIT) history.shift();

    for (const metric of METRICS) {
      if (point[metric] > current[metric]) {
        streak[metric] += 1;
        if (streak[metric] >= BREACH_SAMPLES && !open[metric]) {
          const alert = { id: nextAlertId++, metric, threshold: current[metric], peak: point[metric], openedAt: point.t, resolvedAt: null };
          open[metric] = alert;
          alerts.unshift(alert);
          if (alerts.length > ALERT_LIMIT) alerts.pop();
          onAlert?.(alert);
        } else if (open[metric]) {
          open[metric].peak = Math.max(open[metric].peak, point[metric]);
        }
      } else {
        streak[metric] = 0;
        if (open[metric]) {
          open[metric].resolvedAt = point.t;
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
    setThresholds(value) { current = sanitizeThresholds(value); return { ...current }; },
    snapshot() {
      return {
        host: { name: os.hostname(), platform: process.platform, arch: os.arch(), cpus: os.cpus().length, memoryBytes: os.totalmem(), uptime: os.uptime() },
        thresholds: { ...current },
        history: history.slice(),
        alerts: alerts.slice()
      };
    }
  };
}

module.exports = { createSampler, sanitizeThresholds, defaultThresholds };
