import os from "node:os";
import { app, BrowserWindow, dialog, ipcMain, screen, Menu, nativeTheme, Notification, protocol, session, shell, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from "electron";
import * as ops from "./ops";
import * as apps from "./apps";
import * as scan from "./scan";
import * as health from "./health";
import { checkForUpdates } from "./updater";
import { buildFacts, chatWithModel, groupProcesses, localModels, summarizeByRules, summarizeWithModel, type InsightInput } from "./insights";
import { ASK_SYSTEM, answerWithoutModel, buildDigest, buildReportHtml, digestText } from "./report";
import { securityReview } from "./review";
import { forecastDisk } from "./forecast";
import { diskSpeedTest } from "./diskspeed";
import { batteryInfo, energyByApp } from "./battery";
import { defaultPrefs, inQuietHours, sanitizePrefs } from "./prefs";
import { diagnose } from "./diagnose";
import { runSpeedTest } from "./speedtest";
import { createLeakWatcher } from "./leaks";
import { execFile } from "node:child_process";
import { createSampler, defaultThresholds, sanitizeThresholds } from "./sampler";
import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import path from "node:path";
import { openStore, type Store } from "./store";
import { createRuleEngine, sanitizeRule } from "./rules";
import { createTray } from "./tray";

const appScheme = "pulseops";
const connectPage = `${appScheme}://app/connect`;
const connectionFile = () => path.join(app.getPath("userData"), "connection.json");
const assets: Record<string, [string, string]> = {
  "/mini": ["mini.html", "text/html; charset=utf-8"],
  "/mini.js": ["mini.js", "text/javascript; charset=utf-8"],
  "/mini.css": ["mini.css", "text/css; charset=utf-8"],
  "/connect": ["connect.html", "text/html; charset=utf-8"],
  "/connect.js": ["connect.js", "text/javascript; charset=utf-8"],
  "/connect.css": ["connect.css", "text/css; charset=utf-8"],
  "/local": ["local.html", "text/html; charset=utf-8"],
  "/local.js": ["local.js", "text/javascript; charset=utf-8"],
  "/local.css": ["local.css", "text/css; charset=utf-8"],
  "/tools.js": ["tools.js", "text/javascript; charset=utf-8"]
};
const settingsFile = () => path.join(app.getPath("userData"), "settings.json");

protocol.registerSchemesAsPrivileged([{
  scheme: appScheme,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true }
}]);

let connectWindow: BrowserWindow | undefined;
let dashboardWindow: BrowserWindow | undefined;
let localWindow: BrowserWindow | undefined;
let sampler: ReturnType<typeof createSampler> | undefined;
let store: Store | undefined;
let tray: ReturnType<typeof createTray> | undefined;
let pruneTimer: NodeJS.Timeout | undefined;
let weeklyTimer: NodeJS.Timeout | undefined;
let batteryTimer: NodeJS.Timeout | undefined;
let leakTimer: NodeJS.Timeout | undefined;
let usageTimer: NodeJS.Timeout | undefined;
let usagePending = { rx: 0, tx: 0 };
let leaks: ReturnType<typeof createLeakWatcher> | undefined;
let connectionMessage = "";

function parseServerUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) {
    throw new Error("Enter a valid PulseOps server address.");
  }

  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Enter a complete address, such as https://pulseops.example.com.");
  }

  const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
  const loopbackHttp = url.protocol === "http:" && loopbackHosts.has(url.hostname.toLowerCase());
  if ((url.protocol !== "https:" && !loopbackHttp) || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Use an HTTPS server address. HTTP is allowed only for localhost.");
  }

  return url.origin;
}

async function readServerUrl(): Promise<string | null> {
  try {
    const stored = JSON.parse(await readFile(connectionFile(), "utf8"));
    if (stored.mode === "local") return null;
    return parseServerUrl(stored.url);
  } catch {
    return null;
  }
}

async function readMode(): Promise<"local" | "server"> {
  try {
    return JSON.parse(await readFile(connectionFile(), "utf8")).mode === "local" ? "local" : "server";
  } catch {
    return "server";
  }
}

async function writeAtomic(file: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporaryFile = `${file}.${process.pid}.tmp`;
  await writeFile(temporaryFile, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
  await rename(temporaryFile, file);
}

let prefs: Prefs = { ...defaultPrefs };
let lastReport = 0;

async function readSettings(): Promise<Thresholds> {
  try {
    const parsed = JSON.parse(await readFile(settingsFile(), "utf8")) as Record<string, unknown>;
    prefs = sanitizePrefs(parsed["prefs"]);
    lastReport = Number(parsed["lastReport"]) || 0;
    return sanitizeThresholds(parsed["thresholds"]);
  } catch {
    return { ...defaultThresholds };
  }
}

async function saveSettings(): Promise<void> {
  await writeAtomic(settingsFile(), { thresholds: sampler?.snapshot().thresholds ?? defaultThresholds, prefs, lastReport });
}

function applyPrefs(): void {
  store?.setRetentionDays(prefs.retentionDays);
  try { app.setLoginItemSettings({ openAtLogin: prefs.launchAtLogin }); } catch { /* not supported in this build */ }
}

async function saveServerUrl(url: string): Promise<void> {
  const file = connectionFile();
  await mkdir(path.dirname(file), { recursive: true });
  const temporaryFile = `${file}.${process.pid}.tmp`;
  await writeFile(temporaryFile, JSON.stringify({ url }), { encoding: "utf8", mode: 0o600 });
  await rename(temporaryFile, file);
}

function isLocalFrame(event: IpcMainInvokeEvent): boolean {
  if (!event.senderFrame) return false;
  if (event.senderFrame !== event.sender.mainFrame) return false;
  try {
    const url = new URL(event.senderFrame.url);
    return url.protocol === `${appScheme}:` && url.host === "app" && url.pathname === "/local";
  } catch {
    return false;
  }
}

function isConnectFrame(event: IpcMainInvokeEvent): boolean {
  if (!event.senderFrame) return false;
  if (event.senderFrame !== event.sender.mainFrame) return false;
  try {
    const url = new URL(event.senderFrame.url);
    return url.protocol === `${appScheme}:` && url.host === "app" && url.pathname === "/connect";
  } catch {
    return false;
  }
}

function secureWindowOptions(extra: Electron.BrowserWindowConstructorOptions = {}): Electron.BrowserWindowConstructorOptions {
  return {
    width: 1440,
    height: 920,
    minWidth: 920,
    minHeight: 640,
    show: false,
    backgroundColor: "#f4f8f5",
    ...extra
  };
}

function createConnectWindow(): BrowserWindow {
  if (connectWindow && !connectWindow.isDestroyed()) {
    connectWindow.show();
    connectWindow.focus();
    return connectWindow;
  }

  const window = new BrowserWindow(secureWindowOptions({
    width: 760,
    height: 700,
    minWidth: 520,
    minHeight: 560,
    title: "Connect to PulseOps",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      sandbox: true,
      webSecurity: true,
      devTools: !app.isPackaged
    }
  }));
  connectWindow = window;

  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event, target) => {
    if (target !== connectPage) event.preventDefault();
  });
  window.webContents.on("will-attach-webview", (event) => event.preventDefault());
  window.once("ready-to-show", () => { if (!window.isDestroyed()) window.show(); });
  window.on("closed", () => { if (connectWindow === window) connectWindow = undefined; });
  void window.loadURL(connectPage).catch((error) => {
    console.error("PulseOps connection screen failed to load:", error);
    if (!window.isDestroyed()) window.close();
    app.quit();
  });
  return window;
}

