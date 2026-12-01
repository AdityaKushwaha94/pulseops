const state = { overview: null, servers: [], serverTotal: 0, serverOffset: 0, serverLimit: 50, serverQuery: "", alerts: [], settings: null, users: [], userTotal: 0, userOffset: 0, userLimit: 50, userQuery: "", auditEvents: [], auditCursor: null, auditLoading: false, series: {}, range: "1h", page: "overview", editing: null, enrollment: null };
let hasLoaded = false;
let isAuthenticated = false;
let currentUser = null;
let eventStreamAbort = null;
let eventReconnectTimer = null;
let eventRefreshTimer = null;
let autoRefreshTimer = null;
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const fmt = (value, digits = 0) => `${Number(value || 0).toFixed(digits)}%`;
const ago = (timestamp) => {
  if (!timestamp) return "Never seen";
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(timestamp).getTime()) / 1000));
  return seconds < 60 ? `${seconds}s ago` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ago` : `${Math.floor(seconds / 3600)}h ago`;
};
const safe = (text) => String(text ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const method = String(options.method || "GET").toUpperCase();
  if (["POST", "PUT", "PATCH", "DELETE"].includes(method) && path.startsWith("/api/") && !path.endsWith("/auth/login")) {
    const csrf = document.cookie.split(";").map(item => item.trim()).find(item => item.startsWith("pulseops_csrf="));
    if (csrf) headers.set("X-CSRF-Token", csrf.slice("pulseops_csrf=".length));
  }
  const response = await fetch(path, { ...options, headers, credentials: "same-origin" });
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try { const body = await response.json(); message = body.detail || message; } catch { /* non-JSON error body */ }
    if (response.status === 401 && isAuthenticated && !$("#admin-login-dialog").open) {
      isAuthenticated = false;
      window.location.reload();
    }
    throw new Error(message);
  }
  return response.status === 204 ? null : response.json();
}

function toast(message, error = false) {
  const node = document.createElement("div");
  node.className = `toast${error ? " error" : ""}`;
  node.textContent = message;
  $("#toast-region").append(node);
  setTimeout(() => node.remove(), 3300);
}

function statusOf(server) {
  if (!server.enabled || !server.last_seen || Date.now() - new Date(server.last_seen).getTime() > 30000) return "offline";
  const m = server.metrics || {};
  return Math.max(m.cpu || 0, m.memory || 0, m.disk || 0) >= 85 ? "warning" : "online";
}

function statusBadge(status) {
  return `<span class="status-badge status-${status}">${status[0].toUpperCase()}${status.slice(1)}</span>`;
}

function metricCell(value) {
  const level = value >= 85 ? "high" : value >= 70 ? "medium" : "";
  return `<div class="metric-inline"><span>${fmt(value)}</span><span class="metric-mini ${level}"><i style="width:${Math.min(100, Math.max(0, value || 0))}%"></i></span></div>`;
}

function serverRow(server, actions = false) {
  const status = statusOf(server);
  const m = server.metrics || {};
  const icon = server.is_demo ? "◉" : "▤";
  return `<tr>
    <td><div class="machine-cell"><span class="machine-icon">${icon}</span><span><strong>${safe(server.name)}</strong><small>${safe(server.hostname)}</small></span></div></td>
    <td>${safe(server.region)}</td><td>${statusBadge(status)}</td>
    <td>${metricCell(m.cpu)}</td><td>${metricCell(m.memory)}</td><td>${metricCell(m.disk)}</td>
    <td>${safe(ago(server.last_seen))}</td>
    ${actions ? `<td><div class="row-actions"><button class="small-action" data-action="edit-server" data-id="${safe(server.id)}">Edit</button><button class="small-action" data-action="rotate-agent-token" data-id="${safe(server.id)}">Rotate token</button><button class="small-action danger" data-action="delete-server" data-id="${safe(server.id)}">Remove</button></div></td>` : ""}
  </tr>`;
}

function tableMarkup(servers, actions = false) {
  if (!servers.length) return `<div class="empty-state"><div class="empty-icon">⌁</div>No servers match this view. Add a server to get started.</div>`;
  return `<div class="table-wrap"><table class="${actions ? "full-table" : ""}"><thead><tr><th>MACHINE</th><th>REGION</th><th>STATUS</th><th>CPU</th><th>MEMORY</th><th>DISK</th><th>LAST SEEN</th>${actions ? "<th></th>" : ""}</tr></thead><tbody>${servers.map(s => serverRow(s, actions)).join("")}</tbody></table></div>`;
}

function statCard(label, value, icon, foot, iconClass = "") {
  return `<article class="stat-card"><div class="stat-top"><span>${label}</span><span class="stat-icon ${iconClass}">${icon}</span></div><div class="stat-value">${value}</div><div class="stat-foot">${foot}</div></article>`;
}

function renderStats() {
  const o = state.overview || { total_servers: 0, online_servers: 0, active_alerts: 0, avg_cpu: 0, avg_memory: 0 };
  const cards = [
    statCard("Monitored servers", o.total_servers, "▤", `<span class="stat-trend">${o.online_servers} online</span><span> · ${o.offline_servers} offline</span>`),
    statCard("Fleet availability", fmt(o.total_servers ? o.online_servers / o.total_servers * 100 : 0, 1), "⌁", `<span>${o.online_servers} of ${o.total_servers} machines responding</span>`),
    statCard("Average CPU", fmt(o.avg_cpu, 1), "◌", `<span>Across machines reporting</span>`),
    statCard("Active alerts", o.active_alerts, "◉", `<span>${o.active_alerts ? "Review events needing attention" : "No active threshold breaches"}</span>`, o.active_alerts ? "red" : ""),
  ];
  $("#stat-grid").innerHTML = cards.join("");
  if ($("#server-stat-grid")) {
    $("#server-stat-grid").innerHTML = [
      statCard("Total machines", o.total_servers, "▤", `<span>Managed in this workspace</span>`),
      statCard("Online", o.online_servers, "●", `<span>Heartbeat in the last 30 seconds</span>`),
      statCard("Offline", o.offline_servers, "○", `<span>Waiting for an agent heartbeat</span>`, o.offline_servers ? "red" : ""),
      statCard("Average memory", fmt(o.avg_memory, 1), "▥", `<span>Current fleet average</span>`),
    ].join("");
  }
}

function renderHealth() {
  const overview = state.overview;
  if (overview) {
    const total = Number(overview.total_servers || 0);
    const online = Number(overview.online_servers || 0);
    const warning = Math.min(online, Number(overview.warning_servers || 0));
    const offline = Math.max(0, total - online);
    const angle = total ? online / total * 360 : 0;
    const warningAngle = total ? warning / total * 360 : 0;
    $("#health-ring").innerHTML = '<div class="health-ring" style="--online-angle:' + angle + 'deg;--warning-angle:' + warningAngle + 'deg"><div class="ring-center"><strong>' + online + '</strong><small>of ' + total + ' online</small></div></div>';
    $("#health-legend").innerHTML = '<div><i class="health-dot"></i> Healthy <strong>' + (online - warning) + '</strong></div><div><i class="health-dot warn"></i> Warning <strong>' + warning + '</strong></div><div><i class="health-dot off"></i> Offline <strong>' + offline + '</strong></div>';
    return;
  }
  const counts = { online: 0, warning: 0, offline: 0 };
  state.servers.forEach(server => counts[statusOf(server)]++);
  const total = state.servers.length || 1;
  const angle = counts.online / total * 360;
  const warningAngle = counts.warning / total * 360;
  $("#health-ring").innerHTML = `<div class="health-ring" style="--online-angle:${angle}deg;--warning-angle:${warningAngle}deg"><div class="ring-center"><strong>${counts.online + counts.warning}</strong><small>of ${state.servers.length} online</small></div></div>`;
  $("#health-legend").innerHTML = `<div><i class="health-dot"></i> Healthy <strong>${counts.online}</strong></div><div><i class="health-dot warn"></i> Warning <strong>${counts.warning}</strong></div><div><i class="health-dot off"></i> Offline <strong>${counts.offline}</strong></div>`;
}

function renderChart() {
  const grouped = state.series.series || {};
  const streams = Object.values(grouped).filter(points => points.length);
  const count = Math.max(2, Math.min(60, ...streams.map(points => points.length)));
  const keys = ["cpu", "memory", "disk"];
  const averages = Object.fromEntries(keys.map(key => [key, Array.from({ length: count }, (_, i) => {
    const values = streams.map(points => {
      const index = Math.round(i * (points.length - 1) / (count - 1));
      return Number(points[index]?.[key] || 0);
    });
    return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
  })]));
  const width = 720, height = 190, left = 34, right = 8, top = 10, bottom = 22;
  const plotW = width - left - right, plotH = height - top - bottom;
  const pathFor = values => values.map((value, i) => `${i ? "L" : "M"}${(left + i * plotW / (count - 1)).toFixed(1)},${(top + (100 - value) / 100 * plotH).toFixed(1)}`).join(" ");
  const grid = [0, 25, 50, 75, 100].map(value => {
    const y = top + (100 - value) / 100 * plotH;
    return `<line class="chart-grid-line" x1="${left}" y1="${y}" x2="${width - right}" y2="${y}"/><text class="chart-axis" x="0" y="${y + 3}">${value}%</text>`;
  }).join("");
  const label = state.range === "1h" ? "60 min ago" : state.range === "6h" ? "6 hours ago" : state.range === "24h" ? "24 hours ago" : "7 days ago";
  $("#resource-chart").innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="CPU, memory and disk utilization history"><g>${grid}</g><path class="chart-line line-cpu" d="${pathFor(averages.cpu)}"/><path class="chart-line line-memory" d="${pathFor(averages.memory)}"/><path class="chart-line line-disk" d="${pathFor(averages.disk)}"/><text class="chart-axis" x="${left}" y="${height - 3}">${label}</text><text class="chart-axis" x="${width - 45}" y="${height - 3}">Now</text></svg>`;
}

