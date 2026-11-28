import pino from "pino";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === "production" ? "info" : "debug"),
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers.x-agent-token",
      "req.headers.cookie",
      "password",
      "token",
      "agent_token"
    ],
    censor: "[REDACTED]"
  },
  base: { service: "pulseops", environment: process.env.NODE_ENV ?? "development" },
  timestamp: pino.stdTimeFunctions.isoTime
});
