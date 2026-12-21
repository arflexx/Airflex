import { Express } from "express";
import helmet from "helmet";
import morgan from "morgan";
import express from "express";
import { Request, Response } from "express";
import { requestId } from "./requestId";
import { apiVersion } from "./apiVersion";
import { corsMiddleware } from "../config/cors";

export function applyMiddleware(app: Express): void {
  app.use(requestId);
  app.use(helmet());
  app.use(corsMiddleware());
  morgan.token("request-id", (_req: Request, res: Response) => {
    return (res.locals as { requestId?: string }).requestId ?? "-";
  });
  app.use(
    morgan(
      process.env["NODE_ENV"] === "production"
        ? "combined :request-id"
        : "dev :request-id"
    )
  );
  const bodyLimit = process.env["MAX_BODY_SIZE"] ?? "1mb";
  app.use(express.json({ limit: bodyLimit }));
  app.use(express.urlencoded({ extended: false, limit: bodyLimit }));
  app.use(apiVersion);
}
