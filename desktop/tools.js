(() => {
const api = window.pulseOpsDesktop;
const $ = (selector, root = document) => root.querySelector(selector);

function h(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...kids.filter((kid) => kid !== null && kid !== undefined && kid !== false));
  return node;
}

function bytes(n) {
  if (!Number.isFinite(n)) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i += 1; }
  return `${n >= 100 || i === 0 ? n.toFixed(0) : n.toFixed(1)} ${units[i]}`;
}

let toastTimer;
function toast(message) {
  const node = $("#toast");
  node.textContent = message;
  node.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove("show"), 3600);
}

async function call(name, args) {
  try {
    return await api.op(name, args);
  } catch (error) {
    toast(String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (Error: )?/, ""));
    throw error;
  }
}

function ask(title, value = "") {
  const dialog = $("#ask");
  $("#ask-title").textContent = title;
  const input = $("#ask-input");
  input.value = value;
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "ok" && input.value.trim() ? input.value.trim() : null), { once: true });
    dialog.showModal();
    input.focus();
    input.select();
  });
}

function table(columns, rows, options = {}) {
  const head = h("tr", {}, ...columns.map((c) => {
    const th = h("th", { class: `${c.num ? "num" : ""} ${c.sort ? "sortable" : ""}` }, c.label + (options.sortKey === c.key ? (options.sortDir > 0 ? " ▲" : " ▼") : ""));
    if (c.sort) th.addEventListener("click", () => options.onSort?.(c.key));
    return th;
  }));
  const body = rows.map((row) => {
    const tr = h("tr", { class: options.isSelected?.(row) ? "sel" : "" }, ...columns.map((c) => {
      const cell = h("td", { class: c.num ? "num" : "" });
      const value = c.render ? c.render(row) : row[c.key];
      cell.append(value instanceof Node ? value : String(value ?? ""));
      return cell;
    }));
    return tr;
  });
  if (!rows.length) body.push(h("tr", {}, h("td", { colSpan: columns.length, class: "muted" }, options.empty ?? "Nothing to show.")));
  return h("div", { class: "scroll" }, h("table", { class: "data" }, h("thead", {}, head), h("tbody", {}, ...body)));
}

const panel = (title, subtitle, ...content) => h("section", { class: "panel" }, h("div", { class: "panel-head" }, h("div", {}, h("h2", {}, title), subtitle ? h("p", {}, subtitle) : null)), ...content);

/* ---------- Files ---------- */
const files = { cwd: null, data: null, selected: new Set(), host: null, results: null };

async function filesLoad(dir) {
  try {
    files.data = await call("listDir", { path: dir });
    files.cwd = files.data.path;
    files.selected.clear();
    files.results = null;
    filesRender();
  } catch { /* toast shown */ }
}

function joinPath(dir, name) {
  return dir.endsWith(files.host.sep) ? dir + name : dir + files.host.sep + name;
}

function selectedPaths() {
  if (files.results) return files.results.filter((r) => files.selected.has(r.path)).map((r) => r.path);
  return [...files.selected].map((name) => joinPath(files.cwd, name));
}

async function transfer(kind) {
  const paths = selectedPaths();
  if (!paths.length) return toast("Select items first.");
  const { path: folder } = await call("chooseFolder", {});
  if (!folder) return;
  let done = 0;
  for (const source of paths) {
    try { await call(kind === "copy" ? "copyItem" : "moveItem", { source, folder }); done += 1; } catch { break; }
  }
  if (done) toast(`${kind === "copy" ? "Copied" : "Moved"} ${done} item${done === 1 ? "" : "s"}.`);
  await filesLoad(files.cwd);
}