function renderRecentAlerts() {
  const active = state.alerts.filter(alert => alert.status === "open" || alert.status === "acknowledged").slice(0, 5);
  $("#recent-alerts").innerHTML = active.length ? active.map(alert => `<div class="alert-item"><span class="alert-icon ${alert.severity === "warning" ? "warning" : ""}">${alert.severity === "critical" ? "!" : "△"}</span><span class="alert-copy"><strong>${safe(alert.server_name)} · ${safe(alert.metric)} high</strong><small>${safe(ago(alert.created_at))} · ${safe(alert.status)}</small></span><span class="alert-value">${fmt(alert.value)}</span></div>`).join("") : `<div class="empty-state"><div class="empty-icon">✓</div>All clear. No active alerts.</div>`;
}

function renderFullAlerts() {
  const filter = $("#alert-filter")?.value || "active";
  const selected = filter === "all" ? state.alerts : state.alerts.filter(a => filter === "resolved" ? a.status === "resolved" : a.status !== "resolved");
  $("#alert-stat-grid").innerHTML = [
    statCard("Active", state.alerts.filter(a => a.status === "open").length, "◉", `<span>Awaiting acknowledgement</span>`, "red"),
    statCard("Acknowledged", state.alerts.filter(a => a.status === "acknowledged").length, "✓", `<span>Being investigated</span>`),
    statCard("Resolved", state.alerts.filter(a => a.status === "resolved").length, "⌁", `<span>Returned below threshold</span>`),
    statCard("Total events", state.alerts.length, "◷", `<span>Stored alert history</span>`),
  ].join("");
  if (!selected.length) {
    $("#full-alert-list").innerHTML = `<div class="empty-state"><div class="empty-icon">✓</div>No alerts in this view.</div>`;
    return;
  }
  $("#full-alert-list").innerHTML = `<div class="table-wrap"><table class="alert-table"><thead><tr><th>EVENT</th><th>SEVERITY</th><th>VALUE</th><th>THRESHOLD</th><th>STATUS</th><th>WHEN</th><th></th></tr></thead><tbody>${selected.map(alert => `<tr><td><div class="machine-cell"><span class="alert-icon ${alert.severity === "warning" ? "warning" : ""}">△</span><span class="alert-copy"><strong>${safe(alert.server_name)} · ${safe(alert.metric)} usage</strong><small>${safe(alert.hostname)}</small></span></div></td><td><span class="severity ${safe(alert.severity)}">${safe(alert.severity)}</span></td><td>${fmt(alert.value, 1)}</td><td>${fmt(alert.threshold)}</td><td><span class="alert-status ${safe(alert.status)}">${safe(alert.status)}</span></td><td>${safe(ago(alert.created_at))}</td><td>${alert.status === "open" ? `<button class="small-action" data-action="ack-alert" data-id="${safe(alert.id)}">Acknowledge</button>` : ""}</td></tr>`).join("")}</tbody></table></div>`;
}

