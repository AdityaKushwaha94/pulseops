(() => {
const api = window.pulseOpsDesktop;
const $ = <T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T => {
  const node = root.querySelector<T>(selector);
  if (!node) throw new Error(`Missing ${selector}`);
  return node;
};

type Child = Node | string | number | null | undefined | false;
type Props = Record<string, unknown>;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...kids: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = String(value);
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value as EventListener);
    else if (key in node) (node as unknown as Props)[key] = value;
    else node.setAttribute(key, String(value));
  }
  node.append(...kids.filter((kid): kid is Node | string | number => kid !== null && kid !== undefined && kid !== false).map((kid) => (typeof kid === "number" ? String(kid) : kid)));
  return node;
}

function bytes(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i += 1; }
  return `${value >= 100 || i === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[i]}`;
}

const SVG_NS = "http://www.w3.org/2000/svg";
function icon(name: string): SVGSVGElement {
  const node = document.createElementNS(SVG_NS, "svg");
  const use = document.createElementNS(SVG_NS, "use");
  use.setAttribute("href", `#i-${name}`);
  node.append(use);
  return node;
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(message: string, isError = false): void {
  const node = $("#toast");
  node.replaceChildren(icon(isError ? "alert" : "check"), message);
  node.classList.toggle("error", isError);
  node.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove("show"), 3600);
}

const cleanError = (error: unknown): string => String((error as Error)?.message ?? error).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");

async function call<K extends keyof OpMap>(name: K, args: OpMap[K]["args"]): Promise<OpMap[K]["result"]> {
  try {
    return await api.op(name, args);
  } catch (error) {
    toast(cleanError(error), true);
    throw error;
  }
}

function ask(title: string, value = ""): Promise<string | null> {
  const dialog = $<HTMLDialogElement>("#ask");
  $("#ask-title").textContent = title;
  const input = $<HTMLInputElement>("#ask-input");
  input.value = value;
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "ok" && input.value.trim() ? input.value.trim() : null), { once: true });
    dialog.showModal();
    input.focus();
    input.select();
  });
}

interface Column<R> { key: string; label: string; num?: boolean; sort?: boolean; render?: (row: R) => Node | string | number }
interface TableOptions<R> { sortKey?: string; sortDir?: number; onSort?: (key: string) => void; isSelected?: (row: R) => boolean; empty?: string }

function table<R>(columns: Column<R>[], rows: R[], options: TableOptions<R> = {}): HTMLElement {
  const head = h("tr", {}, ...columns.map((c) => {
    const th = h("th", { class: `${c.num ? "num" : ""} ${c.sort ? "sortable" : ""}` }, c.label + (options.sortKey === c.key ? ((options.sortDir ?? 1) > 0 ? " ▲" : " ▼") : ""));
    if (c.sort) th.addEventListener("click", () => options.onSort?.(c.key));
    return th;
  }));
  const body = rows.map((row) => h("tr", { class: options.isSelected?.(row) ? "sel" : "" }, ...columns.map((c) => {
    const cell = h("td", { class: c.num ? "num" : "" });
    const value = c.render ? c.render(row) : (row as Record<string, unknown>)[c.key];
    cell.append(value instanceof Node ? value : String(value ?? ""));
    return cell;
  })));
  if (!rows.length) body.push(h("tr", {}, h("td", { colSpan: columns.length }, h("div", { class: "empty" }, icon("info"), options.empty ?? "Nothing to show."))));
  return h("div", { class: "scroll" }, h("table", { class: "data" }, h("thead", {}, head), h("tbody", {}, ...body)));
}

function filterableTable<R>(columns: Column<R>[], rows: R[], placeholder: string, options: TableOptions<R> = {}): HTMLElement {
  const box = h("input", { class: "grow", type: "search", placeholder, maxLength: 80, "aria-label": placeholder });
  const count = h("span", { class: "muted" });
  const body = h("div");
  const draw = (): void => {
    const needle = box.value.trim().toLowerCase();
    const shown = needle ? rows.filter((row) => Object.values(row as Record<string, unknown>).some((v) => String(v ?? "").toLowerCase().includes(needle))) : rows;
    count.textContent = needle ? `${shown.length} of ${rows.length}` : `${rows.length}`;
    body.replaceChildren(table(columns, shown.slice(0, 600), { ...options, empty: needle ? "Nothing matches the filter." : options.empty }));
  };
  box.addEventListener("input", draw);
  draw();
  return h("div", {}, h("div", { class: "toolbar" }, box, count), body);
}

const panel = (title: string, subtitle: string | null, ...content: Child[]): HTMLElement =>
  h("section", { class: "panel" }, h("div", { class: "panel-head" }, h("div", {}, h("h2", {}, title), subtitle ? h("p", {}, subtitle) : null)), ...content);

/* ---------- Files ---------- */
interface FilesState { showHidden: boolean; filter: string; data: DirListing | null; cwd: string; selected: Set<string>; host: HostInfo; results: { path: string; dir: boolean }[] | null }
const files: FilesState = { showHidden: false, filter: "", data: null, cwd: "", selected: new Set(), host: null as unknown as HostInfo, results: null };
const trashName = (): string => (files.host.platform === "win32" ? "Recycle Bin" : "Trash");

async function filesLoad(dir: string): Promise<void> {
  try {
    files.data = await call("listDir", { path: dir });
    files.cwd = files.data.path;
    files.selected.clear();
    files.results = null;
    files.filter = "";
    const box = document.querySelector<HTMLInputElement>("#file-filter");
    if (box) box.value = "";
    filesRender();
  } catch { /* toast shown */ }
}

function joinPath(dir: string, name: string): string {
  return dir.endsWith(files.host.sep) ? dir + name : dir + files.host.sep + name;
}

function selectedPaths(): string[] {
  if (files.results) return files.results.filter((r) => files.selected.has(r.path)).map((r) => r.path);
  return [...files.selected].map((name) => joinPath(files.cwd, name));
}

async function transfer(kind: "copy" | "move"): Promise<void> {
  const paths = selectedPaths();
  if (!paths.length) { toast("Select items first."); return; }
  const { path: folder } = await call("chooseFolder", {});
  if (!folder) return;
  let done = 0;
  for (const source of paths) {
    try { await call(kind === "copy" ? "copyItem" : "moveItem", { source, folder }); done += 1; } catch { break; }
  }
  if (done) toast(`${kind === "copy" ? "Copied" : "Moved"} ${done} item${done === 1 ? "" : "s"}.`);
  await filesLoad(files.cwd);
}

interface FileRow { name: string; dir: boolean; path?: string; size?: number; mtime?: number }

