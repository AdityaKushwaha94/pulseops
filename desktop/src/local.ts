(() => {
const api = window.pulseOpsDesktop;
const $ = <T extends HTMLElement = HTMLElement>(selector: string): T => {
  const node = document.querySelector<T>(selector);
  if (!node) throw new Error(`Missing ${selector}`);
  return node;
};
const SVG_NS = "http://www.w3.org/2000/svg";
type MetricKey = "cpu" | "memory" | "disk";
const metricKeys: MetricKey[] = ["cpu", "memory", "disk"];
const labels: Record<MetricKey, string> = { cpu: "CPU", memory: "Memory", disk: "Disk" };
if (navigator.userAgent.includes("Mac")) document.body.classList.add("mac");
$("#palette-kbd").textContent = navigator.userAgent.includes("Mac") ? "⌘K" : "Ctrl K";

let baselineData: OpMap["baseline"]["result"] | null = null;
let chartPoints: SamplePoint[] | null = null;
let rangeLabel = "Live";
let rangeMs = 0;
let state: LocalSnapshot = { host: null as unknown as LocalSnapshot["host"], thresholds: { cpu: 90, memory: 90, disk: 90 }, history: [], alerts: [] };

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}, className?: string): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  if (className) node.setAttribute("class", className);
  return node;
}

function spark(values: number[]): SVGSVGElement {
  const w = 120, h = 34;
  const root = svg("svg", { viewBox: `0 0 ${w} ${h}`, preserveAspectRatio: "none" }, "spark");
  if (values.length > 1) {
    const step = w / (values.length - 1);
    const pts = values.map((v, i) => `${(i * step).toFixed(1)},${(h - 3 - (Math.min(100, v) / 100) * (h - 6)).toFixed(1)}`);
    root.append(svg("path", { d: `M0,${h} L${pts.join(" L")} L${w},${h} Z` }, "spark-area"), svg("polyline", { points: pts.join(" ") }, "spark-line"));
  }
  return root;
}

function renderStats(): void {
  const stats = $("#stats");
  const latest = state.history.at(-1);
  stats.replaceChildren();
  for (const key of metricKeys) {
    const value = latest ? latest[key] : null;
    const limit = state.thresholds[key];
    const hot = value !== null && value > limit;
    const card = el("article", `stat ${hot ? "hot" : ""}`);
    const top = el("div", "stat-top");
    top.append(el("span", "stat-label", labels[key]), el("span", `chip ${hot ? "warn" : value !== null && value > limit * 0.8 ? "amber" : ""}`, hot ? "High" : value !== null && value > limit * 0.8 ? "Busy" : "Normal"));
    const big = el("div", "stat-value", value === null ? "—" : value.toFixed(1));
    if (value !== null) big.append(el("small", "", "%"));
    card.append(top, big, spark(state.history.slice(-60).map((p) => p[key])), el("div", "stat-foot", baselineData?.ready ? `Usually ${baselineData[key]}% at this hour · warns at ${limit}%` : `Warns at ${limit}%`));
    stats.append(card);
  }
  const load = el("article", "stat");
  const top = el("div", "stat-top");
  top.append(el("span", "stat-label", "Workload"), el("span", "chip muted-chip", "1 min"));
  load.append(top, el("div", "stat-value", latest ? latest.load.toFixed(2) : "—"), spark(state.history.slice(-60).map((p) => Math.min(100, (p.load / Math.max(1, state.host?.cpus ?? 1)) * 100))), el("div", "stat-foot", state.host ? `${state.host.cpus} cores` : ""));
  stats.append(load);
}

function clock(t: number, withSeconds: boolean): string {
  return new Date(t).toLocaleTimeString([], withSeconds ? { hour: "2-digit", minute: "2-digit", second: "2-digit" } : { hour: "2-digit", minute: "2-digit" });
}