function renderServers() {
  $("#server-table").innerHTML = tableMarkup(state.servers.slice(0, 5));
  const query = ($("#server-search")?.value || "").toLowerCase();
  const filtered = state.servers.filter(server => `${server.name} ${server.hostname} ${server.region}`.toLowerCase().includes(query));
  $("#full-server-table").innerHTML = tableMarkup(filtered, true);
  if ($("#fleet-summary")) $("#fleet-summary").textContent = `${filtered.length} of ${state.servers.length} machines`;
}

function renderServerPages() {
  const overviewServers = state.overview?.servers || [];
  $("#server-table").innerHTML = tableMarkup(overviewServers.slice(0, 5));
  $("#full-server-table").innerHTML = tableMarkup(state.servers, true);
  const start = state.serverTotal === 0 ? 0 : state.serverOffset + 1;
  const end = Math.min(state.serverOffset + state.servers.length, state.serverTotal);
  $("#fleet-summary").textContent = start + "–" + end + " of " + state.serverTotal + " machines";
  $("#server-prev").disabled = state.serverOffset <= 0;
  $("#server-next").disabled = state.serverOffset + state.serverLimit >= state.serverTotal;
}

function renderSettings() {
  if (!state.settings) return;
  const canManage = currentUser?.role === "owner" || currentUser?.role === "admin";
  const form = $("#threshold-form");
  for (const [key, value] of Object.entries(state.settings.thresholds)) form.elements[key].value = value;
  form.querySelectorAll("input, button").forEach(element => { element.disabled = !canManage; });
  $("#api-address").textContent = location.origin;
  $("#refresh-interval").textContent = String(state.settings.refresh_seconds) + " seconds";
  $("#demo-state").textContent = state.settings.demo_enabled ? "Enabled · simulated" : "Disabled";
  $("#demo-banner").classList.toggle("hidden", !state.settings.demo_enabled || sessionStorage.getItem("hide-demo") === "1");
  const aiEnabled = Boolean(state.settings.ai_enabled);
  $("#ai-generate-btn").disabled = !aiEnabled;
  $("#ai-config-note").textContent = aiEnabled
    ? `Advisor enabled · ${state.settings.ai_model}`
    : "Advisor is off. Set PULSEOPS_AI_ENABLED=1 and OPENAI_API_KEY in .env, then restart PulseOps.";
}