function filesRender(): void {
  const root = $("#tab-files");
  const d = files.data;
  if (!d) return;
  const needle = files.filter.trim().toLowerCase();
  const rows: FileRow[] = files.results
    ? files.results.map((r) => ({ name: r.path, dir: r.dir, path: r.path }))
    : d.entries.filter((e) => (files.showHidden || !e.name.startsWith(".")) && (!needle || e.name.toLowerCase().includes(needle))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  const key = (row: FileRow): string => (files.results ? row.path ?? row.name : row.name);
  const fullPath = (row: FileRow): string => (files.results ? row.path ?? row.name : joinPath(files.cwd, row.name));
  const one = (): boolean => selectedPaths().length === 1;
  const shortcuts = Object.entries({ Home: files.host.dirs.home, Desktop: files.host.dirs.desktop, Documents: files.host.dirs.documents, Downloads: files.host.dirs.downloads });
  const existingBox = document.querySelector<HTMLInputElement>("#file-filter");
  const searchInput = existingBox ?? h("input", { id: "file-filter", class: "grow", type: "search", maxLength: 100, "aria-label": "Filter or search files", oninput: (e: Event) => {
    files.filter = (e.target as HTMLInputElement).value;
    if (files.results && !files.filter.trim()) { void filesLoad(files.cwd); return; }
    if (!files.results) filesRender();
  } });
  searchInput.placeholder = "Filter this folder · Enter searches subfolders";
  searchInput.style.flex = "1 1 320px";
  const refocus = document.activeElement === searchInput;
  const runSearch = async (): Promise<void> => {
    if (!searchInput.value.trim()) { await filesLoad(files.cwd); return; }
    files.filter = searchInput.value;
    toast("Searching…");
    try {
      const found = await call("search", { root: files.cwd, query: searchInput.value });
      files.results = found.results;
      files.selected.clear();
      filesRender();
      if (found.partial) toast("Showing the first matches. Narrow the search for more.");
    } catch { /* toast shown */ }
  };
  searchInput.addEventListener("keydown", (e) => { if (e.key === "Enter") void runSearch(); });
  const columns: Column<FileRow>[] = [
    { key: "sel", label: "", render: (r) => h("input", { type: "checkbox", checked: files.selected.has(key(r)), "aria-label": "Select", onchange: (e: Event) => { (e.target as HTMLInputElement).checked ? files.selected.add(key(r)) : files.selected.delete(key(r)); filesRender(); } }) },
    { key: "name", label: "Name", render: (r) => h("span", { class: `name-cell ${r.dir ? "dir" : ""}`, onclick: () => { if (r.dir) void filesLoad(fullPath(r)); else api.op("openItem", { path: fullPath(r) }).catch((err) => toast(cleanError(err), true)); } }, icon(r.dir ? "folder" : "file"), (files.results ? r.path ?? r.name : r.name)) }
  ];
  if (!files.results) columns.push({ key: "size", label: "Size", num: true, render: (r) => (r.dir ? "—" : bytes(r.size ?? 0)) }, { key: "mtime", label: "Modified", render: (r) => new Date(r.mtime ?? 0).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) });
  const guard = (fn: () => Promise<void>) => () => { void fn().catch(() => { /* toast shown */ }); };
  root.replaceChildren(panel("Files", `Browse, search and organize. Deletions go to the ${trashName()} after you confirm.`,
    h("div", { class: "toolbar" },
      ...shortcuts.map(([label, dir]) => h("button", { class: "ghost small", onclick: () => void filesLoad(dir) }, label)),
      h("button", { class: "ghost small", disabled: !d.parent, onclick: () => { if (d.parent) void filesLoad(d.parent); } }, icon("up"), "Up"),
      h("button", { class: "ghost small", onclick: () => void filesLoad(files.cwd) }, icon("refresh"), "Refresh"),
      h("button", { class: "ghost small", "aria-pressed": String(files.showHidden), onclick: () => { files.showHidden = !files.showHidden; filesRender(); } }, files.showHidden ? "Hide hidden files" : "Show hidden files")),
    h("div", { class: "crumbs" }, files.results ? `${files.results.length} results in ${files.cwd}` : d.path),
    h("div", { class: "toolbar" }, searchInput, h("button", { class: "ghost small", onclick: () => void runSearch() }, icon("search"), "Search subfolders"),
      h("button", { class: "ghost small", onclick: guard(async () => { const name = await ask("New folder name"); if (name) { await call("makeFolder", { folder: files.cwd, name }); await filesLoad(files.cwd); } }) }, icon("folder-plus"), "New folder"),
      h("button", { class: "ghost small", disabled: !one(), onclick: guard(async () => { const p = selectedPaths()[0] ?? ""; const name = await ask("Rename to", p.split(files.host.sep).pop() ?? ""); if (name) { await call("renameItem", { source: p, name }); await filesLoad(files.cwd); } }) }, icon("edit"), "Rename"),
      h("button", { class: "ghost small", disabled: !one(), onclick: guard(async () => { await call("revealItem", { path: selectedPaths()[0] ?? "" }); }) }, icon("external"), "Show in folder"),
      h("button", { class: "ghost small", disabled: !selectedPaths().length, onclick: () => void transfer("copy") }, icon("copy"), "Copy to…"),
      h("button", { class: "ghost small", disabled: !selectedPaths().length, onclick: () => void transfer("move") }, icon("move"), "Move to…"),
      h("button", { class: "ghost small danger", disabled: !selectedPaths().length, onclick: guard(async () => { const r = await call("trash", { paths: selectedPaths() }); if (r.moved) toast(`Moved ${r.moved} to the ${trashName()}.${r.failed ? ` ${r.failed} failed.` : ""}`); await filesLoad(files.cwd); }) }, icon("trash"), "Move to Trash")),
    table(columns, rows, { isSelected: (r) => files.selected.has(key(r)), empty: needle && !files.results ? "Nothing in this folder matches. Press Enter to search subfolders." : "This folder is empty." }),
    d.truncated ? h("p", { class: "muted" }, "Showing the first 5,000 items.") : null));
  if (refocus) { searchInput.focus(); searchInput.setSelectionRange(searchInput.value.length, searchInput.value.length); }
}

/* ---------- Processes ---------- */
type ProcKey = "name" | "pid" | "user" | "cpu" | "memKb";
const procs: { rows: ProcessRow[]; filter: string; sortKey: ProcKey; sortDir: number; timer: ReturnType<typeof setInterval> | undefined } = { rows: [], filter: "", sortKey: "cpu", sortDir: -1, timer: undefined };

async function procsLoad(): Promise<void> {
  try { procs.rows = await call("processes", {}); procsRender(); } catch { /* toast shown */ }
}

function procsRender(): void {
  const root = $("#tab-processes");
  const needle = procs.filter.toLowerCase();
  const compare = (a: ProcessRow, b: ProcessRow): number => {
    const x = a[procs.sortKey];
    const y = b[procs.sortKey];
    return (typeof x === "string" ? x.localeCompare(String(y)) : Number(x) - Number(y)) * procs.sortDir;
  };
  const rows = procs.rows.filter((p) => !needle || p.name.toLowerCase().includes(needle) || String(p.pid) === needle || p.user.toLowerCase().includes(needle)).sort(compare).slice(0, 400);
  const existing = document.querySelector<HTMLInputElement>("#proc-filter");
  const filterInput = existing ?? h("input", { id: "proc-filter", class: "grow", type: "search", placeholder: "Filter by name or user", maxLength: 80, oninput: (e: Event) => { procs.filter = (e.target as HTMLInputElement).value; procsRender(); } });
  const focused = document.activeElement === filterInput;
  const stop = (p: ProcessRow, force: boolean) => () => {
    call("killProcess", { pid: p.pid, name: p.name, force }).then((r) => { if (!r.cancelled) { toast(`${force ? "Force closed" : "Asked"} ${p.name}${force ? "" : " to close"}.`); setTimeout(() => void procsLoad(), 700); } }).catch(() => { /* toast shown */ });
  };
  const columns: Column<ProcessRow>[] = [
    { key: "name", label: "Program", sort: true }, { key: "pid", label: "PID", num: true, sort: true }, { key: "user", label: "User", sort: true },
    { key: "cpu", label: "CPU", num: true, sort: true, render: (p) => p.cpu.toFixed(1) },
    { key: "memKb", label: "Memory", num: true, sort: true, render: (p) => bytes(p.memKb * 1024) },
    { key: "act", label: "", render: (p) => h("span", {}, h("button", { class: "ghost small", onclick: stop(p, false) }, "Close"), " ", h("button", { class: "ghost small danger", onclick: stop(p, true) }, "Force close")) }
  ];
  root.replaceChildren(panel("Running programs", `${procs.rows.length} running. Updates every 3 seconds.`,
    h("div", { class: "toolbar" }, filterInput),
    table(columns, rows, { sortKey: procs.sortKey, sortDir: procs.sortDir, onSort: (k) => { const next = k as ProcKey; procs.sortDir = procs.sortKey === next ? -procs.sortDir : -1; procs.sortKey = next; procsRender(); } })));
  if (focused) filterInput.focus();
}

/* ---------- Data usage and speed ---------- */
const rate = (v: number): string => (v < 1024 ? `${Math.round(v)} B/s` : v < 1024 ** 2 ? `${(v / 1024).toFixed(v < 10240 ? 1 : 0)} KB/s` : `${(v / 1024 ** 2).toFixed(v < 10 * 1024 ** 2 ? 2 : 1)} MB/s`);
const dayString = (offset: number): string => new Date(Date.now() - offset * 86400000).toLocaleDateString("en-CA");
api.onSample(({ point }) => {
  const down = document.querySelector("#live-down");
  const up = document.querySelector("#live-up");
  if (down) down.textContent = rate(point.netIn ?? 0);
  if (up) up.textContent = rate(point.netOut ?? 0);
});

function liveSpeedPanel(): HTMLElement {
  const box = (label: string, id: string, cls: string): HTMLElement => h("div", { class: "card-mini" }, h("span", { class: "muted" }, label), h("strong", { id, class: cls }, "…"));
  return panel("Speed right now", "All traffic through your Wi-Fi or Ethernet, including your local network. Updated every 2 seconds.", h("div", { class: "cards" }, box("Download", "live-down", "down"), box("Upload", "live-up", "up")));
}