function rate(value: number): string {
  if (value < 1024) return `${Math.round(value)} B/s`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(value < 10240 ? 1 : 0)} KB/s`;
  return `${(value / 1024 ** 2).toFixed(value < 10 * 1024 ** 2 ? 2 : 1)} MB/s`;
}

function niceMax(value: number): number {
  if (value <= 0) return 1024;
  const unit = 1024 ** Math.max(0, Math.floor(Math.log(value) / Math.log(1024)));
  const n = value / unit;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 4 ? 4 : n <= 8 ? 8 : 16) * unit;
}

interface Line { cls: string; get: (p: SamplePoint) => number; area?: string }
interface ChartOptions { id: string; height: number; yMax: (data: SamplePoint[]) => number; axis: (v: number) => string; tip: (p: SamplePoint) => [string, string][]; caption?: boolean }

function drawLines(host: HTMLElement, data: SamplePoint[], lines: Line[], options: ChartOptions): void {
  host.replaceChildren();
  const width = Math.max(300, host.clientWidth);
  const height = options.height;
  if (data.length < 2) { host.append(el("div", "empty-chart", "Collecting data…")); return; }
  const left = 44, right = 8, top = 8, bottom = 22;
  const pw = width - left - right;
  const ph = height - top - bottom;
  const first = data[0]!, last = data.at(-1)!;
  const max = options.yMax(data);
  const x = (i: number): number => left + (i / (data.length - 1)) * pw;
  const y = (v: number): number => top + ph - (Math.min(max, Math.max(0, v)) / max) * ph;
  const root = svg("svg", { viewBox: `0 0 ${width} ${height}`, width, height });
  const defs = svg("defs");
  for (const line of lines) {
    if (!line.area) continue;
    const gradient = svg("linearGradient", { id: line.area, x1: 0, y1: 0, x2: 0, y2: 1 });
    gradient.append(svg("stop", { offset: "0%", "stop-color": line.cls === "up" ? "var(--blue)" : "var(--accent-line)", "stop-opacity": 0.28 }), svg("stop", { offset: "100%", "stop-color": line.cls === "up" ? "var(--blue)" : "var(--accent-line)", "stop-opacity": 0 }));
    defs.append(gradient);
  }
  root.append(defs);
  for (const frac of [0, 0.25, 0.5, 0.75, 1]) {
    root.append(svg("line", { x1: left, x2: width - right, y1: y(max * frac), y2: y(max * frac) }, "grid-line"));
    const label = svg("text", { x: left - 8, y: y(max * frac) + 3.5, "text-anchor": "end" }, "axis");
    label.textContent = options.axis(max * frac);
    root.append(label);
  }
  const span = last.t - first.t;
  for (let i = 0; i < 5; i += 1) {
    const label = svg("text", { x: left + (i / 4) * pw, y: height - 5, "text-anchor": i === 0 ? "start" : i === 4 ? "end" : "middle" }, "axis");
    label.textContent = clock(first.t + (i / 4) * span, span < 3_600_000);
    root.append(label);
  }
  const path = (line: Line): string => data.map((p, i) => `${x(i).toFixed(1)},${y(line.get(p)).toFixed(1)}`).join(" ");
  for (const line of lines) if (line.area) root.append(svg("polygon", { points: `${left},${y(0)} ${path(line)} ${x(data.length - 1)},${y(0)}`, fill: `url(#${line.area})` }));
  for (const line of [...lines].reverse()) root.append(svg("polyline", { points: path(line) }, `series ${line.cls}`));
  const cross = svg("line", { y1: top, y2: top + ph, x1: 0, x2: 0, visibility: "hidden" }, "cross");
  const dots = lines.map((line) => svg("circle", { r: 4, visibility: "hidden" }, `dot ${line.cls}`));
  root.append(cross, ...dots);
  const tip = el("div", "tip");
  host.append(root, tip);
  root.addEventListener("pointermove", (event) => {
    const rect = root.getBoundingClientRect();
    const px = ((event.clientX - rect.left) / rect.width) * width;
    const i = Math.max(0, Math.min(data.length - 1, Math.round(((px - left) / pw) * (data.length - 1))));
    const p = data[i]!;
    for (const node of [cross, ...dots]) node.setAttribute("visibility", "visible");
    cross.setAttribute("x1", String(x(i))); cross.setAttribute("x2", String(x(i)));
    lines.forEach((line, k) => { dots[k]!.setAttribute("cx", String(x(i))); dots[k]!.setAttribute("cy", String(y(line.get(p)))); });
    tip.replaceChildren(el("b", "", clock(p.t, true)));
    for (const [name, value] of options.tip(p)) { const row = el("div"); row.append(el("span", "", name), el("span", "", value)); tip.append(row); }
    tip.style.display = "block";
    const tx = (x(i) / width) * rect.width;
    tip.style.left = `${tx > rect.width - 160 ? tx - 150 : tx + 12}px`;
  });
  root.addEventListener("pointerleave", () => { tip.style.display = "none"; for (const node of [cross, ...dots]) node.setAttribute("visibility", "hidden"); });
}

