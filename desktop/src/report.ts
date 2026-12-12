import type { Bucket, Store } from "./store";

export interface Digest {
  label: string;
  from: number;
  to: number;
  samples: number;
  lines: string[];
  table: string[];
  daily: { day: string; cpu: number; memory: number; cpuPeak: number; memoryPeak: number }[];
  series: { t: number; cpu: number; memory: number }[];
  usage: UsageDay[];
  apps: AppUsageRow[];
  totals: { rx: number; tx: number };
}

const avg = (values: number[]): number => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
const when = (t: number): string => new Date(t).toLocaleString("en-GB", { weekday: "short", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });

export function fmtBytes(value: number): string {
  if (value >= 2 ** 30) return `${(value / 2 ** 30).toFixed(2)} GB`;
  if (value >= 2 ** 20) return `${(value / 2 ** 20).toFixed(1)} MB`;
  return `${Math.round(value / 1024)} KB`;
}

function merge(rows: Bucket[], ms: number): Bucket[] {
  const offset = -new Date().getTimezoneOffset() * 60_000;
  const groups = new Map<number, Bucket[]>();
  for (const row of rows) {
    const key = Math.floor((row.t + offset) / ms) * ms - offset;
    const list = groups.get(key);
    if (list) list.push(row); else groups.set(key, [row]);
  }
  return [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([t, list]) => ({
    t,
    cpu: avg(list.map((r) => r.cpu)), cpuMax: Math.max(...list.map((r) => r.cpuMax)),
    memory: avg(list.map((r) => r.memory)), memoryMax: Math.max(...list.map((r) => r.memoryMax)),
    disk: avg(list.map((r) => r.disk)),
    netIn: avg(list.map((r) => r.netIn)), netOut: avg(list.map((r) => r.netOut))
  }));
}

export function buildDigest(store: Store, hours: number): Digest {
  const rangeMs = hours * 3600_000;
  const to = Date.now();
  const from = to - rangeMs;
  const fine = store.buckets(rangeMs, 30 * 60_000);
  const label = hours <= 24 ? "the last 24 hours" : `the last ${Math.round(hours / 24)} days`;
  const lines: string[] = [];
  const table: string[] = [];
  const rows = hours <= 24 ? fine : merge(fine, 3 * 3600_000);
  if (!fine.length) lines.push("No history has been recorded for this period yet.");
  else {
    const covered = Math.round((fine.at(-1)!.t + 1800_000 - fine[0]!.t) / 3600_000 * 10) / 10;
    lines.push(`History covers about ${covered} hours within ${label}.`);
    for (const [avgKey, maxKey, name] of [["cpu", "cpuMax", "CPU"], ["memory", "memoryMax", "Memory"]] as const) {
      const peakRow = fine.reduce((best, r) => (r[maxKey] > best[maxKey] ? r : best), fine[0]!);
      lines.push(`${name}: average ${avg(fine.map((r) => r[avgKey])).toFixed(0)}%, highest reading ${peakRow[maxKey].toFixed(0)}% at ${when(peakRow.t)}.`);
    }
    lines.push(`Disk: average ${avg(fine.map((r) => r.disk)).toFixed(0)}% used.`);
    const busy = [...fine].sort((a, b) => b.cpu - a.cpu).slice(0, 3);
    lines.push(`Busiest 30-minute periods for CPU: ${busy.map((r) => `${when(r.t)} (average ${r.cpu.toFixed(0)}%, peak ${r.cpuMax.toFixed(0)}%)`).join("; ")}.`);
    for (const r of rows) table.push(`${when(r.t)} | CPU ${r.cpu.toFixed(0)}% (peak ${r.cpuMax.toFixed(0)}%) | Memory ${r.memory.toFixed(0)}% | Disk ${r.disk.toFixed(0)}% | Network in ${fmtBytes(r.netIn)}/s out ${fmtBytes(r.netOut)}/s`);
  }
  const byDay = new Map<string, Bucket[]>();
  for (const r of fine) {
    const day = new Date(r.t).toLocaleDateString("en-CA");
    const list = byDay.get(day);
    if (list) list.push(r); else byDay.set(day, [r]);
  }
  const daily = [...byDay.entries()].sort().map(([day, list]) => ({
    day,
    cpu: avg(list.map((r) => r.cpu)),
    memory: avg(list.map((r) => r.memory)),
    cpuPeak: Math.max(...list.map((r) => r.cpuMax)),
    memoryPeak: Math.max(...list.map((r) => r.memoryMax))
  }));
  const sinceDay = new Date(from).toLocaleDateString("en-CA");
  const usage = store.usageDays(Math.ceil(hours / 24) + 1).days.filter((d) => d.day >= sinceDay);
  const totals = usage.reduce((acc, d) => ({ rx: acc.rx + d.rx, tx: acc.tx + d.tx }), { rx: 0, tx: 0 });
  if (usage.length) lines.push(`Data used in this period: ${fmtBytes(totals.rx)} downloaded, ${fmtBytes(totals.tx)} uploaded.`);
  const apps = store.appUsage(sinceDay).sort((a, b) => b.rx + b.tx - (a.rx + a.tx)).slice(0, 8);
  if (apps.length) lines.push(`Apps using the most data: ${apps.slice(0, 5).map((a) => `${a.name} ${fmtBytes(a.rx + a.tx)}`).join(", ")}.`);
  return { label, from, to, samples: fine.length, lines, table, daily, series: fine.map((r) => ({ t: r.t, cpu: r.cpuMax, memory: r.memory })), usage, apps, totals };
}

