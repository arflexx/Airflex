import { Request, Response, NextFunction } from "express";

/** Current API version advertised in the `X-API-Version` response header. */
export const API_VERSION = "1";

/**
 * apiVersion middleware
 *
 * Attaches an `X-API-Version` response header to every API response so that
 * clients can inspect which API version they are talking to without having
 * to parse the URL prefix.
 *
 * Register this middleware globally, before any route handlers.
 */
export function apiVersion(
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  res.setHeader("X-API-Version", API_VERSION);
  next();
}
