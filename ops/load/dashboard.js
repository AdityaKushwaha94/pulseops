import http from "k6/http";
import { check, sleep } from "k6";

const baseUrl = (__ENV.PULSEOPS_BASE_URL || "").replace(/\/+$/, "");
const usersFile = __ENV.PULSEOPS_USERS_FILE || "";
const users = usersFile ? JSON.parse(open(usersFile)) : [];
const vus = Number(__ENV.K6_VUS || 5000);
const durationSeconds = Number(__ENV.K6_DURATION_SECONDS || 1800);

function durationString(seconds) {
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return `${minutes}m${remainder}s`;
}

if (!baseUrl || users.length < vus || !Number.isInteger(durationSeconds) || durationSeconds < 60) {
  throw new Error("Set PULSEOPS_BASE_URL, PULSEOPS_USERS_FILE with one viewer per VU, K6_VUS, and K6_DURATION_SECONDS (at least 60).");
}

export const options = {
  scenarios: {
    dashboard_users: {
      executor: "per-vu-iterations",
      vus,
      iterations: 1,
      maxDuration: durationString(durationSeconds + 120),
      gracefulStop: "30s"
    }
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    "http_req_duration{endpoint:dashboard}": ["p(95)<500", "p(99)<1000"],
    checks: ["rate>0.99"]
  }
};

const dashboardRequests = [
  ["/api/overview", "overview"],
  ["/api/servers?limit=50&offset=0", "servers"],
  ["/api/alerts?status=all", "alerts"],
  ["/api/settings", "settings"],
  ["/api/metrics?range=1h", "metrics"]
];

export default async function () {
  const user = users[__VU - 1];
  sleep(Math.random() * 30);
  const login = http.post(baseUrl + "/api/auth/login", JSON.stringify(user), {
    headers: { "Content-Type": "application/json", Origin: baseUrl },
    timeout: "10s",
    tags: { endpoint: "login" }
  });
  if (!check(login, { "user signs in": (response) => response.status === 200 })) return;

  let eventResponse;
  let eventError;
  const eventStream = http.asyncRequest("GET", baseUrl + "/api/events", undefined, {
    timeout: durationString(durationSeconds + 60),
    tags: { endpoint: "events" }
  }).then((response) => { eventResponse = response; }).catch((error) => { eventError = error; });

  const deadline = Date.now() + durationSeconds * 1000;
  while (Date.now() < deadline) {
    const responses = await Promise.all(dashboardRequests.map(([path, name]) => http.asyncRequest("GET", baseUrl + path, undefined, {
      timeout: "10s",
      tags: { endpoint: "dashboard", resource: name }
    })));
    check(responses, {
      "dashboard APIs return 200": (items) => items.length === dashboardRequests.length && items.every((response) => response.status === 200)
    });
    const remaining = Math.max(0, (deadline - Date.now()) / 1000);
    if (remaining === 0) break;
    sleep(Math.min(25 + Math.random() * 10, remaining));
  }

  await eventStream;
  check({ response: eventResponse, error: eventError }, {
    "authenticated event stream stays open for the dashboard session": (result) => !result.error && result.response?.status === 200 &&
      String(result.response.headers["Content-Type"] || "").includes("text/event-stream")
  });
}