function createLocalWindow(): BrowserWindow {
  if (localWindow && !localWindow.isDestroyed()) {
    localWindow.show();
    localWindow.focus();
    return localWindow;
  }
  const localPage = `${appScheme}://app/local`;
  const window = new BrowserWindow(secureWindowOptions({
    title: "PulseOps",
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#0a0c0d" : "#f6f7f7",
    ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 16, y: 16 } } : {}),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      sandbox: true,
      webSecurity: true,
      devTools: !app.isPackaged
    }
  }));
  localWindow = window;
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event, target) => {
    if (target !== localPage) event.preventDefault();
  });
  window.webContents.on("will-attach-webview", (event) => event.preventDefault());
  window.once("ready-to-show", () => { if (!window.isDestroyed()) window.show(); });
  window.on("closed", () => { if (localWindow === window) localWindow = undefined; });
  void window.loadURL(localPage).catch((error) => {
    console.error("PulseOps local dashboard failed to load:", error);
    app.quit();
  });
  return window;
}

function swapUsed(): Promise<number> {
  if (process.platform !== "darwin") return Promise.resolve(0);
  return new Promise((resolve) => {
    execFile("sysctl", ["-n", "vm.swapusage"], { timeout: 3000, encoding: "utf8" }, (error, stdout) => {
      const used = /used = ([\d.]+)M/.exec(stdout)?.[1];
      resolve(error || !used ? 0 : Number(used) / 1024);
    });
  });
}

function audit(action: string, detail: string): void {
  try { store?.audit(action, detail); } catch { /* history is best effort */ }
}

function notify(title: string, body: string): void {
  if (!prefs.notifications || inQuietHours(prefs, new Date())) return;
  if (Notification.isSupported()) new Notification({ title, body }).show();
}

async function runRuleAction(rule: AutomationRule, point: SamplePoint): Promise<void> {
  const label = `${rule.name}: ${rule.metric} at ${point[rule.metric].toFixed(0)}% for ${rule.forSeconds}s`;
  if (rule.action === "notify") {
    notify(`PulseOps rule: ${rule.name}`, `${rule.metric.toUpperCase()} has been above ${rule.threshold}% for ${rule.forSeconds} seconds.`);
    audit("rule.notify", label);
    return;
  }
  const wanted = rule.processName.toLowerCase();
  const me = process.platform === "win32" ? "" : os.userInfo().username;
  const matches = (await ops.processes()).filter((p) => p.name.toLowerCase() === wanted && p.pid > 1 && p.pid !== process.pid && (!me || p.user === me));
  let stopped = 0;
  for (const match of matches) {
    try { ops.killProcess({ pid: match.pid }); stopped += 1; } catch { /* already gone or not allowed */ }
  }
  notify(`PulseOps rule: ${rule.name}`, stopped ? `Asked ${stopped} ${rule.processName} process${stopped === 1 ? "" : "es"} to quit.` : `No ${rule.processName} process was running.`);
  audit("rule.quit-process", `${label}; asked ${stopped} ${rule.processName} process(es) to quit`);
}

let miniWindow: BrowserWindow | undefined;
let miniTimer: NodeJS.Timeout | undefined;
let miniApps: MiniData["apps"] = { byCpu: [], byMemory: [] };
let miniAppsAt = 0;
let miniBattery: MiniData["battery"] = null;
let miniBatteryAt = 0;
let miniHiddenAt = 0;

function isMiniFrame(event: Electron.IpcMainEvent): boolean {
  try {
    const url = new URL(event.senderFrame?.url ?? "");
    return event.senderFrame === event.sender.mainFrame && url.protocol === `${appScheme}:` && url.host === "app" && url.pathname === "/mini";
  } catch { return false; }
}