export function digestText(digest: Digest): string {
  return [
    `Local time now: ${when(Date.now())}`,
    ...digest.lines,
    digest.table.length ? `Timeline (local time, averages):\n${digest.table.join("\n")}` : ""
  ].filter(Boolean).join("\n");
}

export const ASK_SYSTEM = "You answer questions about one computer using only the recorded history provided. Times are local. Quote the real numbers and times from the data. If the data does not contain the answer, say so plainly. Do not guess causes you cannot see in the data, and do not mention being an AI. Keep the answer under 120 words.";

export function answerWithoutModel(digest: Digest): string {
  return ["No local AI model is selected, so here is what the recorded history shows:", "", ...digest.lines.map((l) => `• ${l}`)].join("\n");
}

const esc = (value: string): string => value.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);

function chart(series: { t: number; cpu: number; memory: number }[]): string {
  if (series.length < 2) return "<p class=note>Not enough history to draw a chart yet.</p>";
  const w = 720, h = 140, t0 = series[0]!.t, t1 = series.at(-1)!.t || t0 + 1;
  const line = (key: "cpu" | "memory", color: string): string => `<polyline fill="none" stroke="${color}" stroke-width="1.6" points="${series.map((p) => `${(((p.t - t0) / Math.max(1, t1 - t0)) * w).toFixed(1)},${(h - (Math.min(100, p[key]) / 100) * h).toFixed(1)}`).join(" ")}"/>`;
  const grid = [0, 25, 50, 75, 100].map((v) => `<line x1="0" x2="${w}" y1="${h - (v / 100) * h}" y2="${h - (v / 100) * h}" stroke="#e2e8e4" stroke-width="1"/><text x="${w + 4}" y="${h - (v / 100) * h + 3}" font-size="9" fill="#7a867f">${v}%</text>`).join("");
  return `<svg viewBox="0 -8 ${w + 30} ${h + 16}" width="100%" role="img" aria-label="CPU and memory over time">${grid}${line("memory", "#2563eb")}${line("cpu", "#16a34a")}</svg><p class=legend><span class=dot style="background:#16a34a"></span> CPU <span class=dot style="background:#2563eb"></span> Memory</p>`;
}

