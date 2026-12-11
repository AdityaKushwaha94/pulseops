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
    top.append(el("span", "stat-label", labels[key]), el("span", `chip ${hot ? "warn" : value !== null && value > limit * 0.8 ? "amber" : ""}`, hot ? "High" : value !== null && value > limit * 0.8 ? "Elevated" : "Normal"));
    const big = el("div", "stat-value", value === null ? "—" : value.toFixed(1));
    if (value !== null) big.append(el("small", "", "%"));
    card.append(top, big, spark(state.history.slice(-60).map((p) => p[key])), el("div", "stat-foot", `Limit ${limit}%`));
    stats.append(card);
  }
  const load = el("article", "stat");
  const top = el("div", "stat-top");
  top.append(el("span", "stat-label", "Load average"), el("span", "chip muted-chip", "1 min"));
  load.append(top, el("div", "stat-value", latest ? latest.load.toFixed(2) : "—"), spark(state.history.slice(-60).map((p) => Math.min(100, (p.load / Math.max(1, state.host?.cpus ?? 1)) * 100))), el("div", "stat-foot", state.host ? `${state.host.cpus} cores` : ""));
  stats.append(load);
}

function clock(t: number, withSeconds: boolean): string {
  return new Date(t).toLocaleTimeString([], withSeconds ? { hour: "2-digit", minute: "2-digit", second: "2-digit" } : { hour: "2-digit", minute: "2-digit" });
}

function renderChart(): void {
  const host = $("#chart");
  const data = chartPoints ?? state.history;
  host.replaceChildren();
  const width = Math.max(320, host.clientWidth);
  const height = 250;
  if (data.length < 2) {
    host.append(el("div", "empty-chart", "Collecting data…"));
    $("#chart-caption").textContent = chartPoints ? `${rangeLabel}, saved history` : "Live";
    return;
  }
  const left = 34, right = 8, top = 8, bottom = 22;
  const pw = width - left - right;
  const ph = height - top - bottom;
  const first = data[0]!, last = data.at(-1)!;
  const x = (i: number): number => left + (i / (data.length - 1)) * pw;
  const y = (v: number): number => top + ph - (Math.min(100, Math.max(0, v)) / 100) * ph;
  const root = svg("svg", { viewBox: `0 0 ${width} ${height}`, width, height });
  const defs = svg("defs");
  const gradient = svg("linearGradient", { id: "g-cpu", x1: 0, y1: 0, x2: 0, y2: 1 });
  gradient.append(svg("stop", { offset: "0%", "stop-color": "var(--accent-line)", "stop-opacity": 0.28 }), svg("stop", { offset: "100%", "stop-color": "var(--accent-line)", "stop-opacity": 0 }));
  defs.append(gradient);
  root.append(defs);
  for (const tick of [0, 25, 50, 75, 100]) {
    root.append(svg("line", { x1: left, x2: width - right, y1: y(tick), y2: y(tick) }, "grid-line"));
    const label = svg("text", { x: left - 8, y: y(tick) + 3.5, "text-anchor": "end" }, "axis");
    label.textContent = `${tick}`;
    root.append(label);
  }
  const span = last.t - first.t;
  for (let i = 0; i < 5; i += 1) {
    const label = svg("text", { x: left + (i / 4) * pw, y: height - 5, "text-anchor": i === 0 ? "start" : i === 4 ? "end" : "middle" }, "axis");
    label.textContent = clock(first.t + (i / 4) * span, span < 3_600_000);
    root.append(label);
  }
  const line = (key: MetricKey): string => data.map((p, i) => `${x(i).toFixed(1)},${y(p[key]).toFixed(1)}`).join(" ");
  root.append(svg("polygon", { points: `${left},${y(0)} ${line("cpu")} ${x(data.length - 1)},${y(0)}` }, "area-cpu"), svg("polyline", { points: line("memory") }, "series memory"), svg("polyline", { points: line("cpu") }, "series cpu"));
  const cross = svg("line", { y1: top, y2: top + ph, x1: 0, x2: 0, visibility: "hidden" }, "cross");
  const dotCpu = svg("circle", { r: 4, visibility: "hidden" }, "dot cpu");
  const dotMem = svg("circle", { r: 4, visibility: "hidden" }, "dot memory");
  root.append(cross, dotCpu, dotMem);
  const tip = el("div", "tip");
  host.append(root, tip);
  root.addEventListener("pointermove", (event) => {
    const rect = root.getBoundingClientRect();
    const px = ((event.clientX - rect.left) / rect.width) * width;
    const i = Math.max(0, Math.min(data.length - 1, Math.round(((px - left) / pw) * (data.length - 1))));
    const p = data[i]!;
    for (const node of [cross, dotCpu, dotMem]) node.setAttribute("visibility", "visible");
    cross.setAttribute("x1", String(x(i))); cross.setAttribute("x2", String(x(i)));
    dotCpu.setAttribute("cx", String(x(i))); dotCpu.setAttribute("cy", String(y(p.cpu)));
    dotMem.setAttribute("cx", String(x(i))); dotMem.setAttribute("cy", String(y(p.memory)));
    tip.replaceChildren();
    const when = el("b", "", clock(p.t, true));
    const row = (name: string, v: number): HTMLElement => { const r = el("div"); r.append(el("span", "", name), el("span", "", `${v.toFixed(1)}%`)); return r; };
    tip.append(when, row("CPU", p.cpu), row("Memory", p.memory), row("Disk", p.disk));
    tip.style.display = "block";
    const tx = (x(i) / width) * rect.width;
    tip.style.left = `${tx > rect.width - 150 ? tx - 140 : tx + 12}px`;
  });
  root.addEventListener("pointerleave", () => { tip.style.display = "none"; for (const node of [cross, dotCpu, dotMem]) node.setAttribute("visibility", "hidden"); });
  const minutes = Math.max(1, Math.round(span / 60000));
  $("#chart-caption").textContent = chartPoints ? `${rangeLabel}, saved history` : `Last ${minutes} minute${minutes === 1 ? "" : "s"}`;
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

function render(): void { renderHost(); renderStats(); renderChart(); renderAlerts(); }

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
new ResizeObserver(() => { if (document.querySelector("#tab-overview.active")) renderChart(); }).observe($("#chart"));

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
    feedback.textContent = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : "Could not save limits.";
  }
});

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

api.getLocalState().then((snapshot) => {
  state = snapshot;
  for (const key of metricKeys) ($<HTMLFormElement>("#thresholds").elements.namedItem(key) as HTMLInputElement).value = String(state.thresholds[key]);
  render();
  api.onSample(({ point, alerts }) => {
    state.history.push(point);
    if (state.history.length > 900) state.history.shift();
    state.alerts = alerts;
    renderHost(); renderStats(); renderAlerts();
    if (!chartPoints) renderChart();
  });
});
})();