async function pushMini(): Promise<void> {
  if (!miniWindow || miniWindow.isDestroyed() || !miniWindow.isVisible() || !sampler) return;
  const point = sampler.snapshot().history.at(-1);
  if (!point) return;
  const now = Date.now();
  if (now - miniAppsAt > 5000) {
    miniAppsAt = now;
    try {
      const groups = groupProcesses(await ops.processes());
      miniApps = { byCpu: [...groups].sort((a, b) => b.cpu - a.cpu).slice(0, 3).map((g) => ({ name: g.name, cpu: g.cpu })), byMemory: [...groups].sort((a, b) => b.memKb - a.memKb).slice(0, 3).map((g) => ({ name: g.name, memKb: g.memKb })) };
    } catch { /* keep the previous list */ }
  }
  if (now - miniBatteryAt > 30_000) {
    miniBatteryAt = now;
    try { const info = await batteryInfo(); miniBattery = info.present ? { percent: info.percent, state: info.state } : null; } catch { /* keep previous */ }
  }
  if (!miniWindow || miniWindow.isDestroyed()) return;
  const data: MiniData = { cpu: point.cpu, memory: point.memory, disk: point.disk, netIn: point.netIn ?? 0, netOut: point.netOut ?? 0, battery: miniBattery, apps: miniApps };
  miniWindow.webContents.send("pulseops:mini-data", data);
}

function toggleMini(bounds: Electron.Rectangle): void {
  if (miniWindow && !miniWindow.isDestroyed() && miniWindow.isVisible()) { miniWindow.hide(); return; }
  if (Date.now() - miniHiddenAt < 300) return;
  if (!miniWindow || miniWindow.isDestroyed()) {
    const page = `${appScheme}://app/mini`;
    const window = new BrowserWindow({
      width: 320, height: 430, show: false, frame: false, resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, alwaysOnTop: true, hasShadow: true, roundedCorners: true,
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#101315" : "#ffffff",
      webPreferences: { preload: path.join(__dirname, "preload-mini.js"), contextIsolation: true, nodeIntegration: false, webviewTag: false, sandbox: true, webSecurity: true, devTools: !app.isPackaged }
    });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event, target) => { if (target !== page) event.preventDefault(); });
    window.webContents.on("will-attach-webview", (event) => event.preventDefault());
    window.on("hide", () => { miniHiddenAt = Date.now(); });
    window.on("blur", () => { if (!window.isDestroyed() && !window.webContents.isDevToolsOpened()) window.hide(); });
    window.on("closed", () => { if (miniWindow === window) miniWindow = undefined; });
    miniWindow = window;
    void window.loadURL(page).catch((error) => console.error("PulseOps mini dashboard failed to load:", error));
  }
  const window = miniWindow;
  const [w, h] = window.getSize() as [number, number];
  const area = screen.getDisplayNearestPoint({ x: bounds.x, y: bounds.y }).workArea;
  const x = Math.min(Math.max(Math.round(bounds.x + bounds.width / 2 - w / 2), area.x + 8), area.x + area.width - w - 8);
  const y = process.platform === "darwin" ? bounds.y + bounds.height + 6 : Math.max(area.y + 8, bounds.y - h - 6);
  window.setPosition(x, y, false);
  const reveal = (): void => { if (window.isDestroyed()) return; window.show(); window.focus(); void pushMini(); };
  if (window.webContents.isLoading()) window.webContents.once("did-finish-load", reveal); else reveal();
  clearInterval(miniTimer);
  miniTimer = setInterval(() => void pushMini(), 2000);
  miniTimer.unref();
}

ipcMain.on("pulseops:mini-open", (event) => { if (isMiniFrame(event)) { miniWindow?.hide(); createLocalWindow(); } });
ipcMain.on("pulseops:mini-quit", (event) => { if (isMiniFrame(event)) app.quit(); });

function stopLocalMode(): void {
  clearInterval(miniTimer);
  if (miniWindow && !miniWindow.isDestroyed()) miniWindow.destroy();
  miniWindow = undefined;
  sampler?.stop();
  sampler = undefined;
  clearInterval(pruneTimer);
  clearInterval(weeklyTimer);
  clearInterval(batteryTimer);
  clearInterval(leakTimer);
  clearInterval(usageTimer);
  leaks = undefined;
  tray?.destroy();
  tray = undefined;
  store?.close();
  store = undefined;
}

async function startLocalMode(): Promise<void> {
  if (!sampler) {
    const initialThresholds = await readSettings();
    try {
      store = openStore(path.join(app.getPath("userData"), "history.db"));
      store.setRetentionDays(prefs.retentionDays);
      store.prune();
      pruneTimer = setInterval(() => store?.prune(), 6 * 3600 * 1000);
      pruneTimer.unref();
    } catch (error) {
      console.error("PulseOps history is unavailable:", error);
      store = undefined;
    }
    const engine = createRuleEngine(() => store?.rules() ?? [], (rule, point) => { void runRuleAction(rule, point); });
    leaks = createLeakWatcher((suspect) => {
      notify(`${suspect.name} may be leaking memory`, `Its memory has grown by about ${Math.round(suspect.perHourMb)} MB per hour and is now ${suspect.nowGb.toFixed(1)} GB. Restarting it will release the memory.`);
      audit("leak.suspected", `${suspect.name}: +${Math.round(suspect.perHourMb)} MB/h over ${Math.round(suspect.minutes)} min, now ${suspect.nowGb.toFixed(1)} GB`);
    });
    const sampleApps = async (): Promise<void> => {
      try { leaks?.record(Date.now(), groupProcesses(await ops.processes())); } catch { /* try again next minute */ }
    };
    void sampleApps();
    leakTimer = setInterval(() => void sampleApps(), 60_000);
    leakTimer.unref();
    let batteryTick = 0;
    const sampleBattery = async (): Promise<void> => {
      try {
        const info = await batteryInfo();
        if (!info.present) return;
        const now = Date.now();
        store?.addBattery(now, info.percent, info.state === "charging");
        batteryTick += 1;
        if (info.state === "discharging" && batteryTick % 5 === 1) store?.addBatteryApps(new Date(now).toLocaleDateString("en-CA"), await energyByApp());
      } catch { /* try again next minute */ }
    };
    void sampleBattery();
    batteryTimer = setInterval(() => void sampleBattery(), 60_000);
    batteryTimer.unref();
    weeklyTimer = setInterval(() => void weeklyReportIfDue(), 3600_000);
    weeklyTimer.unref();
    setTimeout(() => void weeklyReportIfDue(), 90_000).unref();
    const today = (): string => new Date().toLocaleDateString("en-CA");
    const lastApp = new Map<string, { rx: number; tx: number }>();
    const flushUsage = async (): Promise<void> => {
      try {
        if (usagePending.rx || usagePending.tx) { store?.addUsage(today(), usagePending.rx, usagePending.tx); usagePending = { rx: 0, tx: 0 }; }
        const rows = await apps.netCumulative();
        if (!rows.length) return;
        const delta = new Map<string, AppUsageRow>();
        for (const row of rows) {
          const before = lastApp.get(row.key);
          lastApp.set(row.key, { rx: row.rx, tx: row.tx });
          if (!before) continue;
          const rx = row.rx >= before.rx ? row.rx - before.rx : row.rx;
          const tx = row.tx >= before.tx ? row.tx - before.tx : row.tx;
          const entry = delta.get(row.name) ?? { name: row.name, rx: 0, tx: 0 };
          entry.rx += rx; entry.tx += tx;
          delta.set(row.name, entry);
        }
        store?.addAppUsage(today(), [...delta.values()]);
        for (const key of [...lastApp.keys()]) if (!rows.some((r) => r.key === key)) lastApp.delete(key);
      } catch { /* try again next time */ }
    };
    usageTimer = setInterval(() => void flushUsage(), 60_000);
    usageTimer.unref();
    tray = createTray({ onOpen: () => { createLocalWindow(); }, onQuit: () => app.quit(), onToggle: toggleMini });
    sampler = createSampler({
      thresholds: initialThresholds,
      onSample: (point, alerts) => {
        try { store?.addSample(point); } catch { /* history is best effort */ }
        usagePending.rx += point.netInBytes ?? 0;
        usagePending.tx += point.netOutBytes ?? 0;
        engine.evaluate(point);
        tray?.update(point);
        if (localWindow && !localWindow.isDestroyed()) localWindow.webContents.send("pulseops:sample", { point, alerts });
      },
      onAlert: (alert) => {
        const names = { cpu: "CPU", memory: "Memory", disk: "Disk" };
        notify(`PulseOps: ${names[alert.metric]} above ${alert.threshold}%`, `${names[alert.metric]} is at ${alert.peak.toFixed(1)}% on this computer.`);
      }
    });
    sampler.start();
  }
  createLocalWindow();
}