function renderChart(): void {
  const data = chartPoints ?? state.history;
  drawLines($("#chart"), data, [{ cls: "cpu", get: (p) => p.cpu, area: "g-cpu" }, { cls: "memory", get: (p) => p.memory }], { id: "usage", height: 250, yMax: () => 100, axis: (v) => `${Math.round(v)}%`, tip: (p) => [["CPU", `${p.cpu.toFixed(1)}%`], ["Memory", `${p.memory.toFixed(1)}%`], ["Disk", `${p.disk.toFixed(1)}%`]] });
  const first = data[0], last = data.at(-1);
  if (first && last) {
    const minutes = Math.max(1, Math.round((last.t - first.t) / 60000));
    $("#chart-caption").textContent = chartPoints ? `${rangeLabel}, saved history` : `Last ${minutes} minute${minutes === 1 ? "" : "s"}`;
  } else $("#chart-caption").textContent = chartPoints ? `${rangeLabel}, saved history` : "Live";
}

function renderNet(): void {
  const data = chartPoints ?? state.history;
  drawLines($("#net-chart"), data, [{ cls: "down", get: (p) => p.netIn ?? 0, area: "g-down" }, { cls: "up", get: (p) => p.netOut ?? 0 }], {
    id: "net", height: 190, yMax: (d) => niceMax(Math.max(...d.map((p) => Math.max(p.netIn ?? 0, p.netOut ?? 0))) * 1.15), axis: (v) => (v === 0 ? "0" : rate(v).replace("/s", "")), tip: (p) => [["Download", rate(p.netIn ?? 0)], ["Upload", rate(p.netOut ?? 0)]]
  });
  const latest = state.history.at(-1);
  $("#net-now").textContent = latest ? `Now: ${rate(latest.netIn ?? 0)} down, ${rate(latest.netOut ?? 0)} up` : "Waiting for data…";
}

function renderCores(): void {
  const host = $("#cores");
  const cores = state.history.at(-1)?.cores ?? [];
  host.replaceChildren();
  cores.forEach((value, i) => {
    const core = el("div", `core ${value > 85 ? "hot" : ""}`);
    const col = el("div", "col");
    const fill = el("i");
    fill.style.height = `${Math.max(2, value)}%`;
    col.append(fill);
    core.append(col, el("b", "", `${Math.round(value)}%`), el("span", "", String(i + 1)));
    host.append(core);
  });
}

function donut(host: HTMLElement, parts: { label: string; value: number; text: string; slot?: number }[], centerValue: string, centerLabel: string): void {
  host.replaceChildren();
  const total = parts.reduce((s, p) => s + p.value, 0) || 1;
  const ring = svg("svg", { viewBox: "0 0 36 36" }, "donut");
  ring.append(svg("circle", { cx: 18, cy: 18, r: 15.9155 }, "track"));
  let offset = 0;
  parts.forEach((p, i) => {
    const pct = (p.value / total) * 100;
    if (pct <= 0) return;
    ring.append(svg("circle", { cx: 18, cy: 18, r: 15.9155, "stroke-dasharray": `${Math.max(0, pct - 0.6)} ${100 - Math.max(0, pct - 0.6)}`, "stroke-dashoffset": -offset }, `seg-${p.slot ?? i + 1}`));
    offset += pct;
  });
  const center = el("div", "donut-center");
  const label = el("div");
  label.append(el("strong", "", centerValue), el("span", "", centerLabel));
  center.append(ring, label);
  const key = el("div", "key");
  parts.forEach((p, i) => { const row = el("div"); row.append(el("i", `dot-${p.slot ?? i + 1}`), el("span", "", p.label), el("b", "", p.text)); key.append(row); });
  host.append(center, key);
}