function renderWorkspaceUsers() {
  const panel = $("#workspace-users-panel");
  if (currentUser?.role !== "owner") {
    panel.classList.add("hidden");
    return;
  }
  panel.classList.remove("hidden");
  $("#workspace-users").innerHTML = state.users.map(user => {
    const actions = user.role === "owner" ? "Owner account" :
      `<button class="small-action" data-action="toggle-user" data-user-id="${safe(user.id)}" data-active="${user.active}">${user.active ? "Disable" : "Enable"}</button> <button class="small-action" data-action="reset-user-password" data-user-id="${safe(user.id)}">Set password</button> <button class="small-action danger" data-action="remove-user" data-user-id="${safe(user.id)}">Remove</button>`;
    return `<tr><td>${safe(user.email)}</td><td>${safe(user.role)}</td><td>${user.active ? "Active" : "Disabled"}</td><td><div class="row-actions">${actions}</div></td></tr>`;
  }).join("") || `<tr><td colspan="4" class="muted-label">No workspace members yet.</td></tr>`;
  const start = state.userTotal === 0 ? 0 : state.userOffset + 1;
  const end = Math.min(state.userOffset + state.userLimit, state.userTotal);
  $("#user-summary").textContent = `${start}–${end} of ${state.userTotal} members`;
  $("#user-prev").disabled = state.userOffset <= 0;
  $("#user-next").disabled = state.userOffset + state.userLimit >= state.userTotal;
}

