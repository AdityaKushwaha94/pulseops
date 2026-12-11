(() => {
const api = window.pulseOpsDesktop;
const $ = <T extends HTMLElement = HTMLElement>(selector: string): T => {
  const node = document.querySelector<T>(selector);
  if (!node) throw new Error(`Missing ${selector}`);
  return node;
};
type MetricKey = "cpu" | "memory" | "disk";
const metricKeys: MetricKey[] = ["cpu", "memory", "disk"];
const labels: Record<MetricKey, string> = { cpu: "CPU", memory: "Memory", disk: "Disk" };
let chartPoints: SamplePoint[] | null = null;
let rangeLabel = "Live";
let rangeMs = 0;
let state: LocalSnapshot = { host: null as unknown as LocalSnapshot["host"], thresholds: { cpu: 90, memory: 90, disk: 90 }, history: [], alerts: [] };

function text<K extends keyof HTMLElementTagNameMap>(tag: K, value: string, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.textContent = value;
  if (className) node.className = className;
  return node;
}

function spark(values: number[], className: string): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 120 32");
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("class", `spark ${className}`);
  if (values.length > 1) {
    const step = 120 / (values.length - 1);
    const points = values.map((v: number, i: number) => `${(i * step).toFixed(1)},${(30 - (Math.min(100, v) / 100) * 28).toFixed(1)}`);
    const line = document.createElementNS(ns, "polyline");
    line.setAttribute("points", points.join(" "));
    svg.append(line);
  }
  return svg;
}

function renderStats() {
  const stats = $("#stats");
  const latest = state.history.at(-1);
  stats.replaceChildren();
  for (const key of metricKeys) {
    const value: number | null = latest ? latest[key] : null;
    const hot = value !== null && value > state.thresholds[key];
    const card = text("article", "", `stat ${hot ? "hot" : ""}`);
    card.append(text("p", labels[key], "stat-label"), text("strong", value === null ? "—" : `${value.toFixed(1)}%`, "stat-value"));
    const bar = text("div", "", "bar");
    const fill = text("i", "");
    fill.style.width = `${value ?? 0}%`;
    bar.append(fill);
    card.append(bar, spark(state.history.slice(-60).map((p) => p[key]), key));
    stats.append(card);
  }
  const load = text("article", "", "stat");
  load.append(text("p", "Load (1 min)", "stat-label"), text("strong", latest ? latest.load.toFixed(2) : "—", "stat-value"), text("p", state.host ? `${state.host.cpus} cores` : "", "stat-sub"));
  stats.append(load);
}

function renderChart() {
  const svg = $("#chart");
  svg.replaceChildren();
  const ns = "http://www.w3.org/2000/svg";
  for (const y of [0, 25, 50, 75, 100]) {
    const line = document.createElementNS(ns, "line");
    const py = 210 - (y / 100) * 200;
    line.setAttribute("x1", "0"); line.setAttribute("x2", "800"); line.setAttribute("y1", String(py)); line.setAttribute("y2", String(py));
    line.setAttribute("class", "grid-line");
    svg.append(line);
  }
  const data = chartPoints ?? state.history;
  if (data.length < 2) return;
  const step = 800 / (data.length - 1);
  for (const key of ["memory", "cpu"] as const) {
    const path = document.createElementNS(ns, "polyline");
    path.setAttribute("points", data.map((p, i) => `${(i * step).toFixed(1)},${(210 - (p[key] / 100) * 200).toFixed(1)}`).join(" "));
    path.setAttribute("class", `series ${key}`);
    path.setAttribute("vector-effect", "non-scaling-stroke");
    svg.append(path);
  }
  const first = data[0];
  const last = data.at(-1);
  if (!first || !last) return;
  const minutes = Math.max(1, Math.round((last.t - first.t) / 60000));
  $("#chart-caption").textContent = chartPoints ? `${rangeLabel} on this computer, saved history` : `Last ${minutes} minute${minutes === 1 ? "" : "s"} on this computer`;
}

function renderAlerts() {
  const list = $("#alerts");
  list.replaceChildren();
  if (!state.alerts.length) {
    list.append(text("li", "No alerts. This computer is within its limits.", "empty"));
    return;
  }
  for (const alert of state.alerts) {
    const item = text("li", "", alert.resolvedAt ? "resolved" : "open");
    const when = new Date(alert.openedAt).toLocaleTimeString();
    item.append(text("strong", `${labels[alert.metric]} above ${alert.threshold}%`), text("span", `peak ${alert.peak.toFixed(1)}% · ${when} · ${alert.resolvedAt ? "resolved" : "active"}`));
    list.append(item);
  }
}

function renderHost() {
  if (!state.host) return;
  $("#host-name").textContent = state.host.name;
  const gb = (state.host.memoryBytes / 2 ** 30).toFixed(0);
  $("#host-meta").textContent = `${state.host.platform} · ${state.host.arch} · ${state.host.cpus} cores · ${gb} GB`;
}

function render() { renderHost(); renderStats(); renderChart(); renderAlerts(); }

function applyTheme(mode: string): void {
  if (mode === "light" || mode === "dark") document.documentElement.dataset.theme = mode;
  else delete document.documentElement.dataset.theme;
  $("#theme").textContent = mode === "dark" ? "Dark" : mode === "light" ? "Light" : "Auto";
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

$("#server").addEventListener("click", () => api.showConnect());

$<HTMLFormElement>("#thresholds").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget as HTMLFormElement);
  const feedback = $("#feedback");
  try {
    state.thresholds = await api.setThresholds({ cpu: Number(form.get("cpu")), memory: Number(form.get("memory")), disk: Number(form.get("disk")) });
    feedback.textContent = "Saved.";
    renderStats();
  } catch (error) {
    feedback.textContent = error instanceof Error ? error.message : "Could not save thresholds.";
  }
});

api.getLocalState().then((snapshot) => {
  state = snapshot;
  for (const key of metricKeys) ($<HTMLFormElement>("#thresholds").elements.namedItem(key) as HTMLInputElement).value = String(state.thresholds[key]);
  render();
  api.onSample(({ point, alerts }) => {
    state.history.push(point);
    if (state.history.length > 900) state.history.shift();
    state.alerts = alerts;
    render();
  });
});

})();