function usagePanel(usage: OpMap["dataUsage"]["result"]): HTMLElement {
  const byDay = new Map(usage.days.map((d) => [d.day, d]));
  const sumFrom = (daysBack: number): { rx: number; tx: number } => {
    let rx = 0, tx = 0;
    for (let i = 0; i < daysBack; i += 1) { const d = byDay.get(dayString(i)); if (d) { rx += d.rx; tx += d.tx; } }
    return { rx, tx };
  };
  const all = usage.days.reduce((s, d) => ({ rx: s.rx + d.rx, tx: s.tx + d.tx }), { rx: 0, tx: 0 });
  const card = (label: string, v: { rx: number; tx: number }, note = ""): HTMLElement => h("div", { class: "card-mini" }, h("span", { class: "muted" }, label), h("strong", {}, bytes(v.rx + v.tx)), h("span", { class: "muted" }, `↓ ${bytes(v.rx)}  ↑ ${bytes(v.tx)}${note}`));
  const dayRows = Array.from({ length: 14 }, (_, i) => { const key = dayString(13 - i); return { key, rx: byDay.get(key)?.rx ?? 0, tx: byDay.get(key)?.tx ?? 0 }; });
  const max = Math.max(1, ...dayRows.map((d) => d.rx + d.tx));
  const chart = h("div", { class: "daybars" }, ...dayRows.map((d) => {
    const down = h("i", { class: "d" });
    const up = h("i", { class: "u" });
    down.style.height = `${(d.rx / max) * 100}%`;
    up.style.height = `${(d.tx / max) * 100}%`;
    const label = new Date(`${d.key}T12:00:00`).toLocaleDateString([], { day: "numeric", month: "short" });
    return h("div", { class: "daycol", title: `${label}: ${bytes(d.rx + d.tx)} (↓ ${bytes(d.rx)}, ↑ ${bytes(d.tx)})` }, h("div", { class: "stack" }, down, up), h("span", {}, label.split(" ")[0] ?? ""));
  }));
  return panel("Data used", usage.since ? `Counted since ${usage.since}, while PulseOps has been running` : "Counting starts now. Leave PulseOps running to build up totals.",
    h("div", { class: "cards" }, card("Today", sumFrom(1)), card("Last 7 days", sumFrom(7)), card("Last 30 days", sumFrom(30)), card("Everything tracked", all)),
    h("div", { class: "legend" }, h("span", {}, h("i", { class: "l-down" }), "Downloaded"), h("span", {}, h("i", { class: "l-up" }), "Uploaded")), chart);
}

const appUsageState = { days: 1 };
async function appUsagePanel(): Promise<HTMLElement> {
  const data = await call("appUsage", { days: appUsageState.days }).catch(() => ({ supported: false, note: "Could not read per-app data.", rows: [] as AppUsageRow[] }));
  const select = h("select", { class: "select", "aria-label": "Period", onchange: (e: Event) => { appUsageState.days = Number((e.target as HTMLSelectElement).value); void refreshAppUsage(); } },
    ...[["Today", 1], ["Last 7 days", 7], ["Last 30 days", 30]].map(([label, value]) => h("option", { value: String(value), selected: value === appUsageState.days }, String(label))));
  const maxTotal = Math.max(1, ...data.rows.map((r) => r.rx + r.tx));
  const body = data.supported ? filterableTable<AppUsageRow>([
    { key: "name", label: "App" },
    { key: "rx", label: "Downloaded", num: true, render: (r) => bytes(r.rx) }, { key: "tx", label: "Uploaded", num: true, render: (r) => bytes(r.tx) },
    { key: "total", label: "Total", num: true, render: (r) => bytes(r.rx + r.tx) },
    { key: "bar", label: "", render: (r) => { const i = h("i"); i.style.width = `${Math.max(2, ((r.rx + r.tx) / maxTotal) * 100)}%`; return h("div", { class: "sizebar" }, i); } }
  ], data.rows, "Filter apps", { empty: "No traffic recorded for this period yet." }) : null;
  const holder = h("section", { class: "panel", id: "app-usage" });
  holder.append(h("div", { class: "panel-head" }, h("div", {}, h("h2", {}, "Data used by app"), h("p", {}, data.note)), h("div", { class: "panel-tools" }, select)));
  if (body) holder.append(body);
  return holder;
}
async function refreshAppUsage(): Promise<void> {
  const current = document.querySelector("#app-usage");
  if (current) current.replaceWith(await appUsagePanel());
}

interface SpeedResult { t: number; down: number; up: number; latency: number }
function speedPanel(): HTMLElement {
  const stored = (): SpeedResult[] => { try { return JSON.parse(localStorage.getItem("pulseops-speed") ?? "[]") as SpeedResult[]; } catch { return []; } };
  const results = h("div", { class: "cards" });
  const history = h("div");
  const draw = (): void => {
    const list = stored();
    const latest = list[0];
    results.replaceChildren(...(latest ? [
      h("div", { class: "card-mini" }, h("span", { class: "muted" }, "Download"), h("strong", { class: "down" }, `${latest.down} Mbps`)),
      h("div", { class: "card-mini" }, h("span", { class: "muted" }, "Upload"), h("strong", { class: "up" }, `${latest.up} Mbps`)),
      h("div", { class: "card-mini" }, h("span", { class: "muted" }, "Delay (latency)"), h("strong", {}, `${latest.latency} ms`))
    ] : [h("p", { class: "muted" }, "No test yet.")]));
    history.replaceChildren(list.length > 1 ? table<SpeedResult>([{ key: "t", label: "When", render: (r) => new Date(r.t).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) }, { key: "down", label: "Download", num: true, render: (r) => `${r.down} Mbps` }, { key: "up", label: "Upload", num: true, render: (r) => `${r.up} Mbps` }, { key: "latency", label: "Delay", num: true, render: (r) => `${r.latency} ms` }], list.slice(1, 6)) : "");
  };
  const status = h("p", { class: "muted" });
  const run = h("button", { class: "btn primary", onclick: () => {
    run.disabled = true;
    status.textContent = "Testing. This takes about 20 seconds…";
    call("speedTest", {}).then((r) => {
      if (r.cancelled || r.downloadMbps === undefined) { status.textContent = ""; return; }
      localStorage.setItem("pulseops-speed", JSON.stringify([{ t: Date.now(), down: r.downloadMbps, up: r.uploadMbps ?? 0, latency: r.latencyMs ?? 0 }, ...stored()].slice(0, 20)));
      status.textContent = `Done. Used about ${r.usedMb} MB with ${r.server}.`;
      draw();
    }).catch(() => { status.textContent = "The test could not finish. Check your connection."; }).finally(() => { run.disabled = false; });
  } }, icon("zap"), "Run speed test");
  draw();
  return panel("Internet speed test", "Runs about 20 seconds, uses roughly 50 to 100 MB on a fast connection (less on a slow one) and contacts Cloudflare's public speed server only when you click. Nothing about you is sent.", h("div", { class: "toolbar" }, run, status), results, history);
}

/* ---------- Network ---------- */
async function networkLoad(): Promise<void> {
  const root = $("#tab-network");
  try {
    const [ifaces, listening, established, usage] = await Promise.all([call("interfaces", {}), call("connections", { state: "LISTEN" }), call("connections", { state: "ESTABLISHED" }), call("netUsage", {}).catch(() => ({ supported: false, note: "Per-app traffic could not be read.", rows: [] as NetUsageRow[] }))]);
    const host = h("input", { class: "grow", placeholder: "example.com or 8.8.8.8", maxLength: 253 });
    const out = h("pre", { class: "out" }, "Results appear here.");
    const tool = async (name: "ping" | "lookup"): Promise<void> => {
      out.textContent = "Working…";
      try {
        if (name === "ping") out.textContent = (await call("ping", { host: host.value })).output;
        else out.textContent = (await call("lookup", { host: host.value })).addresses.join("\n");
      } catch { out.textContent = "Failed."; }
    };
    const conn = (withRemote: boolean): Column<Connection>[] => [{ key: "process", label: "Process", render: (c) => c.process || "—" }, { key: "pid", label: "ID", num: true }, { key: "local", label: "This computer" }, ...(withRemote ? [{ key: "remote", label: "Connected to" }] : [])];
    const dataTotals = await call("dataUsage", {}).catch(() => ({ days: [] as UsageDay[], since: "" }));
    const appsPanel = await appUsagePanel();
    root.replaceChildren(
      liveSpeedPanel(), usagePanel(dataTotals), appsPanel, speedPanel(),
      panel("Test a connection", "Check that a website or server can be reached", h("div", { class: "toolbar" }, host, h("button", { class: "ghost small", onclick: () => void tool("ping") }, "Ping"), h("button", { class: "ghost small", onclick: () => void tool("lookup") }, "Find address")), out),
      panel("Internet use by app", usage.note, usage.supported ? table<NetUsageRow>([{ key: "name", label: "App" }, { key: "pid", label: "ID", num: true }, { key: "inBytes", label: "Received", num: true, render: (u) => bytes(u.inBytes) + "/s" }, { key: "outBytes", label: "Sent", num: true, render: (u) => bytes(u.outBytes) + "/s" }], usage.rows.filter((u) => u.inBytes + u.outBytes > 0).slice(0, 25), { empty: "No traffic in the last second." }) : null),
      panel("Network adapters", `${ifaces.length} addresses`, filterableTable<NetInterface>([{ key: "name", label: "Adapter" }, { key: "family", label: "Type" }, { key: "address", label: "Address" }, { key: "mac", label: "Hardware ID" }, { key: "internal", label: "Internal only", render: (r) => (r.internal ? "yes" : "") }], ifaces, "Filter adapters")),
      panel("Apps accepting connections", "Programs waiting for other computers or apps to connect", filterableTable(conn(false), listening, "Filter by app or port", { empty: "No listening ports found." })),
      panel("Connected right now", `${established.length} open connections`, filterableTable(conn(true), established, "Filter by app or address", { empty: "No active connections." })),
      h("div", { class: "toolbar" }, h("button", { class: "ghost small", onclick: () => void networkLoad() }, icon("refresh"), "Refresh")));
  } catch { /* toast shown */ }
}