function renderRings(): void {
  const latest = state.history.at(-1);
  if (!latest) return;
  if (latest.mem) {
    const m = latest.mem;
    donut($("#mem-donut"), [
      { label: "Apps", value: m.app, text: `${m.app.toFixed(1)} GB` }, { label: "System", value: m.wired, text: `${m.wired.toFixed(1)} GB` },
      { label: "Squeezed", value: m.compressed, text: `${m.compressed.toFixed(1)} GB` }, { label: "Cached files", value: m.cached, text: `${m.cached.toFixed(1)} GB` }, { label: "Free", value: m.free, text: `${m.free.toFixed(1)} GB` }
    ], `${latest.memory.toFixed(0)}%`, "in use");
  } else {
    const total = state.host ? state.host.memoryBytes / 2 ** 30 : 0;
    const used = (latest.memory / 100) * total;
    donut($("#mem-donut"), [{ label: "In use", value: used, text: `${used.toFixed(1)} GB` }, { label: "Free", value: Math.max(0, total - used), text: `${Math.max(0, total - used).toFixed(1)} GB`, slot: 5 }], `${latest.memory.toFixed(0)}%`, "in use");
  }
  donut($("#disk-ring"), [{ label: "Used", value: latest.disk, text: `${latest.disk.toFixed(0)}%` }, { label: "Free", value: 100 - latest.disk, text: `${(100 - latest.disk).toFixed(0)}%`, slot: 5 }], `${latest.disk.toFixed(0)}%`, "full");
}

function groupName(name: string): string {
  return name.replace(/\s*\((?:Renderer|GPU|Plugin|Helper)[^)]*\)\s*$/i, "").replace(/ Helper.*$/i, "").trim() || name;
}

function bars(host: HTMLElement, rows: { name: string; value: number; text: string }[], max: number, cls: string): void {
  host.replaceChildren();
  if (!rows.length) { host.append(el("p", "muted", "Nothing busy right now.")); return; }
  for (const r of rows) {
    const bar = el("div", `hbar ${cls}`);
    const top = el("div");
    top.append(el("span", "", r.name), el("b", "", r.text));
    const track = el("div", "track");
    const fill = el("i");
    fill.style.width = `${Math.max(2, Math.min(100, (r.value / max) * 100))}%`;
    track.append(fill);
    bar.append(top, track);
    host.append(bar);
  }
}

interface AppGroup { name: string; cpu: number; memKb: number; procs: ProcessRow[] }
const appHistory = new Map<string, SamplePoint[]>();
let focusApp: string | null = null;
let lastGroups: AppGroup[] = [];

function roleOf(name: string): string {
  const paren = /\(([^)]+)\)\s*$/.exec(name)?.[1];
  if (paren) {
    if (/renderer/i.test(paren)) return "Web pages and tabs";
    if (/gpu/i.test(paren)) return "Graphics";
    if (/plugin/i.test(paren)) return "Plugins";
    if (/utility|network|audio|storage/i.test(paren)) return "Background services";
    return paren;
  }
  if (/ Helper/i.test(name)) return "Helper";
  return "Main process";
}