function renderSecurityAudit() {
  const panel = $("#security-audit-panel");
  if (currentUser?.role !== "owner") {
    panel.classList.add("hidden");
    return;
  }
  panel.classList.remove("hidden");
  const names = {
    "auth.login.succeeded": "Signed in",
    "auth.login.failed": "Failed sign-in",
    "auth.logout.succeeded": "Signed out",
    "auth.password.changed": "Changed password",
    "auth.password.change_failed": "Failed password change",
    "workspace.owner.bootstrapped": "Created workspace owner",
    "workspace.member.created": "Added member",
    "workspace.member.enabled": "Enabled member",
    "workspace.member.disabled": "Disabled member",
    "workspace.member.removed": "Removed member",
    "workspace.member.password_reset": "Reset member password",
    "server.agent_token.rotated": "Rotated agent token"
  };
  $("#security-audit-events").innerHTML = state.auditEvents.map(event => {
    const actor = event.actor_email || "Unauthenticated";
    const target = event.target_email || event.details?.server_name || (event.event_type === "auth.login.failed" ? "Unknown account" : "—");
    return `<tr><td>${safe(new Date(event.created_at).toLocaleString())}</td><td>${safe(names[event.event_type] || event.event_type)}</td><td>${safe(actor)}</td><td>${safe(target)}</td><td>${safe(event.source_ip || "—")}</td></tr>`;
  }).join("") || `<tr><td colspan="5" class="muted-label">No security activity recorded yet.</td></tr>`;
  $("#audit-summary").textContent = state.auditLoading ? "Loading activity…" : `${state.auditEvents.length} recent events`;
  $("#audit-older").disabled = state.auditLoading || !state.auditCursor;
  $("#audit-refresh").disabled = state.auditLoading;
}

async function loadAuditEvents(append = false) {
  if (!isAuthenticated || currentUser?.role !== "owner" || state.auditLoading) return;
  state.auditLoading = true;
  renderSecurityAudit();
  try {
    const query = new URLSearchParams({ limit: "25" });
    if (append && state.auditCursor) query.set("before", state.auditCursor);
    const result = await api("/api/audit-events?" + query.toString());
    state.auditEvents = append ? [...state.auditEvents, ...result.items] : result.items;
    state.auditCursor = result.next_cursor;
  } catch (error) {
    toast(`Could not load security activity: ${error.message}`, true);
  } finally {
    state.auditLoading = false;
    renderSecurityAudit();
  }
}

function render() {
  renderStats(); renderServerPages(); renderHealth(); renderChart(); renderRecentAlerts(); renderFullAlerts(); renderSettings(); renderWorkspaceUsers(); renderSecurityAudit();
  document.body.dataset.role = currentUser?.role || "";
  const canManage = currentUser?.role === "owner" || currentUser?.role === "admin";
  $$('[data-action="add-server"], [data-action="edit-server"], [data-action="rotate-agent-token"], [data-action="delete-server"], [data-action="ack-alert"]').forEach(button => {
    button.classList.toggle("hidden", !canManage);
  });
  $("#nav-server-count").textContent = state.overview?.total_servers || 0;
  $("#nav-alert-count").textContent = state.alerts.filter(a => a.status === "open").length;
  $("#last-updated").textContent = `Updated ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`;
}

async function loadData(quiet = false) {
  if (!isAuthenticated) return;
  try {
    const [overview, alerts, settings, series, serverPage, users] = await Promise.all([
      api("/api/overview"),
      api("/api/alerts?status=all"),
      api("/api/settings"),
      api("/api/metrics?range=" + encodeURIComponent(state.range)),
      api("/api/servers?limit=" + state.serverLimit + "&offset=" + state.serverOffset + "&q=" + encodeURIComponent(state.serverQuery)),
      currentUser?.role === "owner"
        ? api("/api/users?limit=" + state.userLimit + "&offset=" + state.userOffset + "&q=" + encodeURIComponent(state.userQuery))
        : Promise.resolve({ items: [], total: 0, offset: 0 })
    ]);
    if (hasLoaded) {
      const prior = new Set(state.alerts.filter(alert => alert.status === "open").map(alert => alert.id));
      alerts.filter(alert => alert.status === "open" && !prior.has(alert.id)).forEach(alert => toast(`New ${alert.metric} alert · ${alert.server_name} at ${fmt(alert.value)}`));
    }
    state.overview = overview;
    state.servers = serverPage.items;
    state.serverTotal = serverPage.total;
    state.serverOffset = serverPage.offset;
    state.alerts = alerts; state.settings = settings; state.series = series;
    state.users = users.items;
    state.userTotal = users.total;
    hasLoaded = true;
    render();
  } catch (error) {
    if (!quiet) toast(`Could not reach PulseOps API: ${error.message}`, true);
  }
}

function switchPage(page) {
  state.page = page;
  $$(".page").forEach(section => section.classList.toggle("active", section.id === `page-${page}`));
  $$(".nav-item").forEach(button => button.classList.toggle("active", button.dataset.page === page));
  $("#page-crumb").textContent = ({ overview: "Overview", servers: "Servers", alerts: "Alerts", settings: "Settings" })[page] || "Overview";
  if (page === "settings" && currentUser?.role === "owner") void loadAuditEvents();
}

