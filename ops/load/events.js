import http from "k6/http";
import { check, sleep } from "k6";

const baseUrl = (__ENV.PULSEOPS_BASE_URL || "").replace(/\/+$/, "");
const adminToken = __ENV.PULSEOPS_ADMIN_TOKEN || "";
const vus = Number(__ENV.K6_VUS || 5000);
const duration = __ENV.K6_DURATION || "31m";

if (!baseUrl || !adminToken) {
  throw new Error("Set PULSEOPS_BASE_URL and PULSEOPS_ADMIN_TOKEN before starting the event-stream load profile.");
}

export const options = {
  scenarios: {
    event_streams: {
      executor: "constant-vus",
      vus,
      duration,
      gracefulStop: "30s"
    }
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    checks: ["rate>0.99"]
  }
};

export default function () {
  if (__ITER === 0) sleep(Math.random() * 30);
  const response = http.get(baseUrl + "/api/events", {
    headers: { Authorization: "Bearer " + adminToken },
    timeout: "31m",
    tags: { endpoint: "dashboard_events" }
  });
  check(response, {
    "event stream opens successfully": (result) => result.status === 200 &&
      String(result.headers["Content-Type"] || "").includes("text/event-stream")
  });
}
