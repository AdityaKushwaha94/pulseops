import type { ErrorRequestHandler } from "express";
import { ZodError } from "zod";
import { logger } from "./logger.js";

export class HttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "HttpError";
  }
}

export const errorHandler: ErrorRequestHandler = (error, request, response, _next) => {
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