/* ---------- Startup ---------- */
async function startupLoad(): Promise<void> {
  const root = $("#tab-startup");
  try {
    const items = await call("startupItems", {});
    const remove = (i: StartupItem) => () => {
      call("removeStartup", { id: i.id }).then((r) => { if (r.removed) { toast(`${i.name} removed from startup.`); void startupLoad(); } }).catch(() => { /* toast shown */ });
    };
    const svc = await call("services", {}).catch(() => ({ kind: "services", supported: false, rows: [] as ServiceRow[] }));
    root.replaceChildren(panel("Opens at sign-in", "Programs that start by themselves. Removing one can be undone from the Trash on Mac and Linux.",
      filterableTable<StartupItem>([{ key: "name", label: "Name" }, { key: "kind", label: "Type" }, { key: "scope", label: "For" },
        { key: "act", label: "", render: (i) => (i.removable ? h("button", { class: "ghost small danger", onclick: remove(i) }, "Remove") : h("span", { class: "muted" }, "Needs admin")) }], items, "Filter startup items", { empty: "No startup items found." })),
      panel("Background services", svc.supported ? `${svc.rows.length} listed (${svc.kind}). View only.` : "Not available on this system.",
        svc.supported ? filterableTable<ServiceRow>([{ key: "name", label: "Name" }, { key: "state", label: "State" }, { key: "detail", label: "Details" }], svc.rows.slice().sort((a, b) => (a.state === "running" ? 0 : 1) - (b.state === "running" ? 0 : 1) || a.name.localeCompare(b.name)), "Filter services, e.g. running") : null));
  } catch { /* toast shown */ }
}

/* ---------- Treemap ---------- */
interface Tile extends SizeRow { x: number; y: number; w: number; h: number }

function treemap(items: SizeRow[], width: number, height: number): Tile[] {
  const total = items.reduce((sum, i) => sum + i.bytes, 0) || 1;
  const nodes = items.filter((i) => i.bytes > 0).sort((a, b) => b.bytes - a.bytes).map((item) => ({ item, area: (item.bytes / total) * width * height }));
  const out: Tile[] = [];
  let x = 0, y = 0, w = width, h = height;
  let row: typeof nodes = [];
  const sum = (r: typeof nodes): number => r.reduce((s, n) => s + n.area, 0);
  const worst = (r: typeof nodes, side: number): number => {
    const s = sum(r);
    const areas = r.map((n) => n.area);
    return Math.max((side * side * Math.max(...areas)) / (s * s), (s * s) / (side * side * Math.min(...areas)));
  };
  const place = (r: typeof nodes): void => {
    const s = sum(r);
    if (w >= h) {
      const cw = s / h;
      let cy = y;
      for (const n of r) { const ch = n.area / cw; out.push({ ...n.item, x, y: cy, w: cw, h: ch }); cy += ch; }
      x += cw; w -= cw;
    } else {
      const rh = s / w;
      let cx = x;
      for (const n of r) { const cw = n.area / rh; out.push({ ...n.item, x: cx, y, w: cw, h: rh }); cx += cw; }
      y += rh; h -= rh;
    }
  };
  for (const n of nodes) {
    const side = Math.min(w, h);
    const next = [...row, n];
    if (!row.length || worst(next, side) <= worst(row, side)) row = next;
    else { place(row); row = [n]; }
  }
  if (row.length) place(row);
  return out;
}

/* ---------- Storage ---------- */
interface FinderState { busy: boolean; kind: "large" | "dups"; large?: OpMap["largeFiles"]["result"]; dups?: OpMap["duplicates"]["result"]; picked: Set<string> }
const storage: { targets: CleanupTarget[] | null; dir: string | null; data: { path: string; rows: SizeRow[] } | null; selected: Set<string>; view: "list" | "map"; root: string; minBytes: number; finder: FinderState | null } = { targets: null, dir: null, data: null, selected: new Set(), view: "list", root: "", minBytes: 10485760, finder: null };

async function runFinder(kind: "large" | "dups"): Promise<void> {
  const root = storage.root || files.host.dirs.downloads;
  storage.finder = { busy: true, kind, picked: new Set() };
  storageRender();
  try {
    if (kind === "large") storage.finder = { busy: false, kind, large: await call("largeFiles", { root, minBytes: storage.minBytes }), picked: new Set() };
    else storage.finder = { busy: false, kind, dups: await call("duplicates", { root, minBytes: storage.minBytes }), picked: new Set() };
  } catch { storage.finder = null; }
  storageRender();
}

function finderSections(): HTMLElement[] {
  const dirs = files.host.dirs;
  const root = storage.root || dirs.downloads;
  const rootSelect = h("select", { onchange: (e: Event) => { storage.root = (e.target as HTMLSelectElement).value; } },
    ...[["Downloads", dirs.downloads], ["Documents", dirs.documents], ["Desktop", dirs.desktop], ["Home folder", dirs.home]].map(([label, value]) => h("option", { value: value ?? "", selected: value === root }, label ?? "")));
  const sizeSelect = h("select", { onchange: (e: Event) => { storage.minBytes = Number((e.target as HTMLSelectElement).value); } },
    ...[["Larger than 1 MB", 1048576], ["Larger than 10 MB", 10485760], ["Larger than 100 MB", 104857600]].map(([label, value]) => h("option", { value: String(value), selected: value === storage.minBytes }, String(label))));
  const finder = storage.finder;
  const out: HTMLElement[] = [panel("Find big and duplicate files", "Scans one folder for up to about 25 seconds. Duplicates are matched by what is inside, not by name.",
    h("div", { class: "toolbar" }, rootSelect, sizeSelect,
      h("button", { class: "ghost small", disabled: Boolean(finder?.busy), onclick: () => void runFinder("large") }, "Find big files"),
      h("button", { class: "ghost small", disabled: Boolean(finder?.busy), onclick: () => void runFinder("dups") }, "Find duplicates")),
    finder?.busy ? h("p", { class: "muted" }, "Scanning…") : null)];
  if (!finder || finder.busy) return out;
  const trashPicked = (): void => {
    const paths = [...finder.picked];
    if (finder.kind === "dups" && finder.dups) {
      const emptied = finder.dups.groups.some((g) => g.files.every((f) => finder.picked.has(f.path)));
      if (emptied) { toast("Keep at least one copy in every group."); return; }
    }
    call("trash", { paths }).then((r) => { if (r.moved) toast(`Moved ${r.moved} to the ${trashName()}.`); storage.targets = null; void runFinder(finder.kind); }).catch(() => { /* toast shown */ });
  };
  const trashButton = (): HTMLElement => h("button", { class: "ghost small danger", disabled: !finder.picked.size, onclick: trashPicked }, finder.picked.size ? `Move ${finder.picked.size} to ${trashName()}` : `Move selected to ${trashName()}`);
  const check = (p: string) => h("input", { type: "checkbox", checked: finder.picked.has(p), "aria-label": "Select", onchange: (e: Event) => { (e.target as HTMLInputElement).checked ? finder.picked.add(p) : finder.picked.delete(p); storageRender(); } });
  if (finder.kind === "large" && finder.large) {
    out.push(panel("Biggest files", `${finder.large.scanned} files over ${bytes(storage.minBytes)} found${finder.large.partial ? " (scan stopped early)" : ""}`,
      table<FoundFile>([{ key: "sel", label: "", render: (f) => check(f.path) }, { key: "path", label: "File" }, { key: "bytes", label: "Size", num: true, render: (f) => bytes(f.bytes) }, { key: "mtime", label: "Modified", render: (f) => new Date(f.mtime).toLocaleDateString() }], finder.large.files, { isSelected: (f) => finder.picked.has(f.path), empty: "No large files found." }),
      h("div", { class: "toolbar" }, trashButton())));
  }
  if (finder.kind === "dups" && finder.dups) {
    const d = finder.dups;
    const rows: { path: string; mtime: number; bytes: number; head: string }[] = [];
    for (const g of d.groups) g.files.forEach((f, i) => rows.push({ ...f, bytes: g.bytes, head: i === 0 ? `${g.files.length} identical copies, ${bytes(g.bytes)} each` : "" }));
    const autoPick = (): void => { finder.picked.clear(); for (const g of d.groups) g.files.slice(1).forEach((f) => finder.picked.add(f.path)); storageRender(); };
    out.push(panel("Duplicate files", `${d.groups.length} groups, ${bytes(d.reclaimable)} reclaimable${d.partial ? " (scan stopped early)" : ""}. The oldest copy is kept when you use Select extra copies.`,
      h("div", { class: "toolbar" }, h("button", { class: "ghost small", disabled: !d.groups.length, onclick: autoPick }, "Select extra copies (keep oldest)"), trashButton()),
      table<(typeof rows)[number]>([{ key: "sel", label: "", render: (f) => check(f.path) }, { key: "head", label: "Group", render: (f) => f.head }, { key: "path", label: "File" }, { key: "mtime", label: "Modified", render: (f) => new Date(f.mtime).toLocaleDateString() }], rows, { isSelected: (f) => finder.picked.has(f.path), empty: "No duplicates found." })));
  }
  return out;
}

