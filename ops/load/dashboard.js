import http from "k6/http";
import { check, sleep } from "k6";

const baseUrl = (__ENV.PULSEOPS_BASE_URL || "").replace(/\/+$/, "");
const adminToken = __ENV.PULSEOPS_ADMIN_TOKEN || "";
const vus = Number(__ENV.K6_VUS || 5000);
const duration = __ENV.K6_DURATION || "30m";

if (!baseUrl || !adminToken) {
  throw new Error("Set PULSEOPS_BASE_URL and PULSEOPS_ADMIN_TOKEN before starting the dashboard load profile.");
}

export const options = {
  scenarios: {
    dashboard_users: {
      executor: "constant-vus",
      vus,
      duration,
      gracefulStop: "30s"
    }
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<500", "p(99)<1000"],
    checks: ["rate>0.99"]
  }
};

const requestParams = {
  headers: { Authorization: "Bearer " + adminToken },
  timeout: "10s"
};

export default function () {
  if (__ITER === 0) sleep(Math.random() * 30);
  const responses = http.batch([
    ["GET", baseUrl + "/api/overview", null, requestParams],
    ["GET", baseUrl + "/api/servers?limit=50&offset=0", null, requestParams],
    ["GET", baseUrl + "/api/alerts?status=all", null, requestParams],
    ["GET", baseUrl + "/api/settings", null, requestParams],
    ["GET", baseUrl + "/api/metrics?range=1h", null, requestParams]
  ]);
  check(responses, {
    "all dashboard endpoints return 200": (result) => result.length === 5 && result.every((response) => response.status === 200)
  });
  sleep(25 + Math.random() * 10);
}