function renderFocus(): void {
  const cores = Math.max(1, state.host?.cpus ?? 1);
  const totalMem = state.host ? state.host.memoryBytes / 1024 : 1;
  const ranked = lastGroups.map((g) => ({ g, score: g.cpu / cores / 100 + g.memKb / totalMem })).sort((a, b) => b.score - a.score).slice(0, 8);
  if (!ranked.length) return;
  const select = $<HTMLSelectElement>("#focus-app");
  if (!focusApp || !ranked.some((r) => r.g.name === focusApp)) focusApp = null;
  const chosenName = focusApp ?? ranked[0]!.g.name;
  const group = ranked.find((r) => r.g.name === chosenName)!.g;
  const wanted = ranked.map((r) => r.g.name).join("|");
  if (select.dataset["names"] !== wanted) {
    select.replaceChildren(...ranked.map((r, i) => { const o = document.createElement("option"); o.value = r.g.name; o.textContent = `${r.g.name}${i === 0 ? " (top)" : ""}`; return o; }));
    select.dataset["names"] = wanted;
  }
  select.value = chosenName;
  const cpuPct = group.cpu / cores;
  const memGb = group.memKb / 1048576;
  $("#focus-title").textContent = `${group.name}${chosenName === ranked[0]!.g.name ? " is using the most" : ""}`;
  $("#focus-sub").textContent = `${group.procs.length} process${group.procs.length === 1 ? "" : "es"} running as part of this app`;
  const stats = $("#focus-stats");
  stats.replaceChildren();
  for (const [text, cls] of [[`${cpuPct.toFixed(1)}% of CPU`, cpuPct > 25 ? "amber" : ""], [`${memGb.toFixed(2)} GB memory`, memGb / (totalMem / 1048576) > 0.25 ? "amber" : ""], [`${((group.memKb / totalMem) * 100).toFixed(0)}% of all memory`, "muted-chip"]] as const) stats.append(el("span", `chip ${cls}`, text));

  const byRole = new Map<string, number>();
  for (const p of group.procs) byRole.set(roleOf(p.name), (byRole.get(roleOf(p.name)) ?? 0) + p.memKb);
  const roles = [...byRole.entries()].sort((a, b) => b[1] - a[1]);
  const shown = roles.slice(0, 4).map(([label, kb], i) => ({ label, value: kb, text: `${(kb / 1048576).toFixed(2)} GB`, slot: i + 1 }));
  const rest = roles.slice(4).reduce((sum, [, kb]) => sum + kb, 0);
  if (rest > 0) shown.push({ label: "Other", value: rest, text: `${(rest / 1048576).toFixed(2)} GB`, slot: 5 });
  donut($("#focus-donut"), shown, `${memGb.toFixed(1)} GB`, "total");

  const history = appHistory.get(chosenName) ?? [];
  drawLines($("#focus-chart"), history, [{ cls: "cpu", get: (p) => p.cpu, area: "g-focus" }, { cls: "memory", get: (p) => p.memory }], {
    id: "focus", height: 190, yMax: (d) => Math.max(5, niceMax(Math.max(...d.map((p) => Math.max(p.cpu, p.memory))) * 1.2)), axis: (v) => `${v < 10 ? v.toFixed(1) : Math.round(v)}%`,
    tip: (p) => [["CPU", `${p.cpu.toFixed(1)}%`], ["Memory", `${p.memory.toFixed(1)}% of RAM`]]
  });

  const table = el("table", "data");
  const head = el("tr");
  for (const [label, num] of [["Part", false], ["Role", false], ["ID", true], ["CPU", true], ["Memory", true], ["", false]] as const) { const th = el("th", num ? "num" : "", label); head.append(th); }
  const thead = el("thead");
  thead.append(head);
  table.append(thead);
  const body = el("tbody");
  const procs = group.procs.slice().sort((a, b) => b.memKb - a.memKb);
  const maxKb = Math.max(1, ...procs.map((p) => p.memKb));
  for (const p of procs.slice(0, 12)) {
    const tr = el("tr");
    const bar = el("div", "sizebar");
    const fill = el("i");
    fill.style.width = `${Math.max(2, (p.memKb / maxKb) * 100)}%`;
    bar.append(fill);
    const cells: [string, string][] = [[p.name, ""], [roleOf(p.name), ""], [String(p.pid), "num"], [`${(p.cpu / cores).toFixed(1)}%`, "num"], [`${(p.memKb / 1048576).toFixed(2)} GB`, "num"]];
    for (const [text, cls] of cells) tr.append(el("td", cls, text));
    const barCell = el("td");
    barCell.append(bar);
    tr.append(barCell);
    body.append(tr);
  }
  if (procs.length > 12) { const tr = el("tr"); const td = el("td", "", `and ${procs.length - 12} smaller process${procs.length - 12 === 1 ? "" : "es"}`); td.colSpan = 6; tr.append(td); body.append(tr); }
  table.append(body);
  const wrap = el("div", "scroll");
  wrap.append(table);
  $("#focus-table").replaceChildren(wrap);
}

$("#focus-app").addEventListener("change", (event) => { focusApp = (event.target as HTMLSelectElement).value; renderFocus(); });