interface DiskResult { t: number; write: number; latency: number }
let diskNode: HTMLElement | null = null;
function diskPanel(): HTMLElement {
  if (diskNode) return diskNode;
  const holder = h("section", { class: "panel", id: "disk-panel" });
  const forecast = h("div", { class: "cards" });
  const speed = h("div", { class: "cards" });
  const status = h("p", { class: "muted" });
  const stored = (): DiskResult[] => { try { return JSON.parse(localStorage.getItem("pulseops-disk") ?? "[]") as DiskResult[]; } catch { return []; } };
  const drawSpeed = (): void => {
    const last = stored()[0];
    speed.replaceChildren(...(last ? [
      h("div", { class: "card-mini" }, h("span", { class: "muted" }, "Write speed"), h("strong", {}, `${last.write.toLocaleString()} MB/s`), h("span", { class: "muted" }, new Date(last.t).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }))),
      h("div", { class: "card-mini" }, h("span", { class: "muted" }, "Small write delay"), h("strong", {}, `${last.latency} ms`), h("span", { class: "muted" }, "per 4 KB write"))
    ] : [h("p", { class: "muted" }, "No test yet.")]));
  };
  drawSpeed();
  const run = h("button", { class: "btn", onclick: () => {
    run.disabled = true;
    status.textContent = "Testing. This takes a few seconds…";
    call("diskSpeed", {}).then((r) => {
      if (r.cancelled || r.writeMBps === undefined) { status.textContent = ""; return; }
      localStorage.setItem("pulseops-disk", JSON.stringify([{ t: Date.now(), write: r.writeMBps, latency: r.syncLatencyMs ?? 0 }, ...stored()].slice(0, 20)));
      status.textContent = `Wrote ${r.testedMb} MB to ${r.folder}. The result is approximate: it uses one sequential write.`;
      drawSpeed();
    }).catch(() => { status.textContent = ""; }).finally(() => { run.disabled = false; });
  } }, "Test disk speed");
  call("diskForecast", {}).then((f) => {
    const when = f.daysLeft === null ? null : f.daysLeft > 365 ? "more than a year" : f.daysLeft >= 60 ? `about ${Math.round(f.daysLeft / 30)} months` : `about ${f.daysLeft} day${f.daysLeft === 1 ? "" : "s"}`;
    forecast.replaceChildren(
      h("div", { class: "card-mini" }, h("span", { class: "muted" }, "Disk used now"), h("strong", {}, `${f.current}%`)),
      h("div", { class: "card-mini" }, h("span", { class: "muted" }, "Estimated time until full"), h("strong", {}, !f.ready ? "Not enough data" : when ?? "Not filling up"), h("span", { class: "muted" }, f.ready && f.daysLeft !== null ? `${f.note} Confidence: ${f.confidence}.` : f.note)));
  }).catch(() => { /* toast shown */ });
  holder.append(h("div", { class: "panel-head" }, h("div", {}, h("h2", {}, "Disk speed and when it fills up"), h("p", {}, "The forecast uses your recorded history. The speed test writes a temporary file and deletes it."))), forecast, speed, h("div", { class: "toolbar" }, run), status);
  diskNode = holder;
  return holder;
}

async function storageLoad(): Promise<void> {
  const root = $("#tab-storage");
  if (!storage.targets) root.replaceChildren(panel("Storage", "Measuring cleanup candidates…"));
  try {
    storage.targets ??= await call("targets", {});
    storageRender();
  } catch { /* toast shown */ }
}

async function analyze(dir: string): Promise<void> {
  storage.dir = dir;
  storage.selected.clear();
  storage.data = null;
  storageRender();
  try { storage.data = await call("sizes", { path: dir }); } catch { storage.dir = null; }
  storageRender();
}

function treemapView(rows: SizeRow[], dir: string, child: (dir: string, name: string) => string): HTMLElement {
  const tiles = treemap(rows.slice(0, 80), 1000, 420);
  const wrap = h("div", { class: "treemap" });
  tiles.forEach((tile, index) => {
    const node = h("div", { class: `tile ${tile.dir ? "dir" : ""}`, title: `${tile.name}: ${bytes(tile.bytes)}${tile.dir ? " (click to open)" : ""}`,
      style: `left:${(tile.x / 1000) * 100}%;top:${(tile.y / 420) * 100}%;width:${(tile.w / 1000) * 100}%;height:${(tile.h / 420) * 100}%;--shade:${(index % 5) * 6}%`,
      onclick: () => { if (tile.dir) void analyze(child(dir, tile.name)); } });
    if (tile.w > 60 && tile.h > 34) node.append(h("strong", {}, tile.name), h("span", {}, bytes(tile.bytes)));
    wrap.append(node);
  });
  return wrap;
}

function storageRender(): void {
  const root = $("#tab-storage");
  const targets = storage.targets ?? [];
  const max = Math.max(1, ...(storage.data?.rows.map((r) => r.bytes) ?? [1]));
  const sep = files.host.sep;
  const child = (dir: string, name: string): string => (dir.endsWith(sep) ? dir + name : dir + sep + name);
  const cards = h("div", { class: "cards" }, ...targets.map((t) => h("div", { class: "card-mini" }, h("span", { class: "muted" }, t.label), h("strong", {}, t.missing ? "—" : (t.partial ? "≥ " : "") + bytes(t.bytes)), h("button", { class: "ghost small", disabled: Boolean(t.missing), onclick: () => void analyze(t.path) }, "Open"))));
  const chosen = storage.data ? storage.data.rows.filter((r) => storage.selected.has(r.name)) : [];
  const total = chosen.reduce((sum, r) => sum + r.bytes, 0);
  const sections: HTMLElement[] = [panel("What is filling your disk", `Nothing is removed until you confirm, and removed items go to the ${trashName()}.`, cards,
    h("div", { class: "toolbar" }, h("button", { class: "ghost small", onclick: () => { storage.targets = null; storage.data = null; storage.dir = null; void storageLoad(); } }, icon("refresh"), "Re-measure"), h("button", { class: "ghost small", onclick: () => void analyze(files.host.dirs.home) }, "Open home folder")))];
  sections.push(diskPanel());
  sections.push(...finderSections());
  const dir = storage.dir;
  if (dir) {
    const columns: Column<SizeRow>[] = [
      { key: "sel", label: "", render: (r) => h("input", { type: "checkbox", checked: storage.selected.has(r.name), "aria-label": "Select", onchange: (e: Event) => { (e.target as HTMLInputElement).checked ? storage.selected.add(r.name) : storage.selected.delete(r.name); storageRender(); } }) },
      { key: "name", label: "Name", render: (r) => h("span", { class: `name-cell ${r.dir ? "dir" : ""}`, onclick: () => { if (r.dir) void analyze(child(dir, r.name)); } }, icon(r.dir ? "folder" : "file"), r.name) },
      { key: "bytes", label: "Size", num: true, render: (r) => (r.partial ? "≥ " : "") + bytes(r.bytes) },
      { key: "bar", label: "", render: (r) => h("div", { class: "sizebar" }, h("i", { style: `width:${Math.max(2, (r.bytes / max) * 100)}%` })) }
    ];
    const trashSelected = (): void => {
      call("trash", { paths: chosen.map((c) => child(dir, c.name)) }).then(async (r) => { if (r.moved) toast(`Freed about ${bytes(total)}.`); storage.targets = null; await analyze(dir); }).catch(() => { /* toast shown */ });
    };
    sections.push(panel(dir, storage.data ? "Largest first. Sizes for very large folders may be approximate." : "Measuring…",
      storage.data ? h("div", { class: "toolbar" }, h("div", { class: "ranges" }, h("button", { class: storage.view === "list" ? "active" : "", onclick: () => { storage.view = "list"; storageRender(); } }, "List"), h("button", { class: storage.view === "map" ? "active" : "", onclick: () => { storage.view = "map"; storageRender(); } }, "Map"))) : null,
      storage.data ? (storage.view === "map" ? treemapView(storage.data.rows, dir, child) : table(columns, storage.data.rows, { isSelected: (r) => storage.selected.has(r.name), empty: "Empty." })) : null,
      h("div", { class: "toolbar" }, h("button", { class: "ghost small danger", disabled: !chosen.length, onclick: trashSelected }, chosen.length ? `Move ${chosen.length} to Trash (${bytes(total)})` : "Move selected to Trash"))));
  }
  root.replaceChildren(...sections);
}

/* ---------- Tabs ---------- */

