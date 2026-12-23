/**
 * apiFetch.ts — Centralized API fetch wrapper and error type for frontend.
 */

import { clearToken, getToken } from "../app/lib/auth";
import { dedupe, getGeneration, invalidateResource, resourceOf, responseCache } from "./apiCache";

export class ApiError extends Error {
  status: number;
  data: unknown;

  constructor(message: string, status: number, data?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.data = data;
  }
}

const DEDUP_WINDOW_MS = 2000;

function freshFor(cacheControl: string): number {
  if (/no-cache/i.test(cacheControl)) return 0;
  const maxAge = cacheControl.match(/max-age=(\d+)/i);
  return maxAge ? Number(maxAge[1]) * 1000 : DEDUP_WINDOW_MS;
}

export async function apiFetch<T>(
  endpoint: string,
  options: RequestInit = {}
): Promise<T> {
  const baseUrl = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";
  const url = endpoint.startsWith("http") ? endpoint : `${baseUrl}${endpoint}`;
  const method = (options.method ?? "GET").toUpperCase();

  const token = getToken();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(options.headers as Record<string, string> | undefined),
  };

  if (token && !headers["Authorization"]) {
    headers["Authorization"] = `Bearer ${token}`;
  }

  if (method !== "GET") {
    const response = await fetch(url, { ...options, headers });
    if (!response.ok) await handleError(response);
    invalidateResource(url);
    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
  }

  const key = JSON.stringify([url, headers]);
  const cached = responseCache.get(key);
  const bypass = options.cache === "no-store" || options.cache === "reload";
  if (!bypass && cached && Date.now() < cached.freshUntil) {
    return cached.data as T;
  }

  const request = async (): Promise<T> => {
    const startedAt = getGeneration();
    const requestHeaders = { ...headers };
    if (!bypass && cached?.etag) requestHeaders["If-None-Match"] = cached.etag;

    const response = await fetch(url, { ...options, headers: requestHeaders });
    const notModified = response.status === 304 && cached !== undefined;
    if (!notModified && !response.ok) await handleError(response);

    const data = notModified ? cached!.data : await response.json();
    const cacheControl = response.headers?.get("Cache-Control") ?? "";

    if (/no-store/i.test(cacheControl)) {
      responseCache.delete(key);
    } else if (startedAt === getGeneration()) {
      responseCache.set(key, {
        data,
        etag: response.headers?.get("ETag") ?? cached?.etag ?? null,
        freshUntil: Date.now() + freshFor(cacheControl),
        resource: resourceOf(url),
      });
    }
    return data as T;
  };

  // Request mai signal ba a haɗa shi, don kada abort ya shafi wasu
  return options.signal ? request() : dedupe(key, request);
}

async function handleError(response: Response): Promise<never> {
  let errorData: unknown;
  let errorMessage = `HTTP ${response.status} ${response.statusText}`;

  try {
    errorData = await response.json();
    const body = errorData as { error?: unknown; message?: unknown } | null;
    if (typeof body?.error === "string") errorMessage = body.error;
    else if (typeof body?.message === "string") errorMessage = body.message;
  } catch {
    // response was not JSON
  }

  if (response.status === 401 && typeof window !== "undefined") {
    clearToken();
    window.dispatchEvent(new CustomEvent("airflex:session-expired"));

    const returnTo = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (!window.location.pathname.startsWith("/auth/signup")) {
      window.location.assign(`/auth/signup?returnTo=${encodeURIComponent(returnTo)}`);
    }
  }

  throw new ApiError(errorMessage, response.status, errorData);
}