async function refreshTopApps(): Promise<void> {
  if (!document.querySelector("#tab-overview.active")) return;
  try {
    const rows = await api.op("processes", {});
    const map = new Map<string, { cpu: number; memKb: number; count: number }>();
    for (const row of rows) {
      const key = groupName(row.name);
      const g = map.get(key) ?? { cpu: 0, memKb: 0, count: 0 };
      g.cpu += row.cpu; g.memKb += row.memKb; g.count += 1;
      map.set(key, g);
    }
    const groups = [...map.entries()].map(([name, g]) => ({ name, ...g }));
    const procsByGroup = new Map<string, ProcessRow[]>();
    for (const row of rows) { const key = groupName(row.name); const list = procsByGroup.get(key); if (list) list.push(row); else procsByGroup.set(key, [row]); }
    lastGroups = groups.map((g) => ({ name: g.name, cpu: g.cpu, memKb: g.memKb, procs: procsByGroup.get(g.name) ?? [] }));
    const now = Date.now();
    const coresNow = Math.max(1, state.host?.cpus ?? 1);
    const ramKb = state.host ? state.host.memoryBytes / 1024 : 1;
    for (const g of lastGroups) {
      const list = appHistory.get(g.name) ?? [];
      list.push({ t: now, cpu: g.cpu / coresNow, memory: (g.memKb / ramKb) * 100, disk: 0, load: 0 });
      if (list.length > 90) list.shift();
      appHistory.set(g.name, list);
    }
    for (const key of [...appHistory.keys()]) if (!lastGroups.some((g) => g.name === key)) appHistory.delete(key);
    renderFocus();
    const cores = Math.max(1, state.host?.cpus ?? 1);
    const topCpu = groups.filter((g) => g.cpu >= 1).sort((a, b) => b.cpu - a.cpu).slice(0, 6);
    bars($("#top-cpu"), topCpu.map((g) => ({ name: g.count > 1 ? `${g.name} (${g.count})` : g.name, value: g.cpu, text: `${(g.cpu / cores).toFixed(0)}% of CPU` })), Math.max(10, ...topCpu.map((g) => g.cpu)), "cpu");
    const topMem = groups.sort((a, b) => b.memKb - a.memKb).slice(0, 8);
    bars($("#top-mem"), topMem.map((g) => ({ name: g.count > 1 ? `${g.name} (${g.count})` : g.name, value: g.memKb, text: `${(g.memKb / 1048576).toFixed(2)} GB` })), Math.max(1, ...topMem.map((g) => g.memKb)), "mem");
  } catch { /* leave the previous values */ }
}

function renderAlerts(): void {
  const list = $("#alerts");
  list.replaceChildren();
  if (!state.alerts.length) {
    const li = el("li", "empty");
    li.append(el("span", "", "No alerts. This computer is within its limits."));
    list.append(li);
    return;
  }
  for (const alert of state.alerts) {
    const li = el("li", alert.resolvedAt ? "resolved" : "open");
    const body = el("div");
    body.append(el("strong", "", `${labels[alert.metric]} above ${alert.threshold}%`), el("span", "", `Peak ${alert.peak.toFixed(1)}% at ${clock(alert.openedAt, true)}`));
    li.append(el("i"), body, el("span", `chip ${alert.resolvedAt ? "" : "warn"}`, alert.resolvedAt ? "Resolved" : "Active"));
    list.append(li);
  }
}

function renderHost(): void {
  if (!state.host) return;
  $("#host-name").textContent = state.host.name;
  $("#host-meta").textContent = `${state.host.platform} · ${state.host.arch} · ${state.host.cpus} cores · ${(state.host.memoryBytes / 2 ** 30).toFixed(0)} GB`;
}

function render(): void { renderHost(); renderStats(); renderChart(); renderNet(); renderCores(); renderRings(); renderAlerts(); }

const themeIcons: Record<string, string> = { auto: "#i-auto", light: "#i-sun", dark: "#i-moon" };
function applyTheme(mode: string): void {
  if (mode === "light" || mode === "dark") document.documentElement.dataset["theme"] = mode;
  else delete document.documentElement.dataset["theme"];
  const button = $("#theme");
  button.querySelector("use")?.setAttribute("href", themeIcons[mode] ?? "#i-auto");
  button.title = `Theme: ${mode}. Click to change.`;
}
const modes = ["auto", "light", "dark"];
let mode = localStorage.getItem("pulseops-theme") || "auto";
applyTheme(mode);
$("#theme").addEventListener("click", () => {
  mode = modes[(modes.indexOf(mode) + 1) % modes.length] ?? "auto";
  localStorage.setItem("pulseops-theme", mode);
  applyTheme(mode);
});