function openServerForm(server = null) {
  state.editing = server?.id || null;
  const form = $("#server-form");
  form.reset();
  $("#server-dialog-title").textContent = server ? "Edit server" : "Add a server";
  if (server) {
    form.elements.name.value = server.name; form.elements.hostname.value = server.hostname; form.elements.region.value = server.region;
  }
  $("#server-dialog").showModal();
}

async function handleServerSubmit(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const payload = { name: form.elements.name.value.trim(), hostname: form.elements.hostname.value.trim(), region: form.elements.region.value.trim() };
  try {
    if (state.editing) {
      await api(`/api/servers/${state.editing}`, { method: "PUT", body: JSON.stringify(payload) });
      $("#server-dialog").close(); toast("Server details updated");
    } else {
      state.enrollment = await api("/api/servers", { method: "POST", body: JSON.stringify(payload) });
      state.serverOffset = Math.floor(state.serverTotal / state.serverLimit) * state.serverLimit;
      $("#server-dialog").close();
      showAgentToken(state.enrollment, false);
    }
    await loadData(true);
  } catch (error) { toast(error.message, true); }
}

function showAgentToken(enrollment, rotated) {
  state.enrollment = enrollment;
  $("#token-server-id").textContent = enrollment.id;
  $("#agent-token").textContent = enrollment.agent_token;
  $("#token-dialog-eyebrow").textContent = rotated ? "TOKEN ROTATED" : "AGENT ENROLLMENT";
  $("#token-dialog-title").textContent = rotated ? "Agent token rotated" : "Server added";
  $("#token-dialog-description").textContent = rotated
    ? "The previous token stopped working. Update the monitored host now."
    : "Copy this token now. It will not be shown again.";
  $("#token-dialog-hint").innerHTML = rotated
    ? 'Replace the token in <code>.pulseops-agent-token</code> on the monitored host, keep owner-only file permissions, then restart the agent. Never put the token in shell history or a command argument.'
    : 'On the monitored host, save the token to <code>.pulseops-agent-token</code> with owner-only permissions, install the Node agent, then run the copied command. Never put the token in shell history or a command argument.';
  $("#token-dialog").showModal();
}

async function handleClick(event) {
  const nav = event.target.closest("[data-page]");
  if (nav) { switchPage(nav.dataset.page); return; }
  const pageLink = event.target.closest("[data-page-link]");
  if (pageLink) { switchPage(pageLink.dataset.pageLink); return; }
  const action = event.target.closest("[data-action]");
  if (!action) return;
  if (action.dataset.action === "add-server") { openServerForm(); return; }
  if (action.dataset.action === "edit-server") { openServerForm(state.servers.find(s => s.id === action.dataset.id)); return; }
  if (action.dataset.action === "delete-server") {
    const server = state.servers.find(s => s.id === action.dataset.id);
    if (server && confirm(`Remove ${server.name} and its stored metrics and alerts?`)) {
      try {
        await api(`/api/servers/${server.id}`, { method: "DELETE" });
        if (state.servers.length === 1 && state.serverOffset > 0) state.serverOffset = Math.max(0, state.serverOffset - state.serverLimit);
        toast("Server and associated history removed");
        await loadData(true);
      }
      catch (error) { toast(error.message, true); }
    }
  }
  if (action.dataset.action === "rotate-agent-token") {
    const server = state.servers.find(item => item.id === action.dataset.id);
    if (!server || !confirm(`Rotate the agent token for ${server.name}? Its current agent will stop sending metrics until you replace the token file and restart the agent.`)) return;
    try {
      const enrollment = await api(`/api/servers/${server.id}/rotate-token`, { method: "POST" });
      showAgentToken(enrollment, true);
      await loadData(true);
    } catch (error) { toast(error.message, true); }
  }
  if (action.dataset.action === "ack-alert") {
    try { await api(`/api/alerts/${action.dataset.id}/ack`, { method: "POST" }); toast("Alert acknowledged"); await loadData(true); }
    catch (error) { toast(error.message, true); }
  }
  if (action.dataset.action === "toggle-user") {
    const user = state.users.find(item => item.id === action.dataset.userId);
    const active = action.dataset.active !== "true";
    if (!user || (!active && !confirm(`Disable ${user.email}? Their existing sessions will be revoked.`))) return;
    try {
      await api(`/api/users/${user.id}`, { method: "PATCH", body: JSON.stringify({ active }) });
      toast(active ? "Workspace account enabled" : "Workspace account disabled");
      await loadData(true);
    } catch (error) { toast(error.message, true); }
  }
  if (action.dataset.action === "reset-user-password") {
    const user = state.users.find(item => item.id === action.dataset.userId);
    if (!user) return;
    const password = prompt(`Set a new password for ${user.email} (at least 14 characters):`);
    if (password === null) return;
    try {
      await api(`/api/users/${user.id}/password`, { method: "POST", body: JSON.stringify({ password }) });
      toast("Password updated and existing sessions revoked");
    } catch (error) { toast(error.message, true); }
  }
  if (action.dataset.action === "remove-user") {
    const user = state.users.find(item => item.id === action.dataset.userId);
    if (!user || !confirm(`Permanently remove ${user.email} from this workspace?`)) return;
    try {
      await api(`/api/users/${user.id}`, { method: "DELETE" });
      toast("Workspace account removed");
      await loadData(true);
    } catch (error) { toast(error.message, true); }
  }
}