/* ---------- Battery ---------- */
function miniChart(points: { t: number; v: number; on?: boolean }[], label: string): HTMLElement {
  const ns = "http://www.w3.org/2000/svg";
  const w = 800, hgt = 160;
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${w} ${hgt}`);
  svg.setAttribute("class", "minichart");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", label);
  for (const v of [0, 50, 100]) {
    const line = document.createElementNS(ns, "line");
    line.setAttribute("x1", "0"); line.setAttribute("x2", String(w)); line.setAttribute("y1", String(hgt - (v / 100) * hgt)); line.setAttribute("y2", String(hgt - (v / 100) * hgt)); line.setAttribute("class", "grid");
    svg.append(line);
  }
  if (points.length > 1) {
    const t0 = points[0]!.t, span = Math.max(1, points[points.length - 1]!.t - t0);
    const xy = (p: { t: number; v: number }): string => `${(((p.t - t0) / span) * w).toFixed(1)},${(hgt - (Math.min(100, Math.max(0, p.v)) / 100) * hgt).toFixed(1)}`;
    const area = document.createElementNS(ns, "path");
    area.setAttribute("d", `M${xy(points[0]!)} ${points.slice(1).map((p) => `L${xy(p)}`).join(" ")} L${w},${hgt} L0,${hgt} Z`);
    area.setAttribute("class", "area");
    const poly = document.createElementNS(ns, "polyline");
    poly.setAttribute("points", points.map(xy).join(" "));
    poly.setAttribute("class", "line");
    svg.append(area, poly);
  }
  return svg as unknown as HTMLElement;
}

async function batteryLoad(): Promise<void> {
  const root = $("#tab-battery");
  try {
    const data = await call("battery", { hours: 24 });
    const info = data.info;
    if (!info.present) { root.replaceChildren(panel("Battery", "No battery was found on this computer.")); return; }
    const time = (mins: number): string => `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, "0")}m`;
    const cards = h("div", { class: "cards" },
      h("div", { class: "card-mini" }, h("span", { class: "muted" }, "Charge"), h("strong", {}, `${info.percent}%`), h("span", { class: "muted" }, info.state === "discharging" && info.minutesRemaining ? `${time(info.minutesRemaining)} left` : info.state)),
      ...(info.healthPct !== null ? [h("div", { class: "card-mini" }, h("span", { class: "muted" }, "Battery health"), h("strong", {}, `${info.healthPct}%`), h("span", { class: "muted" }, "of original capacity"))] : []),
      ...(info.cycles !== null ? [h("div", { class: "card-mini" }, h("span", { class: "muted" }, "Charge cycles"), h("strong", {}, String(info.cycles)))] : []),
      ...(info.tempC !== null ? [h("div", { class: "card-mini" }, h("span", { class: "muted" }, "Temperature"), h("strong", {}, `${info.tempC.toFixed(1)} °C`))] : []));
    const chart = data.points.length > 1 ? miniChart(data.points.map((p) => ({ t: p.t, v: p.pct, on: p.charging })), "Battery charge over the last 24 hours") : h("p", { class: "muted" }, "Collecting battery history. A chart appears after a few minutes.");
    const max = Math.max(1, ...data.apps.map((a) => a.avg));
    const drain = data.appsSupported
      ? (data.apps.length ? table<{ name: string; avg: number }>([
          { key: "name", label: "App" },
          { key: "avg", label: "Average energy impact", num: true, render: (r) => r.avg.toFixed(1) },
          { key: "bar", label: "", render: (r) => h("div", { class: "sizebar" }, h("i", { style: `width:${Math.max(2, (r.avg / max) * 100)}%` })) }
        ], data.apps) : h("p", { class: "muted" }, "Collected while running on battery. Unplug your charger for a few minutes to start."))
      : h("p", { class: "muted" }, "Per-app battery use is available on macOS.");
    root.replaceChildren(
      panel("Battery", "Updated every minute", cards),
      panel("Charge over the last 24 hours", "Drops while unplugged, rises while charging", chart),
      panel("What drains your battery", `Average energy impact while on battery, last ${data.days === 1 ? "day" : `${data.days} days`}. Higher means more drain.`, drain));
  } catch { /* toast shown */ }
}

async function batteryProbe(): Promise<void> {
  try {
    const data = await api.op("battery", { hours: 1 });
    const button = document.querySelector<HTMLElement>("#nav-battery");
    if (button) button.hidden = !data.info.present;
  } catch { /* no battery page */ }
}
void batteryProbe();

/* ---------- Settings ---------- */
async function settingsLoad(): Promise<void> {
  const root = $("#tab-settings");
  try {
    const prefs = await call("getPrefs", {});
    const save = (change: Partial<Prefs>): void => {
      Object.assign(prefs, change);
      call("setPrefs", { prefs }).then((saved) => { Object.assign(prefs, saved); toast("Saved."); }).catch(() => { void settingsLoad(); });
    };
    const row = (title: string, hint: string, control: HTMLElement): HTMLElement => h("div", { class: "setting-row" }, h("div", {}, h("strong", {}, title), h("p", { class: "muted" }, hint)), control);
    const toggle = (value: boolean, onChange: (next: boolean) => void, label: string): HTMLElement => h("input", { type: "checkbox", checked: value, "aria-label": label, onchange: (e: Event) => onChange((e.target as HTMLInputElement).checked) });
    const hours = (value: number, onChange: (next: number) => void, label: string): HTMLElement => h("select", { class: "select", "aria-label": label, onchange: (e: Event) => onChange(Number((e.target as HTMLSelectElement).value)) },
      ...Array.from({ length: 24 }, (_, i) => h("option", { value: String(i), selected: i === value }, `${String(i).padStart(2, "0")}:00`)));
    const keep = h("select", { class: "select", "aria-label": "Days of history", onchange: (e: Event) => save({ retentionDays: Number((e.target as HTMLSelectElement).value) }) },
      ...[1, 3, 7, 14, 30].map((d) => h("option", { value: String(d), selected: d === prefs.retentionDays }, d === 1 ? "1 day" : `${d} days`)));
    root.replaceChildren(
      panel("Notifications", "When PulseOps may interrupt you",
        row("Show notifications", "Alerts, rule actions and memory leak warnings.", toggle(prefs.notifications, (v) => save({ notifications: v }), "Show notifications")),
        row("Quiet hours", "No notifications during this window. Everything is still recorded in the history of changes.", h("span", { class: "inline" }, toggle(prefs.quietEnabled, (v) => save({ quietEnabled: v }), "Quiet hours"), " from ", hours(prefs.quietStart, (v) => save({ quietStart: v }), "Quiet from"), " to ", hours(prefs.quietEnd, (v) => save({ quietEnd: v }), "Quiet until")))),
      panel("History and startup", "What PulseOps keeps and when it runs",
        row("Keep history for", "Longer history lets you look further back and uses a little more disk space.", keep),
        row("Open at login", "Start PulseOps in the menu bar when you sign in.", toggle(prefs.launchAtLogin, (v) => save({ launchAtLogin: v }), "Open at login")),
        row("Weekly report", "Save a PDF health report to Documents/PulseOps Reports once a week.", toggle(prefs.weeklyReport, (v) => save({ weeklyReport: v }), "Weekly report"))),
      panel("Move your setup", "Export your alert limits, rules and preferences to a file, or load them on another computer.",
        h("div", { class: "toolbar" },
          h("button", { class: "ghost small", onclick: () => { call("exportSettings", {}).then((r) => { if (r.path) toast("Settings exported."); }).catch(() => { /* toast shown */ }); } }, "Export settings"),
          h("button", { class: "ghost small", onclick: () => { call("importSettings", {}).then((r) => { if (r.rules !== undefined) { toast("Settings imported."); void settingsLoad(); } }).catch(() => { /* toast shown */ }); } }, "Import settings"))));
  } catch { /* toast shown */ }
}

/* ---------- Automation ---------- */
async function automationLoad(): Promise<void> {
  const root = $("#tab-automation");
  try {
    const [rules, log] = await Promise.all([call("listRules", {}), call("auditLog", {})]);
    const field = (label: string, control: HTMLElement): HTMLElement => h("label", {}, label, control);
    const name = h("input", { placeholder: "Runaway browser", maxLength: 60 });
    const metric = h("select", {}, h("option", { value: "cpu" }, "CPU"), h("option", { value: "memory" }, "Memory"), h("option", { value: "disk" }, "Disk"));
    const threshold = h("input", { type: "number", min: 1, max: 100, value: "90" });
    const seconds = h("input", { type: "number", min: 10, max: 86400, value: "300" });
    const action = h("select", {}, h("option", { value: "notify" }, "Notify me"), h("option", { value: "quit-process" }, "Close an app"));
    const proc = h("input", { placeholder: "Exact name, e.g. Google Chrome", maxLength: 80 });
    const sync = (): void => { proc.disabled = action.value !== "quit-process"; };
    action.addEventListener("change", sync);
    sync();
    const add = (): void => {
      call("saveRule", { rule: { name: name.value, metric: metric.value as AutomationRule["metric"], threshold: Number(threshold.value), forSeconds: Number(seconds.value), action: action.value as AutomationRule["action"], processName: proc.value, enabled: true } })
        .then((r) => { if (r.rule) { toast("Rule saved."); void automationLoad(); } }).catch(() => { /* toast shown */ });
    };
    const toggle = (rule: AutomationRule) => () => {
      call("saveRule", { rule: { ...rule, enabled: !rule.enabled } }).then((r) => { if (!r.cancelled) void automationLoad(); }).catch(() => { /* toast shown */ });
    };
    const remove = (rule: AutomationRule) => () => { call("deleteRule", { id: rule.id }).then(() => automationLoad()).catch(() => { /* toast shown */ }); };
    const presets: [string, AutomationRule["metric"], number, number][] = [["Warn me when disk is nearly full", "disk", 90, 600], ["Warn me when CPU stays very high", "cpu", 90, 300], ["Warn me when memory stays very high", "memory", 90, 600]];
    const quick = h("div", { class: "toolbar" }, h("span", { class: "muted" }, "Quick rules:"), ...presets.map(([label, m, limit, secs]) => h("button", { class: "ghost small", disabled: rules.some((r) => r.name === label), onclick: () => {
      call("saveRule", { rule: { name: label, metric: m, threshold: limit, forSeconds: secs, action: "notify", processName: "", enabled: true } }).then(() => { toast("Rule added."); void automationLoad(); }).catch(() => { /* toast shown */ });
    } }, label)));
    const sentence = h("p", { class: "muted" });
    const describe = (): void => { sentence.textContent = `${name.value || "This rule"} will ${action.value === "quit-process" ? `close ${proc.value || "the app"}` : "notify you"} when ${metric.options[metric.selectedIndex]?.text ?? ""} is above ${threshold.value}% for ${Math.round(Number(seconds.value) / 60 * 10) / 10} minutes.`; };
    for (const control of [name, metric, threshold, seconds, action, proc]) control.addEventListener("input", describe);
    describe();
    root.replaceChildren(
      panel("Rules", "Do something when CPU, memory or disk stays high. A rule waits 10 minutes before it can act again.", quick, sentence,
        h("div", { class: "rule-form" }, field("Name", name), field("Watch", metric), field("Goes above (%)", threshold), field("For (seconds)", seconds), field("Then", action), field("App to close", proc), h("button", { class: "primary", onclick: add }, "Add rule")),
        table<AutomationRule>([
          { key: "name", label: "Rule" },
          { key: "cond", label: "When", render: (r) => `${r.metric === "cpu" ? "CPU" : r.metric === "memory" ? "Memory" : "Disk"} is above ${r.threshold}% for ${r.forSeconds}s` },
          { key: "act", label: "Then", render: (r) => (r.action === "notify" ? "Notify me" : `Close ${r.processName}`) },
          { key: "on", label: "Status", render: (r) => (r.enabled ? "On" : "Off") },
          { key: "ctl", label: "", render: (r) => h("span", {}, h("button", { class: "ghost small", onclick: toggle(r) }, r.enabled ? "Turn off" : "Turn on"), " ", h("button", { class: "ghost small danger", onclick: remove(r) }, "Delete")) }
        ], rules, { empty: "No rules yet." })),
      panel("History of changes", "Everything PulseOps did for you, newest first", filterableTable<AuditEntry>([
        { key: "t", label: "When", render: (e) => new Date(e.t).toLocaleString() }, { key: "action", label: "Action" }, { key: "detail", label: "Details" }
      ], log, "Filter activity", { empty: "Nothing yet." })));
  } catch { /* toast shown */ }
}

/* ---------- Apps ---------- */
const appsState: { list: OpMap["apps"]["result"] | null; filter: string; open: { app: AppInfo; details: OpMap["appDetails"]["result"]; picked: Set<string> } | null } = { list: null, filter: "", open: null };

async function appsLoad(): Promise<void> {
  try { appsState.list ??= await call("apps", {}); appsRender(); } catch { /* toast shown */ }
}

async function inspectApp(app: AppInfo): Promise<void> {
  toast(`Looking for ${app.name} files…`);
  try {
    const details = await call("appDetails", { path: app.path });
    appsState.open = { app, details, picked: new Set(details.leftovers.map((l) => l.path)) };
    appsRender();
  } catch { /* toast shown */ }
}

function appsRender(): void {
  const root = $("#tab-apps");
  const list = appsState.list;
  if (!list) return;
  const needle = appsState.filter.toLowerCase();
  const rows = list.apps.filter((a) => !needle || a.name.toLowerCase().includes(needle));
  const existing = document.querySelector<HTMLInputElement>("#app-filter");
  const filterInput = existing ?? h("input", { id: "app-filter", class: "grow", type: "search", placeholder: "Filter apps", maxLength: 80, oninput: (e: Event) => { appsState.filter = (e.target as HTMLInputElement).value; appsRender(); } });
  const focused = document.activeElement === filterInput;
  const sections: HTMLElement[] = [];
  const open = appsState.open;
  if (open) {
    const total = open.details.bytes + open.details.leftovers.filter((l) => open.picked.has(l.path)).reduce((sum, l) => sum + l.bytes, 0);
    const uninstall = (): void => {
      call("uninstallApp", { path: open.app.path, leftovers: [...open.picked] }).then((r) => {
        if (r.cancelled) return;
        toast(`${open.app.name}: moved ${r.trashed ?? 0} item${r.trashed === 1 ? "" : "s"} to the ${trashName()}${r.failed ? `, ${r.failed} failed (it may need admin rights)` : ""}.`);
        appsState.open = null; appsState.list = null; void appsLoad();
      }).catch(() => { /* toast shown */ });
    };
    sections.push(panel(`Remove ${open.app.name}`, `${bytes(open.details.bytes)}${open.details.partial ? "+" : ""} app and ${open.details.leftovers.length} related item${open.details.leftovers.length === 1 ? "" : "s"} in your Library. Untick anything you want to keep.`,
      table<Leftover>([
        { key: "sel", label: "", render: (l) => h("input", { type: "checkbox", checked: open.picked.has(l.path), "aria-label": "Include", onchange: (e: Event) => { (e.target as HTMLInputElement).checked ? open.picked.add(l.path) : open.picked.delete(l.path); appsRender(); } }) },
        { key: "label", label: "Library item" }, { key: "bytes", label: "Size", num: true, render: (l) => bytes(l.bytes) }
      ], open.details.leftovers, { empty: "No leftover files found." }),
      h("div", { class: "toolbar" }, h("button", { class: "ghost small danger", onclick: uninstall }, `Move to ${trashName()} (${bytes(total)})`), h("button", { class: "ghost small", onclick: () => { appsState.open = null; appsRender(); } }, "Cancel"))));
  }
  const columns: Column<AppInfo>[] = [{ key: "name", label: "App" }, { key: "version", label: "Version" }, { key: "bundleId", label: "Identifier" },
    { key: "act", label: "", render: (a) => (a.path ? h("button", { class: "ghost small danger", onclick: () => void inspectApp(a) }, "Uninstall…") : "") }];
  sections.push(panel("Apps", list.supported ? `${list.apps.length} installed. ${list.note || "Removal also finds the files an app leaves in your Library."}` : list.note,
    h("div", { class: "toolbar" }, filterInput, list.note.includes("Windows") ? h("button", { class: "ghost small", onclick: () => void call("openAppSettings", {}) }, "Open Apps & features") : null),
    list.supported ? table(columns, rows, { empty: "No apps match." }) : null));
  root.replaceChildren(...sections);
  if (focused) filterInput.focus();
}

/* ---------- Health ---------- */

async function reviewPanels(): Promise<HTMLElement[]> {
  const data = await call("securityReview", {});
  const byProcess = new Map<string, { process: string; pid: number; ports: number[]; exposed: boolean }>();
  for (const p of data.ports) {
    const key = `${p.process}:${p.pid}`;
    const row = byProcess.get(key) ?? { process: p.process, pid: p.pid, ports: [], exposed: false };
    row.ports.push(p.port);
    row.exposed = row.exposed || p.exposed;
    byProcess.set(key, row);
  }
  const rows = [...byProcess.values()].sort((a, b) => Number(b.exposed) - Number(a.exposed) || a.process.localeCompare(b.process));
  const exposedCount = rows.filter((r) => r.exposed).length;
  const portText = (ports: number[]): string => [...new Set(ports)].sort((a, b) => a - b).slice(0, 8).join(", ") + (new Set(ports).size > 8 ? ` and ${new Set(ports).size - 8} more` : "");
  const portsPanel = panel("Open to your network", `${exposedCount} program${exposedCount === 1 ? " accepts" : "s accept"} connections from other devices. ${data.portsNote}`,
    rows.length ? table<(typeof rows)[number]>([
      { key: "process", label: "Program" },
      { key: "exposed", label: "Who can connect", render: (r) => h("span", { class: r.exposed ? "pill warn" : "pill ok" }, r.exposed ? "Other devices" : "This computer only") },
      { key: "ports", label: "Ports", render: (r) => portText(r.ports) }
    ], rows) : h("p", { class: "muted" }, "No listening programs were found."));
  const background = data.backgroundSupported
    ? panel("Background items to review", `${data.scanned} background items checked, ${data.background.length} worth a look. Removing items is done in the Startup tab.`,
        data.background.length ? table<BackgroundItem>([
          { key: "label", label: "Item" },
          { key: "scope", label: "Installed for" },
          { key: "issue", label: "Why it was flagged", render: (r) => h("span", { class: r.level === "warn" ? "pill warn" : "pill info" }, r.issue) },
          { key: "program", label: "Runs", render: (r) => r.program }
        ], data.background) : h("p", { class: "muted" }, "Everything checked looks normal."))
    : panel("Background items to review", null, h("p", { class: "muted" }, "Signature checks of background items are available on macOS. Use the Startup tab on this system."));
  return [portsPanel, background];
}

async function healthLoad(): Promise<void> {
  const root = $("#tab-health");
  if (!root.hasChildNodes()) root.replaceChildren(panel("Security checks", "Checking…"));
  try {
    const report = await call("health", {});
    const updates = h("p", { class: "muted" }, "");
    const checkUpdates = (): void => {
      updates.textContent = "Checking for updates. This can take up to a minute…";
      call("checkUpdates", {}).then((r) => { updates.textContent = r.updates.length ? `${r.updates.length} update${r.updates.length === 1 ? "" : "s"} available: ${r.updates.join(", ")}` : r.note; }).catch(() => { updates.textContent = "Could not check for updates."; });
    };
    const cards = h("div", { class: "cards" }, ...report.checks.map((c) => h("div", { class: `card-mini health ${c.status}` },
      h("span", { class: "muted" }, c.label), h("strong", {}, c.status === "ok" ? "Good" : c.status === "warn" ? "Needs attention" : "Could not check"), h("span", { class: "muted" }, c.detail),
      c.canOpenSettings ? h("button", { class: "ghost small", onclick: () => void call("openSecuritySettings", { id: c.id }).catch(() => { /* toast shown */ }) }, "Open settings") : null)));
    const warnings = report.checks.filter((c) => c.status === "warn").length;
    root.replaceChildren(
      panel("Security checks", warnings ? `${warnings} item${warnings === 1 ? " needs" : "s need"} attention.` : "Nothing needs attention.", cards,
        h("div", { class: "toolbar" }, h("button", { class: "ghost small", onclick: () => void healthLoad() }, icon("refresh"), "Re-check"), h("button", { class: "ghost small", onclick: checkUpdates }, "Check for updates")), updates),
      panel("Deeper review", "Checking open ports and background items…", skeleton()),
      panel("What this page cannot check", null, h("p", { class: "muted" }, "PulseOps only reads what your computer shows to a normal user, and opens the right settings page when something needs changing. Temperatures, fan speeds and deep disk tests need administrator access, which PulseOps never asks for.")));
    void reviewPanels().then((panels) => {
      const placeholder = [...root.children].find((c) => c.textContent?.startsWith("Deeper review"));
      if (placeholder && currentTab === "health") placeholder.replaceWith(...panels);
    }).catch(() => { /* toast shown */ });
  } catch { /* toast shown */ }
}

type Tab = "files" | "processes" | "network" | "startup" | "storage" | "automation" | "apps" | "health" | "settings" | "battery";
const loaders: Record<Tab, () => Promise<void>> = {
  files: async () => { if (!files.data) await filesLoad(files.host.dirs.home); },
  processes: () => procsLoad(),
  network: () => networkLoad(),
  startup: () => startupLoad(),
  storage: () => storageLoad(),
  automation: () => automationLoad(),
  apps: () => appsLoad(),
  health: () => healthLoad(),
  settings: () => settingsLoad(),
  battery: () => batteryLoad()
};

const pageInfo: Record<string, [string, string, string]> = {
  overview: ["Overview", "Live health of this computer", "layout"], processes: ["Activity", "Everything running right now", "cpu"], network: ["Network", "Who is connected, and how much they use", "globe"],
  files: ["Files", "Browse, search and tidy up", "folder"], apps: ["Apps", "Installed apps and clean removal", "grid"], startup: ["Startup", "What opens when you sign in, and background services", "power"],
  storage: ["Storage", "See what is filling your disk", "disk"], automation: ["Rules", "Let PulseOps act for you, and see what it did", "zap"], health: ["Security", "Is this computer safe and healthy?", "shield"], battery: ["Battery", "Charge, health and what drains it", "battery"], settings: ["Settings", "Notifications, history and startup", "gear"]
};
let currentTab = "overview";

function skeleton(): HTMLElement { return h("div", { class: "skeleton" }, h("i"), h("i"), h("i"), h("i")); }

function show(tab: string): void {
  currentTab = tab;
  const info = pageInfo[tab];
  if (info) { $("#page-title").textContent = info[0]; $("#page-sub").textContent = info[1]; }
  const view = document.querySelector<HTMLElement>(`#tab-${tab}`);
  if (view && tab !== "overview" && !view.hasChildNodes()) view.replaceChildren(panel(info?.[0] ?? tab, "Loading…", skeleton()));
  $(".views").scrollTop = 0;
  for (const button of document.querySelectorAll<HTMLElement>("#tabs button")) button.classList.toggle("active", button.dataset["tab"] === tab);
  for (const panelNode of document.querySelectorAll<HTMLElement>(".tab")) panelNode.classList.toggle("active", panelNode.id === `tab-${tab}`);
  clearInterval(procs.timer);
  if (tab === "processes") procs.timer = setInterval(() => void procsLoad(), 3000);
  void loaders[tab as Tab]?.();
}

