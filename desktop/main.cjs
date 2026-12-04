const { app, BrowserWindow, ipcMain, Menu, protocol, session } = require("electron");
const { readFile, writeFile, mkdir, rename } = require("node:fs/promises");
const path = require("node:path");

const appScheme = "pulseops";
const connectPage = `${appScheme}://app/connect`;
const connectionFile = () => path.join(app.getPath("userData"), "connection.json");
const assets = {
  "/connect": ["connect.html", "text/html; charset=utf-8"],
  "/connect.js": ["connect.js", "text/javascript; charset=utf-8"],
  "/connect.css": ["connect.css", "text/css; charset=utf-8"]
};

protocol.registerSchemesAsPrivileged([{
  scheme: appScheme,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true }
}]);

let connectWindow;
let dashboardWindow;
let connectionMessage = "";

function parseServerUrl(value) {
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

async function readServerUrl() {
  try {
    const stored = JSON.parse(await readFile(connectionFile(), "utf8"));
    return parseServerUrl(stored.url);
  } catch {
    return null;
  }
}

async function saveServerUrl(url) {
  const file = connectionFile();
  await mkdir(path.dirname(file), { recursive: true });
  const temporaryFile = `${file}.${process.pid}.tmp`;
  await writeFile(temporaryFile, JSON.stringify({ url }), { encoding: "utf8", mode: 0o600 });
  await rename(temporaryFile, file);
}

function isConnectFrame(event) {
  if (event.senderFrame !== event.sender.mainFrame) return false;
  try {
    const url = new URL(event.senderFrame.url);
    return url.protocol === `${appScheme}:` && url.host === "app" && url.pathname === "/connect";
  } catch {
    return false;
  }
}

function secureWindowOptions(extra = {}) {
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

function createConnectWindow() {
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
      preload: path.join(__dirname, "preload.cjs"),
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

function isSameOrigin(target, expectedOrigin) {
  try {
    return new URL(target).origin === expectedOrigin;
  } catch {
    return false;
  }
}

function createDashboardWindow(serverUrl) {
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

ipcMain.handle("pulseops:connect", async (event, value) => {
  if (!isConnectFrame(event)) throw new Error("Connection settings are unavailable.");
  const url = parseServerUrl(value);
  try {
    await saveServerUrl(url);
  } catch {
    throw new Error("Could not save the server address. Check disk permissions and try again.");
  }
  connectionMessage = "";
  createDashboardWindow(url);
  return { connected: true };
});

function showConnectionSettings() {
  createConnectWindow();
}

function setApplicationMenu() {
  const fileMenu = [
    { label: "Change PulseOps server…", accelerator: "CmdOrCtrl+Shift+S", click: showConnectionSettings },
    { type: "separator" },
    { role: process.platform === "darwin" ? "close" : "quit" }
  ];
  const applicationMenu = {
    label: app.name,
    submenu: [{ role: "about" }, { type: "separator" }, { role: "quit" }]
  };
  const viewMenu = [
    { role: "reload" },
    { role: "togglefullscreen" }
  ];
  if (!app.isPackaged) viewMenu.push({ role: "toggleDevTools" });

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === "darwin" ? [applicationMenu] : []),
    { label: "File", submenu: fileMenu },
    { label: "View", submenu: viewMenu }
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
  else createConnectWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) showConnectionSettings();
  });
}).catch((error) => {
  console.error("PulseOps desktop could not start:", error);
  app.quit();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
