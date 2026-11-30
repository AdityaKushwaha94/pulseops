import { createHash } from "node:crypto";
import type { Request } from "express";
import type { PoolClient } from "pg";
import { inTransaction } from "./db.js";

export type AuditEventInput = {
  organizationId?: string | null;
  actorUserId?: string | null;
  actorEmail?: string | null;
  targetUserId?: string | null;
  targetEmail?: string | null;
  eventType: string;
  subjectHash?: string | null;
  requestId?: string | null;
  sourceIp?: string | null;
  userAgent?: string | null;
  details?: Record<string, string | number | boolean | null>;
};

export function hashAuditSubject(value: string): string {
  return createHash("sha256").update(value.trim().toLowerCase(), "utf8").digest("hex");
}

export function auditEventFromRequest(
  request: Request,
  eventType: string,
  identity: Pick<AuditEventInput, "organizationId" | "actorUserId" | "actorEmail" | "targetUserId" | "targetEmail" | "subjectHash"> = {},
  details: AuditEventInput["details"] = {}
): AuditEventInput {
  const requestId = (request as Request & { id?: unknown }).id;
  return {
    ...identity,
    eventType,
    requestId: typeof requestId === "string" ? requestId.slice(0, 100) : null,
    sourceIp: request.ip ? request.ip.slice(0, 64) : null,
    userAgent: request.get("user-agent")?.slice(0, 512) ?? null,
    details
  };
}

export async function insertAuditEvent(client: PoolClient, event: AuditEventInput): Promise<void> {
  await client.query(
    "INSERT INTO audit_events (organization_id, actor_user_id, actor_email, target_user_id, target_email, event_type, subject_hash, request_id, source_ip, user_agent, details)\n" +
    "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)",
    [
      event.organizationId ?? null,
      event.actorUserId ?? null,
      event.actorEmail ?? null,
      event.targetUserId ?? null,
      event.targetEmail ?? null,
      event.eventType,
      event.subjectHash ?? null,
      event.requestId ?? null,
      event.sourceIp ?? null,
      event.userAgent ?? null,
      JSON.stringify(event.details ?? {})
    ]
  );
}

export async function recordAuditEvent(event: AuditEventInput): Promise<void> {
  await inTransaction((client) => insertAuditEvent(client, event));
}