/* ---------- Command palette and shortcuts ---------- */
interface Command { label: string; hint: string; icon: string; run: () => void }
const commands = (): Command[] => [
  ...Object.entries(pageInfo).map(([id, [title, sub, ic]]): Command => ({ label: `Go to ${title}`, hint: sub, icon: ic, run: () => show(id) })),
  { label: "Change theme", hint: "Auto, light or dark", icon: "sun", run: () => $("#theme").click() },
  { label: "Connect to a PulseOps server", hint: "Fleet mode", icon: "server", run: () => $("#server").click() },
  { label: "Refresh this view", hint: "Reload the current section", icon: "refresh", run: () => void loaders[currentTab as Tab]?.() }
];

const palette = $<HTMLDialogElement>("#palette");
const paletteInput = $<HTMLInputElement>("#palette-input");
const paletteList = $("#palette-list");
let paletteItems: Command[] = [];
let paletteIndex = 0;

function paletteDraw(): void {
  const needle = paletteInput.value.trim().toLowerCase();
  const rank = (c: Command): number => (c.label.toLowerCase().startsWith(needle) || c.label.toLowerCase().replace(/^go to /, "").startsWith(needle) ? 0 : c.label.toLowerCase().includes(needle) ? 1 : 2);
  paletteItems = commands().filter((c) => !needle || `${c.label} ${c.hint}`.toLowerCase().includes(needle)).sort((a, b) => rank(a) - rank(b));
  paletteIndex = Math.min(paletteIndex, Math.max(0, paletteItems.length - 1));
  paletteList.replaceChildren(...paletteItems.map((c, i) => {
    const li = h("li", { role: "option", "aria-selected": String(i === paletteIndex), onclick: () => { palette.close(); c.run(); }, onmousemove: () => { if (paletteIndex !== i) { paletteIndex = i; paletteDraw(); } } }, icon(c.icon), h("span", {}, c.label), h("small", {}, c.hint));
    return li;
  }));
  if (!paletteItems.length) paletteList.replaceChildren(h("li", {}, h("span", {}, "No matching command")));
}
function openPalette(): void { paletteInput.value = ""; paletteIndex = 0; paletteDraw(); palette.showModal(); paletteInput.focus(); }
paletteInput.addEventListener("input", () => { paletteIndex = 0; paletteDraw(); });
paletteInput.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown") { e.preventDefault(); paletteIndex = Math.min(paletteItems.length - 1, paletteIndex + 1); paletteDraw(); }
  else if (e.key === "ArrowUp") { e.preventDefault(); paletteIndex = Math.max(0, paletteIndex - 1); paletteDraw(); }
  else if (e.key === "Enter") { e.preventDefault(); const c = paletteItems[paletteIndex]; if (c) { palette.close(); c.run(); } }
});
palette.addEventListener("click", (e) => { if (e.target === palette) palette.close(); });
$("#palette-btn").addEventListener("click", openPalette);
const tabOrder = ["overview", "processes", "network", "files", "apps", "startup", "storage", "automation", "health"];
document.addEventListener("keydown", (e) => {
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === "k") { e.preventDefault(); if (palette.open) palette.close(); else openPalette(); return; }
  if (mod && /^[1-9]$/.test(e.key) && !palette.open) { const id = tabOrder[Number(e.key) - 1]; if (id) { e.preventDefault(); show(id); } }
});

$("#tabs").addEventListener("click", (event) => {
  const button = (event.target as HTMLElement).closest<HTMLElement>("button[data-tab]");
  if (button?.dataset["tab"]) show(button.dataset["tab"]);
});

api.op("hostInfo", {}).then((host) => { files.host = host; });
})();