function filesRender() {
  const root = $("#tab-files");
  const d = files.data;
  const entries = files.results
    ? files.results.map((r) => ({ name: r.path, dir: r.dir, path: r.path }))
    : d.entries.slice().sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  const key = (row) => (files.results ? row.path : row.name);
  const one = () => selectedPaths().length === 1;
  const shortcuts = Object.entries({ Home: files.host.dirs.home, Desktop: files.host.dirs.desktop, Documents: files.host.dirs.documents, Downloads: files.host.dirs.downloads });
  const searchInput = h("input", { class: "grow", type: "search", placeholder: `Search inside ${files.cwd}`, maxLength: 100 });
  const runSearch = async () => {
    if (!searchInput.value.trim()) return filesLoad(files.cwd);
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
  const columns = [
    { key: "sel", label: "", render: (r) => h("input", { type: "checkbox", checked: files.selected.has(key(r)), "aria-label": "Select", onchange: (e) => { e.target.checked ? files.selected.add(key(r)) : files.selected.delete(key(r)); filesRender(); } }) },
    { key: "name", label: "Name", render: (r) => h("span", { class: `name-cell ${r.dir ? "dir" : ""}`, onclick: () => (r.dir ? filesLoad(files.results ? r.path : joinPath(files.cwd, r.name)) : api.op("openItem", { path: files.results ? r.path : joinPath(files.cwd, r.name) }).catch((err) => toast(String(err.message).replace(/^Error invoking remote method '[^']+': (Error: )?/, "")))) }, (r.dir ? "📁 " : "") + (files.results ? r.path : r.name)) }
  ];
  if (!files.results) columns.push({ key: "size", label: "Size", num: true, render: (r) => (r.dir ? "—" : bytes(r.size)) }, { key: "mtime", label: "Modified", render: (r) => new Date(r.mtime).toLocaleString() });
  root.replaceChildren(panel("Files", "Browse, search and organize. Deletions go to the " + (files.host.platform === "win32" ? "Recycle Bin" : "Trash") + " after you confirm.",
    h("div", { class: "toolbar" },
      ...shortcuts.map(([label, dir]) => h("button", { class: "ghost small", onclick: () => filesLoad(dir) }, label)),
      h("button", { class: "ghost small", disabled: !d.parent, onclick: () => filesLoad(d.parent) }, "↑ Up"),
      h("button", { class: "ghost small", onclick: () => filesLoad(files.cwd) }, "↻ Refresh")),
    h("div", { class: "crumbs" }, files.results ? `${files.results.length} results in ${files.cwd}` : d.path),
    h("div", { class: "toolbar" }, searchInput, h("button", { class: "ghost small", onclick: runSearch }, "Search"),
      h("button", { class: "ghost small", onclick: async () => { const name = await ask("New folder name"); if (name) { try { await call("makeFolder", { folder: files.cwd, name }); await filesLoad(files.cwd); } catch { /* toast */ } } } }, "New folder"),
      h("button", { class: "ghost small", disabled: !one(), onclick: async () => { const [p] = selectedPaths(); const name = await ask("Rename to", p.split(files.host.sep).pop()); if (name) { try { await call("renameItem", { source: p, name }); await filesLoad(files.cwd); } catch { /* toast */ } } } }, "Rename"),
      h("button", { class: "ghost small", disabled: !one(), onclick: () => call("revealItem", { path: selectedPaths()[0] }) }, "Show in folder"),
      h("button", { class: "ghost small", disabled: !selectedPaths().length, onclick: () => transfer("copy") }, "Copy to…"),
      h("button", { class: "ghost small", disabled: !selectedPaths().length, onclick: () => transfer("move") }, "Move to…"),
      h("button", { class: "ghost small danger", disabled: !selectedPaths().length, onclick: async () => { const r = await call("trash", { paths: selectedPaths() }); if (r.moved) toast(`Moved ${r.moved} to the ${files.host.platform === "win32" ? "Recycle Bin" : "Trash"}.${r.failed ? ` ${r.failed} failed.` : ""}`); await filesLoad(files.cwd); } }, "Move to Trash")),
    table(columns, entries, { isSelected: (r) => files.selected.has(key(r)), empty: "This folder is empty." }),
    d.truncated ? h("p", { class: "muted" }, "Showing the first 5,000 items.") : null));
}

/* ---------- Processes ---------- */
const procs = { rows: [], filter: "", sortKey: "cpu", sortDir: -1, timer: null };

async function procsLoad() {
  try { procs.rows = await call("processes", {}); procsRender(); } catch { /* toast shown */ }
}

function procsRender() {
  const root = $("#tab-processes");
  const needle = procs.filter.toLowerCase();
  const rows = procs.rows.filter((p) => !needle || p.name.toLowerCase().includes(needle) || String(p.pid) === needle || p.user.toLowerCase().includes(needle))
    .sort((a, b) => ((typeof a[procs.sortKey] === "string" ? a[procs.sortKey].localeCompare(b[procs.sortKey]) : a[procs.sortKey] - b[procs.sortKey]) * procs.sortDir)).slice(0, 400);
  const filterInput = $("#proc-filter") ?? h("input", { id: "proc-filter", class: "grow", type: "search", placeholder: "Filter by name, user or PID", maxLength: 80, oninput: (e) => { procs.filter = e.target.value; procsRender(); } });
  const focused = document.activeElement === filterInput;
  const columns = [
    { key: "name", label: "Process", sort: true }, { key: "pid", label: "PID", num: true, sort: true }, { key: "user", label: "User", sort: true },
    { key: "cpu", label: "CPU %", num: true, sort: true, render: (p) => p.cpu.toFixed(1) },
    { key: "memKb", label: "Memory", num: true, sort: true, render: (p) => bytes(p.memKb * 1024) },
    { key: "act", label: "", render: (p) => h("span", {}, h("button", { class: "ghost small", onclick: () => call("killProcess", { pid: p.pid, name: p.name }).then((r) => { if (!r.cancelled) { toast(`Asked ${p.name} to quit.`); setTimeout(procsLoad, 700); } }).catch(() => {}) }, "Quit"), " ", h("button", { class: "ghost small danger", onclick: () => call("killProcess", { pid: p.pid, name: p.name, force: true }).then((r) => { if (!r.cancelled) { toast(`Force quit ${p.name}.`); setTimeout(procsLoad, 700); } }).catch(() => {}) }, "Force")) }
  ];
  root.replaceChildren(panel("Processes", `${procs.rows.length} running · refreshes every 3 seconds`,
    h("div", { class: "toolbar" }, filterInput),
    table(columns, rows, { sortKey: procs.sortKey, sortDir: procs.sortDir, onSort: (k) => { procs.sortDir = procs.sortKey === k ? -procs.sortDir : -1; procs.sortKey = k; procsRender(); } })));
  if (focused) filterInput.focus();
}

/* ---------- Network ---------- */
async function networkLoad() {
  const root = $("#tab-network");
  try {
    const [ifaces, listening, established] = await Promise.all([call("interfaces", {}), call("connections", { state: "LISTEN" }), call("connections", { state: "ESTABLISHED" })]);
    const host = h("input", { class: "grow", placeholder: "example.com or 8.8.8.8", maxLength: 253 });
    const out = h("pre", { class: "out" }, "Results appear here.");
    const tool = async (name) => { out.textContent = "Working…"; try { const r = await call(name, { host: host.value }); out.textContent = r.output ?? r.addresses.join("\n"); } catch { out.textContent = "Failed."; } };
    const conn = (r) => [{ key: "process", label: "Process", render: (c) => c.process || "—" }, { key: "pid", label: "PID", num: true }, { key: "local", label: "Local address" }, ...(r ? [{ key: "remote", label: "Remote address" }] : [])];
    root.replaceChildren(
      panel("Network tools", "Check reachability and name resolution", h("div", { class: "toolbar" }, host, h("button", { class: "ghost small", onclick: () => tool("ping") }, "Ping"), h("button", { class: "ghost small", onclick: () => tool("lookup") }, "DNS lookup")), out),
      panel("Interfaces", `${ifaces.length} addresses`, table([{ key: "name", label: "Interface" }, { key: "family", label: "Type" }, { key: "address", label: "Address" }, { key: "mac", label: "MAC" }, { key: "internal", label: "Loopback", render: (r) => (r.internal ? "yes" : "") }], ifaces)),
      panel("Listening ports", "Programs accepting connections on this computer", table(conn(false), listening, { empty: "No listening ports found." })),
      panel("Active connections", `${established.length} established`, table(conn(true), established, { empty: "No active connections." })),
      h("div", { class: "toolbar" }, h("button", { class: "ghost small", onclick: networkLoad }, "↻ Refresh")));
  } catch { /* toast shown */ }
}

/* ---------- Startup ---------- */
async function startupLoad() {
  const root = $("#tab-startup");
  try {
    const items = await call("startupItems", {});
    root.replaceChildren(panel("Startup items", "Programs that run when you sign in. Removing one is reversible on macOS and Linux (Trash).",
      table([{ key: "name", label: "Name" }, { key: "kind", label: "Type" }, { key: "scope", label: "Scope" },
        { key: "act", label: "", render: (i) => (i.removable ? h("button", { class: "ghost small danger", onclick: async () => { const r = await call("removeStartup", { id: i.id }); if (r.removed) { toast(`${i.name} removed from startup.`); startupLoad(); } } }, "Remove") : h("span", { class: "muted" }, "needs admin")) }], items, { empty: "No startup items found." })));
  } catch { /* toast shown */ }
}

/* ---------- Storage ---------- */
const storage = { targets: null, dir: null, data: null, selected: new Set() };

async function storageLoad() {
  const root = $("#tab-storage");
  if (!storage.targets) root.replaceChildren(panel("Storage", "Measuring cleanup candidates…"));
  try {
    storage.targets ??= await call("targets", {});
    storageRender();
  } catch { /* toast shown */ }
}

async function analyze(dir) {
  storage.dir = dir;
  storage.selected.clear();
  storage.data = null;
  storageRender();
  try { storage.data = await call("sizes", { path: dir }); } catch { storage.dir = null; }
  storageRender();
}

function storageRender() {
  const root = $("#tab-storage");
  const max = Math.max(1, ...(storage.data?.rows.map((r) => r.bytes) ?? [1]));
  const sep = files.host.sep;
  const cards = h("div", { class: "cards" }, ...storage.targets.map((t) => h("div", { class: "card-mini" }, h("span", { class: "muted" }, t.label), h("strong", {}, t.missing ? "—" : (t.partial ? "≥ " : "") + bytes(t.bytes)), h("button", { class: "ghost small", disabled: t.missing, onclick: () => analyze(t.path) }, "Inspect"))));
  const chosen = storage.data ? storage.data.rows.filter((r) => storage.selected.has(r.name)) : [];
  const total = chosen.reduce((sum, r) => sum + r.bytes, 0);
  const sections = [panel("Storage cleanup", "Find what is using space. Nothing is removed until you confirm, and removed items go to the " + (files.host.platform === "win32" ? "Recycle Bin" : "Trash") + ".", cards,
    h("div", { class: "toolbar" }, h("button", { class: "ghost small", onclick: () => { storage.targets = null; storage.data = null; storage.dir = null; storageLoad(); } }, "↻ Re-measure"), h("button", { class: "ghost small", onclick: () => analyze(files.host.dirs.home) }, "Inspect home folder")))];
  if (storage.dir) {
    sections.push(panel(storage.dir, storage.data ? "Largest first. Sizes for very large folders may be approximate." : "Measuring…",
      storage.data ? table([
        { key: "sel", label: "", render: (r) => h("input", { type: "checkbox", checked: storage.selected.has(r.name), "aria-label": "Select", onchange: (e) => { e.target.checked ? storage.selected.add(r.name) : storage.selected.delete(r.name); storageRender(); } }) },
        { key: "name", label: "Name", render: (r) => h("span", { class: `name-cell ${r.dir ? "dir" : ""}`, onclick: () => (r.dir ? analyze(storage.dir.endsWith(sep) ? storage.dir + r.name : storage.dir + sep + r.name) : null) }, (r.dir ? "📁 " : "") + r.name) },
        { key: "bytes", label: "Size", num: true, render: (r) => (r.partial ? "≥ " : "") + bytes(r.bytes) },
        { key: "bar", label: "", render: (r) => h("div", { class: "sizebar" }, h("i", { style: `width:${Math.max(2, (r.bytes / max) * 100)}%` })) }
      ], storage.data.rows, { isSelected: (r) => storage.selected.has(r.name), empty: "Empty." }) : null,
      h("div", { class: "toolbar" }, h("button", { class: "ghost small danger", disabled: !chosen.length, onclick: async () => { const r = await call("trash", { paths: chosen.map((c) => (storage.dir.endsWith(sep) ? storage.dir + c.name : storage.dir + sep + c.name)) }); if (r.moved) toast(`Freed about ${bytes(total)}.`); storage.targets = null; await analyze(storage.dir); } }, chosen.length ? `Move ${chosen.length} to Trash (${bytes(total)})` : "Move selected to Trash"))));
  }
  root.replaceChildren(...sections);
}

/* ---------- Tabs ---------- */
const loaders = {
  files: async () => { if (!files.data) await filesLoad(files.host.dirs.home); },
  processes: () => procsLoad(),
  network: () => networkLoad(),
  startup: () => startupLoad(),
  storage: () => storageLoad()
};

function show(tab) {
  for (const button of document.querySelectorAll("#tabs button")) button.classList.toggle("active", button.dataset.tab === tab);
  for (const panelNode of document.querySelectorAll(".tab")) panelNode.classList.toggle("active", panelNode.id === `tab-${tab}`);
  clearInterval(procs.timer);
  if (tab === "processes") procs.timer = setInterval(procsLoad, 3000);
  void loaders[tab]?.();
}

$("#tabs").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-tab]");
  if (button) show(button.dataset.tab);
});

api.op("hostInfo", {}).then((host) => { files.host = host; });
})();