async function loadRange(): Promise<void> {
  if (!rangeMs) { chartPoints = null; renderChart(); return; }
  try {
    chartPoints = (await api.op("history", { rangeMs })).points;
  } catch {
    chartPoints = null;
    $("#chart-caption").textContent = "History is unavailable.";
    return;
  }
  renderChart();
  renderNet();
}
$("#ranges").addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLElement>("button[data-range]");
  if (!button) return;
  rangeMs = Number(button.dataset["range"]);
  rangeLabel = button.textContent ?? "";
  for (const b of document.querySelectorAll<HTMLElement>("#ranges button")) b.classList.toggle("active", b === button);
  void loadRange();
});
setInterval(() => { if (rangeMs) void loadRange(); }, 30_000);
new ResizeObserver(() => { if (document.querySelector("#tab-overview.active")) { renderChart(); renderNet(); } }).observe($("#chart"));
setInterval(() => void refreshTopApps(), 5000);
setTimeout(() => void refreshTopApps(), 1500);

$("#server").addEventListener("click", () => api.showConnect());

$<HTMLFormElement>("#thresholds").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget as HTMLFormElement);
  const feedback = $("#feedback");
  try {
    state.thresholds = await api.setThresholds({ cpu: Number(form.get("cpu")), memory: Number(form.get("memory")), disk: Number(form.get("disk")) });
    feedback.textContent = "Saved.";
    setTimeout(() => { feedback.textContent = ""; }, 2500);
    renderStats();
  } catch (error) {
    feedback.textContent = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : "Could not save.";
  }
});

/* ---------- Diagnose, baseline, watchlist ---------- */
async function runDiagnose(): Promise<void> {
  const button = $<HTMLButtonElement>("#diagnose-run");
  const box = $("#diagnose-body");
  button.disabled = true;
  box.hidden = false;
  box.replaceChildren(el("p", "muted", "Checking CPU, memory, disk, heat and startup…"));
  try {
    const result = await api.op("diagnose", {});
    box.replaceChildren(el("h3", "", result.headline));
    for (const f of result.findings) {
      const card = el("div", "finding");
      card.append(el("span", `chip ${f.severity === "high" ? "warn" : f.severity === "medium" ? "amber" : "muted-chip"}`, f.severity === "high" ? "Big" : f.severity === "medium" ? "Medium" : "Small"), el("strong", "", f.title), el("span", "", f.evidence), el("em", "", f.advice));
      box.append(card);
    }
  } catch (error) {
    box.replaceChildren(el("p", "muted", error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : "Could not check."));
  } finally { button.disabled = false; }
}
$("#diagnose-run").addEventListener("click", () => void runDiagnose());

async function refreshBaseline(): Promise<void> { try { baselineData = await api.op("baseline", {}); renderStats(); } catch { /* optional */ } }
async function refreshWatch(): Promise<void> {
  try {
    const list = await api.op("watchlist", {});
    $("#watch").hidden = list.length === 0;
    const host = $("#watch-list");
    host.replaceChildren();
    for (const s of list) {
      const row = el("div");
      const left = el("div");
      left.style.display = "grid";
      left.append(el("b", "", s.name), el("span", "", `Grew by about ${Math.round(s.growthMb)} MB in ${Math.round(s.minutes)} minutes (${Math.round(s.perHourMb)} MB per hour)`));
      row.append(left, el("span", "chip amber", `${s.nowGb.toFixed(1)} GB now`));
      host.append(row);
    }
  } catch { /* optional */ }
}
setTimeout(() => { void refreshBaseline(); void refreshWatch(); }, 5000);
setInterval(() => void refreshBaseline(), 300_000);
setInterval(() => void refreshWatch(), 60_000);

