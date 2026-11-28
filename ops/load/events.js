import http from "k6/http";
import { check, sleep } from "k6";

const baseUrl = (__ENV.PULSEOPS_BASE_URL || "").replace(/\/+$/, "");
const usersFile = __ENV.PULSEOPS_USERS_FILE || "";
const users = usersFile ? JSON.parse(open(usersFile)) : [];
const vus = Number(__ENV.K6_VUS || 5000);
const durationSeconds = Number(__ENV.K6_DURATION_SECONDS || 1800);

function durationString(seconds) {
  return `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

if (!baseUrl || users.length < vus || !Number.isInteger(durationSeconds) || durationSeconds < 60) {
  throw new Error("Set PULSEOPS_BASE_URL, PULSEOPS_USERS_FILE with one viewer per VU, K6_VUS, and K6_DURATION_SECONDS (at least 60).");
}

export const options = {
  scenarios: {
    event_streams: {
      executor: "per-vu-iterations",
      vus,
      iterations: 1,
      maxDuration: durationString(durationSeconds + 120),
      gracefulStop: "30s"
    }
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    checks: ["rate>0.99"]
  }
};

export default function () {
  const user = users[__VU - 1];
  sleep(Math.random() * 30);
  const login = http.post(baseUrl + "/api/auth/login", JSON.stringify(user), {
    headers: { "Content-Type": "application/json", Origin: baseUrl },
    timeout: "10s",
    tags: { endpoint: "login" }
  });
  if (!check(login, { "user signs in": (response) => response.status === 200 })) return;

  const response = http.get(baseUrl + "/api/events", {
    timeout: durationString(durationSeconds + 60),
    tags: { endpoint: "events" }
  });
  check(response, {
    "event stream stays open for the configured interval": (result) => result.status === 200 &&
      String(result.headers["Content-Type"] || "").includes("text/event-stream")
  });
}