function isSameOrigin(target: string, expectedOrigin: string): boolean {
  try {
    return new URL(target).origin === expectedOrigin;
  } catch {
    return false;
  }
}

function createDashboardWindow(serverUrl: string): BrowserWindow {
  const expectedOrigin = new URL(serverUrl).origin;
  if (dashboardWindow && !dashboardWindow.isDestroyed()) dashboardWindow.close();

  const window = new BrowserWindow(secureWindowOptions({
    title: "PulseOps",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      sandbox: true,
      webSecurity: true,
      devTools: !app.isPackaged
    }
  }));
  dashboardWindow = window;

  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event, target) => {
    if (!isSameOrigin(target, expectedOrigin)) event.preventDefault();
  });
  window.webContents.on("will-redirect", (event, target) => {
    if (!isSameOrigin(target, expectedOrigin)) event.preventDefault();
  });
  window.webContents.on("will-attach-webview", (event) => event.preventDefault());
  window.webContents.on("did-fail-load", (_event, errorCode, _description, _url, isMainFrame) => {
    if (isMainFrame && errorCode !== -3) {
      connectionMessage = "PulseOps could not be reached. Check the server address and network, then connect again.";
      createConnectWindow();
    }
  });
  window.webContents.on("did-finish-load", () => {
    if (dashboardWindow === window) connectionMessage = "";
  });
  window.on("closed", () => { if (dashboardWindow === window) dashboardWindow = undefined; });
  void window.loadURL(serverUrl).catch(() => {
    if (dashboardWindow !== window) return;
    connectionMessage = "PulseOps could not be reached. Check the server address and network, then connect again.";
    createConnectWindow();
  });
  if (connectWindow && !connectWindow.isDestroyed()) connectWindow.close();
  return window;
}

ipcMain.handle("pulseops:get-connection", async (event) => {
  if (!isConnectFrame(event)) throw new Error("Connection settings are unavailable.");
  return { url: await readServerUrl() ?? "", message: connectionMessage };
});

ipcMain.handle("pulseops:connect", async (event, value: unknown) => {
  if (!isConnectFrame(event)) throw new Error("Connection settings are unavailable.");
  const url = parseServerUrl(value);
  try {
    await saveServerUrl(url);
  } catch {
    throw new Error("Could not save the server address. Check disk permissions and try again.");
  }
  connectionMessage = "";
  createDashboardWindow(url);
  if (localWindow && !localWindow.isDestroyed()) localWindow.close();
  stopLocalMode();
  return { connected: true };
});

ipcMain.handle("pulseops:start-local", async (event) => {
  if (!isConnectFrame(event)) throw new Error("Connection settings are unavailable.");
  try {
    await writeAtomic(connectionFile(), { mode: "local" });
  } catch {
    throw new Error("Could not save this choice. Check disk permissions and try again.");
  }
  if (dashboardWindow && !dashboardWindow.isDestroyed()) dashboardWindow.close();
  await startLocalMode();
  if (connectWindow && !connectWindow.isDestroyed()) connectWindow.close();
  return { connected: true };
});

ipcMain.handle("pulseops:local-state", (event) => {
  if (!isLocalFrame(event) || !sampler) throw new Error("Local monitoring is unavailable.");
  return sampler.snapshot();
});

ipcMain.handle("pulseops:set-thresholds", async (event, value: unknown) => {
  if (!isLocalFrame(event) || !sampler) throw new Error("Local monitoring is unavailable.");
  const thresholds = sampler.setThresholds(value);
  try {
    await saveSettings();
  } catch {
    throw new Error("Could not save thresholds. Check disk permissions and try again.");
  }
  return thresholds;
});