export interface ReportInput {
  digest: Digest;
  hostLine: string;
  summary: string;
  summarySource: string;
  warnings: string[];
  topApps: string[];
}

export function buildReportHtml(input: ReportInput): string {
  const { digest } = input;
  const dailyRows = digest.daily.map((d) => `<tr><td>${esc(d.day)}</td><td>${d.cpu.toFixed(0)}%</td><td>${d.cpuPeak.toFixed(0)}%</td><td>${d.memory.toFixed(0)}%</td><td>${d.memoryPeak.toFixed(0)}%</td></tr>`).join("");
  const usageRows = digest.usage.map((d) => `<tr><td>${esc(d.day)}</td><td>${fmtBytes(d.rx)}</td><td>${fmtBytes(d.tx)}</td></tr>`).join("");
  const appRows = digest.apps.map((a) => `<tr><td>${esc(a.name)}</td><td>${fmtBytes(a.rx)}</td><td>${fmtBytes(a.tx)}</td></tr>`).join("");
  const list = (items: string[]): string => (items.length ? `<ul>${items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>` : "<p class=note>Nothing to report.</p>");
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><title>PulseOps report</title><style>
body{font:12.5px/1.55 -apple-system,"Segoe UI",Roboto,sans-serif;color:#17211b;margin:0}
header{border-bottom:3px solid #16a34a;padding-bottom:12px;margin-bottom:18px}
h1{font-size:24px;margin:0 0 2px;letter-spacing:-.02em}h2{font-size:14px;margin:22px 0 8px;color:#15803d;text-transform:uppercase;letter-spacing:.06em}
.sub{color:#5b6760;margin:0}.note{color:#7a867f}.summary{white-space:pre-wrap;background:#f1f8f3;border-left:3px solid #16a34a;padding:10px 14px;border-radius:4px}
table{border-collapse:collapse;width:100%;margin:4px 0}th,td{text-align:left;padding:5px 8px;border-bottom:1px solid #e2e8e4}th{font-size:11px;color:#5b6760;text-transform:uppercase;letter-spacing:.05em}
ul{margin:4px 0;padding-left:18px}.legend{font-size:11px;color:#5b6760;margin:2px 0}.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin:0 3px 0 8px}
section{break-inside:avoid}footer{margin-top:26px;color:#7a867f;font-size:11px;border-top:1px solid #e2e8e4;padding-top:8px}
</style></head><body>
<header><h1>Computer health report</h1><p class="sub">${esc(input.hostLine)}<br>Covers ${esc(digest.label)}, generated ${esc(when(digest.to))}</p></header>
<section><h2>Summary</h2><div class="summary">${esc(input.summary)}</div><p class="note">${esc(input.summarySource)}</p></section>
<section><h2>Highlights</h2>${list(digest.lines)}</section>
<section><h2>CPU and memory over time</h2>${chart(digest.series)}</section>
<section><h2>By day</h2>${dailyRows ? `<table><tr><th>Day</th><th>CPU avg</th><th>CPU peak</th><th>Memory avg</th><th>Memory peak</th></tr>${dailyRows}</table>` : "<p class=note>No daily data yet.</p>"}</section>
<section><h2>Data usage</h2>${usageRows ? `<table><tr><th>Day</th><th>Downloaded</th><th>Uploaded</th></tr>${usageRows}</table>` : "<p class=note>No data usage recorded for this period.</p>"}${appRows ? `<h2>Apps using the most data</h2><table><tr><th>App</th><th>Downloaded</th><th>Uploaded</th></tr>${appRows}</table>` : ""}</section>
<section><h2>Using the most right now</h2>${list(input.topApps)}</section>
<section><h2>Health and security</h2>${list(input.warnings.length ? input.warnings : ["All checks passed."])}</section>
<footer>Generated locally by PulseOps. Nothing in this report left your computer.</footer>
</body></html>`;
}