async function addWorkspaceUser(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const input = Object.fromEntries(new FormData(form).entries());
  try {
    await api("/api/users", { method: "POST", body: JSON.stringify(input) });
    form.reset();
    toast("Workspace account created");
    await loadData(true);
  } catch (error) { toast(error.message, true); }
}

async function changePassword(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const values = Object.fromEntries(new FormData(form).entries());
  try {
    await api("/api/auth/password", { method: "POST", body: JSON.stringify(values) });
    form.reset();
    toast("Password changed; other sessions were signed out");
  } catch (error) { toast(error.message, true); }
}

async function saveThresholds(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const values = Object.fromEntries(["cpu", "memory", "disk"].map(key => [key, Number(form.elements[key].value)]));
  try {
    await api("/api/settings/thresholds", { method: "PUT", body: JSON.stringify(values) });
    $("#settings-feedback").textContent = "Thresholds saved successfully.";
    setTimeout(() => { $("#settings-feedback").textContent = ""; }, 3000);
    await loadData(true);
  } catch (error) { toast(error.message, true); }
}

async function requestSuggestions() {
  const button = $("#ai-generate-btn");
  const output = $("#ai-output");
  button.disabled = true;
  button.textContent = "Analyzing fleet…";
  output.textContent = "Reviewing the latest anonymized metrics and active alerts…";
  try {
    const result = await api("/api/ai/suggestions", { method: "POST" });
    output.textContent = result.suggestions;
  } catch (error) {
    output.textContent = error.message;
  } finally {
    button.textContent = "Generate suggestions";
    button.disabled = !state.settings?.ai_enabled;
  }
}

function updateClock() {
  $("#clock").textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

async function handleAdminLogin(event) {
  event.preventDefault();
  const emailInput = $("#login-email");
  const passwordInput = $("#login-password");
  const error = $("#admin-login-error");
  try {
    const result = await api("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: emailInput.value.trim(), password: passwordInput.value })
    });
    currentUser = result.user;
    isAuthenticated = true;
    $("#admin-login-dialog").close();
    error.textContent = "";
    passwordInput.value = "";
    $("#user-email").textContent = currentUser.email;
    $("#user-role").textContent = currentUser.role;
    await loadData();
    scheduleAutoRefresh();
    void listenForEvents();
  } catch (loginError) {
    isAuthenticated = false;
    error.textContent = loginError.message;
    passwordInput.focus();
  }
}

async function signOut() {
  eventStreamAbort?.abort();
  clearTimeout(eventReconnectTimer);
  clearTimeout(eventRefreshTimer);
  clearTimeout(autoRefreshTimer);
  isAuthenticated = false;
  await api("/api/auth/logout", { method: "POST" }).catch(() => undefined);
  window.location.reload();
}

function scheduleAutoRefresh() {
  clearTimeout(autoRefreshTimer);
  if (!isAuthenticated) return;
  autoRefreshTimer = setTimeout(async () => {
    await loadData(true);
    scheduleAutoRefresh();
  }, 30000 + Math.random() * 5000);
}