const executableExtensions = new Set([".app", ".exe", ".bat", ".cmd", ".com", ".msi", ".scr", ".ps1", ".sh", ".command", ".pkg", ".dmg", ".jar", ".vbs"]);
type Handler = (args: any) => unknown;
const readOnlyOps: Record<string, Handler> = {
  hostInfo: () => ({
    platform: process.platform,
    sep: path.sep,
    dirs: { home: app.getPath("home"), desktop: app.getPath("desktop"), documents: app.getPath("documents"), downloads: app.getPath("downloads") }
  }),
  listDir: ({ path: value }: OpMap["listDir"]["args"]) => ops.listDir(value), search: ops.search, sizes: ({ path: value }: OpMap["sizes"]["args"]) => ops.sizes(value), targets: ops.targets,
  processes: ops.processes, interfaces: ops.interfaces, connections: ops.connections,
  ping: ops.ping, lookup: ops.lookup, startupItems: ops.startupItems,
  history: ({ rangeMs }: OpMap["history"]["args"]) => { if (!store) throw new Error("History is unavailable."); return store.history(Number(rangeMs)); },
  listRules: () => store?.rules() ?? [],
  getPrefs: () => prefs,
  diskForecast: () => {
    if (!store) throw new Error("History is unavailable.");
    return forecastDisk(store.buckets(30 * 24 * 3600_000, 3600_000).map((b) => ({ t: b.t, disk: b.disk })));
  },
  securityReview: () => securityReview(),
  battery: async ({ hours }: OpMap["battery"]["args"]): Promise<OpMap["battery"]["result"]> => {
    const span = Math.min(Math.max(Number(hours) || 24, 1), 24 * 30);
    const info = await batteryInfo();
    const days = Math.max(1, Math.min(7, Math.ceil(span / 24)));
    const since = new Date(Date.now() - (days - 1) * 86400000).toLocaleDateString("en-CA");
    return { info, points: info.present ? store?.batteryHistory(span * 3600_000) ?? [] : [], apps: store?.batteryApps(since) ?? [], appsSupported: process.platform === "darwin", days };
  },
  deleteRule: ({ id }: OpMap["deleteRule"]["args"]) => { if (!store || !Number.isInteger(id)) throw new Error("Invalid rule."); store.deleteRule(id); audit("rule.delete", `rule ${id}`); return { deleted: true }; },
  auditLog: () => store?.auditLog() ?? [],
  largeFiles: scan.largeFiles,
  duplicates: scan.duplicates,
  insights: async ({ model }: OpMap["insights"]["args"]): Promise<OpMap["insights"]["result"]> => {
    if (!sampler) throw new Error("Local monitoring is unavailable.");
    const snapshot = sampler.snapshot();
    const [processes, report, models] = await Promise.all([ops.processes(), health.healthReport(), localModels()]);
    const input: InsightInput = { host: snapshot.host, thresholds: snapshot.thresholds, recent: snapshot.history.slice(-300), alerts: snapshot.alerts, processes, checks: report.checks };
    const { facts } = buildFacts(input);
    if (model && models.includes(String(model))) {
      try {
        const text = await summarizeWithModel(String(model), facts);
        audit("insights.model", `${model}`);
        return { source: "model", model: String(model), text, facts, models, note: "" };
      } catch (error) {
        return { source: "rules", model: "", text: summarizeByRules(input), facts, models, note: `The local model failed (${error instanceof Error ? error.message : "unknown error"}). Showing the built-in summary.` };
      }
    }
    return { source: "rules", model: "", text: summarizeByRules(input), facts, models, note: "" };
  },
  ask: async ({ question, model, hours }: OpMap["ask"]["args"]): Promise<OpMap["ask"]["result"]> => {
    if (!store) throw new Error("History is unavailable.");
    const text = String(question ?? "").trim();
    if (!text || text.length > 500) throw new Error("Type a question of up to 500 characters.");
    const digest = buildDigest(store, Number(hours) === 24 ? 24 : 168);
    const models = await localModels();
    if (model && models.includes(String(model))) {
      try {
        const answer = await chatWithModel(String(model), ASK_SYSTEM, `Recorded history:\n${digestText(digest)}\n\nQuestion: ${text}`);
        audit("ask.model", `${model}`);
        return { answer, source: "model", model: String(model), note: "" };
      } catch (error) {
        return { answer: answerWithoutModel(digest), source: "history", model: "", note: `The local model failed (${error instanceof Error ? error.message : "unknown error"}).` };
      }
    }
    return { answer: answerWithoutModel(digest), source: "history", model: "", note: models.length ? "Pick a local model to get a written answer." : "Install Ollama and pull a model to get written answers." };
  },
  dataUsage: () => {
    const base = store ? store.usageDays(400) : { days: [], since: "" };
    const day = new Date().toLocaleDateString("en-CA");
    const days = base.days.slice();
    const last = days.at(-1);
    if (last && last.day === day) days[days.length - 1] = { day, rx: last.rx + usagePending.rx, tx: last.tx + usagePending.tx };
    else if (usagePending.rx || usagePending.tx) days.push({ day, rx: usagePending.rx, tx: usagePending.tx });
    return { days, since: base.since || (days[0]?.day ?? "") };
  },
  appUsage: ({ days }: OpMap["appUsage"]["args"]): OpMap["appUsage"]["result"] => {
    if (process.platform !== "darwin") return { supported: false, note: "Per-app data totals are available on macOS. Windows and Linux do not expose them without a privileged helper.", rows: [] };
    const span = Math.min(Math.max(Math.floor(Number(days)) || 1, 1), 400);
    const since = new Date(Date.now() - (span - 1) * 86400000).toLocaleDateString("en-CA");
    return { supported: true, note: "Counted while PulseOps runs. This can be lower than the total above, because system services, virtual machines and short-lived apps are not always attributed to an app.", rows: store?.appUsage(since) ?? [] };
  },
  watchlist: () => leaks?.suspects() ?? [],
  baseline: () => (store ? store.baseline() : { ready: false, cpu: 0, memory: 0, disk: 0, samples: 0 }),
  diagnose: async (): Promise<OpMap["diagnose"]["result"]> => {
    if (!sampler) throw new Error("Local monitoring is unavailable.");
    const snapshot = sampler.snapshot();
    const [processes, report, startup, swapUsedGb] = await Promise.all([ops.processes(), health.healthReport(), ops.startupItems().catch(() => []), swapUsed()]);
    return diagnose({ host: snapshot.host, thresholds: snapshot.thresholds, recent: snapshot.history.slice(-300), alerts: snapshot.alerts, processes, checks: report.checks, startupCount: startup.length, uptimeDays: os.uptime() / 86400, swapUsedGb });
  },
  health: () => health.healthReport(),
  checkUpdates: () => health.checkUpdates(),
  apps: () => apps.listApps(),
  appDetails: ({ path: value }: OpMap["appDetails"]["args"]) => apps.appDetails(value),
  netUsage: () => apps.netUsage(),
  services: () => apps.services(),
  makeFolder: ops.makeFolder, renameItem: ops.renameItem, copyItem: ops.copyItem, moveItem: ops.moveItem
};