/* ---------- Summary ---------- */
let insightModelsLoaded = false;
async function runInsight(): Promise<void> {
  const button = $<HTMLButtonElement>("#insight-run");
  const select = $<HTMLSelectElement>("#insight-model");
  const body = $("#insight-body");
  button.disabled = true;
  body.classList.add("busy");
  body.textContent = select.value ? `Analyzing with ${select.value} on this computer. Reasoning models can take a minute…` : "Analyzing…";
  try {
    const result = await api.op("insights", { model: select.value || null });
    if (!insightModelsLoaded) {
      insightModelsLoaded = true;
      for (const name of result.models) { const option = document.createElement("option"); option.value = name; option.textContent = `${name} (local model)`; select.append(option); }
    }
    body.textContent = result.text;
    $("#insight-facts").textContent = result.facts;
    $("#insight-sub").textContent = result.source === "model" ? `Written by ${result.model}, running on this device. ${result.note}` : `Built-in analysis, no AI model used. ${result.note || (result.models.length ? "Pick a local model to get a written summary." : "Install Ollama and pull a model for written summaries.")}`;
  } catch (error) {
    body.textContent = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : "Could not summarize.";
  } finally {
    body.classList.remove("busy");
    button.disabled = false;
  }
}
$("#insight-run").addEventListener("click", () => void runInsight());
setTimeout(() => void runInsight(), 4000);

/* ---------- Ask your computer and report export ---------- */
const plainError = (error: unknown, fallback: string): string => (error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : fallback);
$("#ask-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const question = $<HTMLInputElement>("#ask-input").value.trim();
  if (!question) return;
  const body = $("#ask-body");
  const run = $<HTMLButtonElement>("#ask-run");
  const model = $<HTMLSelectElement>("#insight-model").value;
  run.disabled = true;
  body.hidden = false;
  body.classList.add("busy");
  body.textContent = model ? `Reading your history with ${model} on this computer…` : "Reading your history…";
  api.op("ask", { question, model: model || null, hours: Number($<HTMLSelectElement>("#ask-range").value) })
    .then((result) => { body.textContent = result.answer + (result.note ? `\n\n${result.note}` : ""); })
    .catch((error: unknown) => { body.textContent = plainError(error, "Could not answer."); })
    .finally(() => { body.classList.remove("busy"); run.disabled = false; });
});
$("#report-run").addEventListener("click", () => {
  const button = $<HTMLButtonElement>("#report-run");
  button.disabled = true;
  api.op("exportReport", { hours: Number($<HTMLSelectElement>("#ask-range").value), model: $<HTMLSelectElement>("#insight-model").value || null })
    .then((result) => { if (result.path) $("#insight-sub").textContent = `Report saved to ${result.path}`; })
    .catch((error: unknown) => { $("#insight-sub").textContent = plainError(error, "Could not save the report."); })
    .finally(() => { button.disabled = false; });
});

/* ---------- First-run welcome ---------- */
if (!localStorage.getItem("pulseops-welcomed")) {
  const card = document.createElement("section");
  card.className = "panel welcome";
  const steps: [string, string][] = [["Overview", "live health, a plain-language summary, and Why is it slow?"], ["Ask your computer", "type a question about the last day or week, or export a PDF report"], ["Network, Files, Apps, Storage", "see what uses data, find big files, uninstall apps cleanly"], ["Rules and Settings", "get warned before problems start, and set quiet hours"]];
  const title = document.createElement("h2");
  title.textContent = "Welcome to PulseOps";
  const sub = document.createElement("p");
  sub.className = "muted";
  sub.textContent = "Everything runs on this computer. Nothing is sent anywhere. Here is where to start:";
  const list = document.createElement("ul");
  for (const [name, text] of steps) { const li = document.createElement("li"); const strong = document.createElement("strong"); strong.textContent = name; li.append(strong, `: ${text}`); list.append(li); }
  const dismiss = document.createElement("button");
  dismiss.className = "btn primary";
  dismiss.type = "button";
  dismiss.textContent = "Got it";
  dismiss.addEventListener("click", () => { localStorage.setItem("pulseops-welcomed", "1"); card.remove(); });
  card.append(title, sub, list, dismiss);
  $("#tab-overview").prepend(card);
}

api.getLocalState().then((snapshot) => {
  state = snapshot;
  for (const key of metricKeys) ($<HTMLFormElement>("#thresholds").elements.namedItem(key) as HTMLInputElement).value = String(state.thresholds[key]);
  render();
  api.onSample(({ point, alerts }) => {
    state.history.push(point);
    if (state.history.length > 900) state.history.shift();
    state.alerts = alerts;
    renderHost(); renderStats(); renderAlerts(); renderCores(); renderRings();
    if (!chartPoints) { renderChart(); renderNet(); } else renderNet();
  });
});
})();