async function listenForEvents() {
  eventStreamAbort?.abort();
  if (!isAuthenticated) return;
  const controller = new AbortController();
  eventStreamAbort = controller;
  try {
    const response = await fetch("/api/events", {
      credentials: "same-origin",
      signal: controller.signal
    });
    if (response.status === 401) {
      signOut();
      return;
    }
    if (!response.ok || !response.body) throw new Error("Live updates are temporarily unavailable.");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (!controller.signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (frame.startsWith("event: refresh")) {
          clearTimeout(eventRefreshTimer);
          eventRefreshTimer = setTimeout(() => loadData(true), 1200 + Math.random() * 1800);
        }
        if (frame.startsWith("event: shutdown")) break;
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) console.warn("PulseOps live update stream disconnected", error);
  } finally {
    if (isAuthenticated && !controller.signal.aborted) {
      eventReconnectTimer = setTimeout(() => void listenForEvents(), 5000 + Math.random() * 10000);
    }
  }
}

document.addEventListener("click", handleClick);
$("#server-form").addEventListener("submit", handleServerSubmit);
$("#threshold-form").addEventListener("submit", saveThresholds);
$("#user-form").addEventListener("submit", addWorkspaceUser);
$("#password-form").addEventListener("submit", changePassword);
$("#audit-refresh").addEventListener("click", () => void loadAuditEvents());
$("#audit-older").addEventListener("click", () => void loadAuditEvents(true));
let serverSearchTimer;
$("#server-search").addEventListener("input", event => {
  clearTimeout(serverSearchTimer);
  state.serverQuery = event.currentTarget.value.trim();
  state.serverOffset = 0;
  serverSearchTimer = setTimeout(() => loadData(true), 300);
});
let userSearchTimer;
$("#user-search").addEventListener("input", event => {
  clearTimeout(userSearchTimer);
  state.userQuery = event.currentTarget.value.trim();
  state.userOffset = 0;
  userSearchTimer = setTimeout(() => loadData(true), 300);
});
$("#server-prev").addEventListener("click", () => {
  state.serverOffset = Math.max(0, state.serverOffset - state.serverLimit);
  loadData(true);
});
$("#server-next").addEventListener("click", () => {
  if (state.serverOffset + state.serverLimit < state.serverTotal) {
    state.serverOffset += state.serverLimit;
    loadData(true);
  }
});
$("#user-prev").addEventListener("click", () => {
  state.userOffset = Math.max(0, state.userOffset - state.userLimit);
  void loadData(true);
});
$("#user-next").addEventListener("click", () => {
  if (state.userOffset + state.userLimit < state.userTotal) {
    state.userOffset += state.userLimit;
    void loadData(true);
  }
});
$("#alert-filter").addEventListener("change", renderFullAlerts);
$("#range-select").addEventListener("change", async event => { state.range = event.target.value; await loadData(true); });
$("#refresh-btn").addEventListener("click", () => loadData());
$("#ai-generate-btn").addEventListener("click", requestSuggestions);
$("#admin-login-form").addEventListener("submit", handleAdminLogin);
$("#logout-btn").addEventListener("click", () => void signOut());
$("#copy-command").addEventListener("click", async () => {
  if (!state.enrollment) return;
  const command = "node dist/agent.js --url " + location.origin + " --server-id " + state.enrollment.id + " --token-file ./.pulseops-agent-token";
  try { await navigator.clipboard.writeText(command); toast("Agent command copied"); }
  catch { toast("Copy unavailable — select and copy the command from the token panel", true); }
});
$("#token-dialog").addEventListener("close", () => {
  state.enrollment = null;
  $("#token-server-id").textContent = "";
  $("#agent-token").textContent = "";
});
$(".banner-close").addEventListener("click", () => { sessionStorage.setItem("hide-demo", "1"); $("#demo-banner").classList.add("hidden"); });
$$("[data-close]").forEach(button => button.addEventListener("click", () => document.getElementById(button.dataset.close).close()));

async function restoreSession() {
  $("#admin-login-dialog").showModal();
  try {
    const result = await api("/api/auth/me");
    currentUser = result.user;
    isAuthenticated = true;
    $("#user-email").textContent = currentUser.email;
    $("#user-role").textContent = currentUser.role;
    $("#admin-login-dialog").close();
    await loadData();
    scheduleAutoRefresh();
    void listenForEvents();
  } catch (error) {
    if (!String(error.message).includes("Sign in") && !String(error.message).includes("expired")) console.warn("PulseOps session could not be restored", error);
    $("#login-email").focus();
  }
}

updateClock();
void restoreSession();
setInterval(updateClock, 1000);