function askConfirm(message: string, detail: string, action: string): Promise<boolean> {
  const options: Electron.MessageBoxOptions = {
    type: "warning", buttons: [action, "Cancel"], defaultId: 1, cancelId: 1, noLink: true, message, detail: detail.slice(0, 1500)
  };
  return (localWindow ? dialog.showMessageBox(localWindow, options) : dialog.showMessageBox(options)).then(({ response }) => response === 0);
}

async function renderReportPdf(span: number, model: string | null): Promise<Buffer> {
  if (!store || !sampler) throw new Error("History is unavailable.");
  const digest = buildDigest(store, span);
  const snapshot = sampler.snapshot();
  const [processes, report, models] = await Promise.all([ops.processes(), health.healthReport(), localModels()]);
  const input: InsightInput = { host: snapshot.host, thresholds: snapshot.thresholds, recent: snapshot.history.slice(-300), alerts: snapshot.alerts, processes, checks: report.checks };
  let summary = summarizeByRules(input);
  let summarySource = "Built-in analysis, no AI model used.";
  if (model && models.includes(model)) {
    try { summary = await summarizeWithModel(model, buildFacts(input).facts); summarySource = `Written by ${model}, running on this device.`; } catch { /* keep built-in summary */ }
  }
  const topApps = groupProcesses(processes).sort((a, b) => b.memKb - a.memKb).slice(0, 5).map((g) => `${g.name}: ${(g.memKb / 1048576).toFixed(1)} GB memory, ${g.cpu.toFixed(0)}% CPU`);
  const html = buildReportHtml({ digest, hostLine: `${os.hostname()} · ${snapshot.host.platform} ${snapshot.host.arch} · ${snapshot.host.cpus} cores`, summary, summarySource, warnings: report.checks.filter((c) => c.status === "warn").map((c) => `${c.label}: ${c.detail}`), topApps });
  const printer = new BrowserWindow({ show: false, webPreferences: { sandbox: true, javascript: false, contextIsolation: true } });
  try {
    await printer.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    return await printer.webContents.printToPDF({ printBackground: true, pageSize: "A4", margins: { top: 0.6, bottom: 0.6, left: 0.6, right: 0.6 } });
  } finally { printer.destroy(); }
}

async function weeklyReportIfDue(): Promise<void> {
  if (!prefs.weeklyReport || !store || Date.now() - lastReport < 7 * 86400_000) return;
  try {
    const folder = path.join(app.getPath("documents"), "PulseOps Reports");
    await mkdir(folder, { recursive: true });
    const file = path.join(folder, `PulseOps weekly ${new Date().toLocaleDateString("en-CA")}.pdf`);
    await writeFile(file, await renderReportPdf(168, null));
    lastReport = Date.now();
    await saveSettings();
    audit("report.weekly", `saved ${path.basename(file)}`);
    notify("Your weekly report is ready", `Saved to Documents/PulseOps Reports/${path.basename(file)}`);
  } catch (error) { console.error("Weekly report failed:", error); }
}

