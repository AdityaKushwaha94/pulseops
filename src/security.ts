import { createHash, timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";
import { config } from "./config.js";
import { HttpError } from "./errors.js";

export const requireAdmin: RequestHandler = (request, _response, next) => {
  if (config.adminToken.length < 32) {
    next(new HttpError(503, "PulseOps administrator authentication is not configured."));
    return;
  }
  const header = request.header("authorization") ?? "";
  const [scheme, token] = header.split(" ", 2);
  const expected = Buffer.from(config.adminToken);
  const supplied = Buffer.from(token ?? "");
  if (scheme?.toLowerCase() !== "bearer" || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    next(new HttpError(401, "Valid administrator bearer token required."));
    return;
  }
  next();
};

export function hashAgentToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function tokenHashMatches(token: string, digest: string): boolean {
  const supplied = Buffer.from(hashAgentToken(token), "hex");
  const stored = Buffer.from(digest, "hex");
  return supplied.length === stored.length && timingSafeEqual(supplied, stored);
}
