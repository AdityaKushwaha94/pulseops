import type { ErrorRequestHandler } from "express";
import { ZodError } from "zod";
import { logger } from "./logger.js";

export class HttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "HttpError";
  }
}

export const errorHandler: ErrorRequestHandler = (error, request, response, next) => {
  if (response.headersSent) {
    next(error);
    return;
  }
  const requestError = error as { type?: string } | undefined;
  if (requestError?.type === "entity.parse.failed" || requestError?.type === "request.size.invalid") {
    response.status(400).json({ detail: "Request body is invalid." });
    return;
  }
  if (requestError?.type === "entity.too.large") {
    response.status(413).json({ detail: "Request body exceeds the 32 KB limit." });
    return;
  }
  if (requestError?.type === "encoding.unsupported" || requestError?.type === "charset.unsupported") {
    response.status(415).json({ detail: "Request encoding is not supported." });
    return;
  }
  if (error instanceof ZodError) {
    response.status(400).json({ detail: "Request validation failed", errors: error.issues });
    return;
  }
  if (error instanceof HttpError) {
    response.status(error.status).json({ detail: error.message });
    return;
  }
  logger.error({ err: error, requestId: request.id }, "Unhandled request error");
  response.status(500).json({ detail: "Internal server error", request_id: request.id });
};