const guardedOps: Record<string, Handler> = {
  async trash({ paths }: OpMap["trash"]["args"]) {
    if (!Array.isArray(paths) || !paths.length || paths.length > 500) throw new Error("Select between 1 and 500 items.");
    const targets = paths.map(ops.absPath);
    if (targets.some(ops.isProtected)) throw new Error("A selected item is protected and cannot be removed here.");
    const list = targets.slice(0, 8).map((t) => path.basename(t)).join("\n") + (targets.length > 8 ? `\n…and ${targets.length - 8} more` : "");
    if (!await askConfirm(`Move ${targets.length} item${targets.length === 1 ? "" : "s"} to the ${process.platform === "win32" ? "Recycle Bin" : "Trash"}?`, list, "Move to Trash")) return { cancelled: true };
    let moved = 0;
    for (const target of targets) {
      try { await shell.trashItem(target); moved += 1; } catch { /* reported by count */ }
    }
    audit("trash", `${moved} of ${targets.length} item(s) moved to the trash, first: ${targets[0] ?? ""}`);
    return { moved, failed: targets.length - moved };
  },
  async killProcess({ pid, force, name }: OpMap["killProcess"]["args"]) {
    if (!Number.isInteger(pid)) throw new Error("Invalid process id.");
    const label = String(name ?? "").slice(0, 80);
    if (!await askConfirm(`${force ? "Force close" : "Close"} ${label || "this program"}?`, force ? "Unsaved work in it will be lost." : "It is asked to close. Unsaved work may be lost.", force ? "Force close" : "Close")) return { cancelled: true };
    audit(force ? "process.force-close" : "process.close", `${label} (PID ${pid})`);
    return ops.killProcess({ pid, force: Boolean(force) });
  },
  async openItem({ path: value }: OpMap["openItem"]["args"]) {
    const target = ops.absPath(value);
    if (executableExtensions.has(path.extname(target).toLowerCase()) &&
        !await askConfirm(`Run ${path.basename(target)}?`, "Only open programs you trust.", "Open")) return { cancelled: true };
    audit("open", target);
    const error = await shell.openPath(target);
    if (error) throw new Error(error);
    return { opened: true };
  },
  async saveRule({ rule }: OpMap["saveRule"]["args"]) {
    if (!store) throw new Error("History is unavailable.");
    const clean = sanitizeRule(rule);
    if (clean.action === "quit-process" && clean.enabled &&
        !await askConfirm(`Automatically quit ${clean.processName}?`, `When ${clean.metric.toUpperCase()} stays above ${clean.threshold}% for ${clean.forSeconds} seconds, PulseOps will ask every ${clean.processName} process you own to quit. Unsaved work in it can be lost.`, "Enable rule")) return { cancelled: true };
    const saved = store.saveRule(clean);
    audit("rule.save", `${saved.name} (${saved.action})`);
    return { rule: saved };
  },
  async openSecuritySettings({ id }: OpMap["openSecuritySettings"]["args"]) {
    const link = Object.hasOwn(health.settingsLinks, String(id)) ? health.settingsLinks[String(id)] : undefined;
    if (!link) throw new Error("There is no settings page for that item.");
    await shell.openExternal(link);
    audit("settings.open", String(id));
    return { opened: true };
  },
  async speedTest() {
    if (!await askConfirm("Run an internet speed test?", "PulseOps will download and upload for about 9 seconds each (roughly 50 to 100 MB on a fast connection, less on a slow one) with Cloudflare's public speed server (speed.cloudflare.com). Nothing about you or this computer is sent. Skip it on a metered connection.", "Run test")) return { cancelled: true };
    audit("speedtest", "Cloudflare");
    return runSpeedTest();
  },
  async diskSpeed() {
    if (!await askConfirm("Test disk speed?", "PulseOps will write a temporary file of up to 256 MB to your temporary folder, time it, and delete it. It takes a few seconds and does not touch your files.", "Run test")) return { cancelled: true };
    audit("diskspeed", "temporary 256 MB write test");
    return diskSpeedTest();
  },
  async openAppSettings() {
    await shell.openExternal(process.platform === "win32" ? "ms-settings:appsfeatures" : "x-apple.systempreferences:com.apple.preference.general");
    return { opened: true };
  },
  async uninstallApp({ path: value, leftovers }: OpMap["uninstallApp"]["args"]) {
    if (!Array.isArray(leftovers) || leftovers.length > 50) throw new Error("Invalid selection.");
    const appPath = path.normalize(String(value));
    const known = await apps.appLeftovers(appPath);
    const chosen = known.leftovers.filter((item) => leftovers.includes(item.path));
    const list = [path.basename(appPath), ...chosen.map((item) => `~/Library/${item.label}`)].join("\n");
    if (!await askConfirm(`Move ${path.basename(appPath, ".app")} and ${chosen.length} related item${chosen.length === 1 ? "" : "s"} to the Trash?`, list, "Move to Trash")) return { cancelled: true };
    let trashed = 0;
    let failed = 0;
    for (const target of [appPath, ...chosen.map((item) => item.path)]) {
      try { await shell.trashItem(target); trashed += 1; } catch { failed += 1; }
    }
    audit("app.uninstall", `${path.basename(appPath)}: ${trashed} item(s) moved to the trash, ${failed} failed`);
    return { trashed, failed };
  },
  async exportReport({ hours, model }: OpMap["exportReport"]["args"]) {
    const span = Number(hours) === 24 ? 24 : 168;
    const pdf = await renderReportPdf(span, model ? String(model) : null);
    const options: Electron.SaveDialogOptions = { title: "Save report", defaultPath: path.join(app.getPath("documents"), `PulseOps report ${new Date().toLocaleDateString("en-CA")}.pdf`), filters: [{ name: "PDF", extensions: ["pdf"] }] };
    const chosen = await (localWindow ? dialog.showSaveDialog(localWindow, options) : dialog.showSaveDialog(options));
    if (chosen.canceled || !chosen.filePath) return { cancelled: true };
    await writeFile(chosen.filePath, pdf);
    audit("report.export", `${span} hours saved as ${path.basename(chosen.filePath)}`);
    return { path: chosen.filePath };
  },
  async setPrefs({ prefs: value }: OpMap["setPrefs"]["args"]) {
    const next = sanitizePrefs(value);
    const loginChanged = next.launchAtLogin !== prefs.launchAtLogin;
    prefs = next;
    applyPrefs();
    try { await saveSettings(); } catch { throw new Error("Could not save settings. Check disk permissions and try again."); }
    audit("settings.change", `notifications ${next.notifications ? "on" : "off"}, quiet hours ${next.quietEnabled ? `${next.quietStart}:00 to ${next.quietEnd}:00` : "off"}, keep ${next.retentionDays} days, launch at login ${next.launchAtLogin ? "on" : "off"}${loginChanged ? " (changed)" : ""}, weekly report ${next.weeklyReport ? "on" : "off"}`);
    return prefs;
  },
  async exportSettings() {
    const options: Electron.SaveDialogOptions = { title: "Export settings", defaultPath: path.join(app.getPath("documents"), "PulseOps settings.json"), filters: [{ name: "JSON", extensions: ["json"] }] };
    const chosen = await (localWindow ? dialog.showSaveDialog(localWindow, options) : dialog.showSaveDialog(options));
    if (chosen.canceled || !chosen.filePath) return { cancelled: true };
    const rules = (store?.rules() ?? []).map(({ id: _id, ...rest }) => rest);
    await writeFile(chosen.filePath, JSON.stringify({ app: "pulseops", version: 1, thresholds: sampler?.snapshot().thresholds, prefs, rules }, null, 2), "utf8");
    audit("settings.export", path.basename(chosen.filePath));
    return { path: chosen.filePath };
  },
  async importSettings() {
    if (!store || !sampler) throw new Error("History is unavailable.");
    const options: Electron.OpenDialogOptions = { title: "Import settings", properties: ["openFile"], filters: [{ name: "JSON", extensions: ["json"] }] };
    const chosen = await (localWindow ? dialog.showOpenDialog(localWindow, options) : dialog.showOpenDialog(options));
    const file = chosen.canceled ? undefined : chosen.filePaths[0];
    if (!file) return { cancelled: true };
    let data: Record<string, unknown>;
    try { data = JSON.parse((await readFile(file, "utf8")).slice(0, 1_000_000)) as Record<string, unknown>; } catch { throw new Error("That file is not a PulseOps settings file."); }
    if (data["app"] !== "pulseops") throw new Error("That file is not a PulseOps settings file.");
    const rules = (Array.isArray(data["rules"]) ? data["rules"] : []).slice(0, 50).map((r) => { const { id: _ignored, ...rest } = (r ?? {}) as Record<string, unknown>; return sanitizeRule(rest); });
    if (!await askConfirm("Import these settings?", `${rules.length} rule${rules.length === 1 ? "" : "s"} will be added, and your alert limits and preferences replaced.`, "Import")) return { cancelled: true };
    sampler.setThresholds(data["thresholds"]);
    prefs = sanitizePrefs(data["prefs"]);
    applyPrefs();
    for (const rule of rules) store.saveRule(rule);
    await saveSettings();
    audit("settings.import", `${rules.length} rule(s) from ${path.basename(file)}`);
    return { rules: rules.length };
  },
  async revealItem({ path: value }: OpMap["revealItem"]["args"]) { shell.showItemInFolder(ops.absPath(value)); return { revealed: true }; },
  async chooseFolder() {
    const options: Electron.OpenDialogOptions = { properties: ["openDirectory", "createDirectory"] };
    const result = await (localWindow ? dialog.showOpenDialog(localWindow, options) : dialog.showOpenDialog(options));
    return { path: result.canceled ? null : result.filePaths[0] ?? null };
  },
  async removeStartup({ id }: OpMap["removeStartup"]["args"]) {
    if (typeof id !== "string" || id.length > 4096) throw new Error("Invalid startup item.");
    const registry = process.platform === "win32";
    const label = registry ? (id.split("\0")[1] ?? "") : path.basename(id);
    if (!await askConfirm(`Stop ${label} from starting at login?`, registry ? "The registry entry is deleted." : "The file is moved to the Trash and can be restored.", "Remove")) return { cancelled: true };
    if (registry) await ops.removeRunKey(id);
    else {
      const target = ops.absPath(id);
      const allowed = (await ops.startupItems()).find((item) => item.id === target && item.removable);
      if (!allowed) throw new Error("That startup item cannot be removed here.");
      await shell.trashItem(target);
    }
    audit("startup.remove", label);
    return { removed: true };
  }
};

ipcMain.handle("pulseops:op", async (event, name: unknown, args: unknown) => {
  if (!isLocalFrame(event)) throw new Error("System tools are unavailable.");
  if (typeof name !== "string" || (args !== undefined && (typeof args !== "object" || args === null))) throw new Error("Invalid request.");
  const handler = Object.hasOwn(guardedOps, name) ? guardedOps[name] : Object.hasOwn(readOnlyOps, name) ? readOnlyOps[name] : null;
  if (!handler) throw new Error("Unknown operation.");
  return handler(args ?? {});
});

ipcMain.handle("pulseops:show-connect", (event) => {
  if (!isLocalFrame(event)) throw new Error("Connection settings are unavailable.");
  createConnectWindow();
});

function showConnectionSettings() {
  createConnectWindow();
}

function setApplicationMenu() {
  const fileMenu: MenuItemConstructorOptions[] = [
    { label: "Monitor this computer", accelerator: "CmdOrCtrl+Shift+L", click: () => { void startLocalMode(); } },
    { label: "Change PulseOps server…", accelerator: "CmdOrCtrl+Shift+S", click: showConnectionSettings },
    { type: "separator" },
    { role: process.platform === "darwin" ? "close" : "quit" }
  ];
  const applicationMenu: MenuItemConstructorOptions = {
    label: app.name,
    submenu: [{ role: "about" }, { type: "separator" }, { role: "quit" }]
  };
  const viewMenu: MenuItemConstructorOptions[] = [
    { role: "reload" },
    { role: "togglefullscreen" }
  ];
  if (!app.isPackaged) viewMenu.push({ role: "toggleDevTools" });

  const helpMenu: MenuItemConstructorOptions[] = [
    { label: "Check for updates…", click: () => { void checkForUpdates(BrowserWindow.getFocusedWindow() ?? undefined); } }
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === "darwin" ? [applicationMenu] : []),
    { label: "File", submenu: fileMenu },
    { label: "View", submenu: viewMenu },
    { label: "Help", submenu: helpMenu }
  ]));
}

app.whenReady().then(async () => {
  app.setAppUserModelId("com.pulseops.desktop");
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.on("will-download", (event) => event.preventDefault());
  protocol.handle(appScheme, async (request) => {
    try {
      const url = new URL(request.url);
      const asset = url.host === "app" ? assets[url.pathname] : undefined;
      if (!asset || url.search || url.hash) return new Response("Not found", { status: 404 });
      const body = await readFile(path.join(__dirname, asset[0]));
      return new Response(body, {
        headers: {
          "Content-Type": asset[1],
          "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
          "X-Content-Type-Options": "nosniff"
        }
      });
    } catch {
      return new Response("Not found", { status: 404 });
    }
  });

  setApplicationMenu();
  const serverUrl = await readServerUrl();
  if (serverUrl) createDashboardWindow(serverUrl);
  else if (await readMode() === "local") await startLocalMode();
  else createConnectWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) { if (sampler) createLocalWindow(); else showConnectionSettings(); }
  });
}).catch((error) => {
  console.error("PulseOps desktop could not start:", error);
  app.quit();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin" && !tray) app.quit();
});

app.on("before-quit", () => stopLocalMode());
