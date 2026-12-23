type Entry = {
  data: unknown;
  etag: string | null;
  freshUntil: number;
  resource: string;
};

export const responseCache = new Map<string, Entry>();
const inflight = new Map<string, Promise<unknown>>();
let generation = 0;

export const getGeneration = () => generation;

export function resourceOf(url: string): string {
  const parts = new URL(url, "http://localhost").pathname.split("/").filter(Boolean);
  const i = parts.findIndex((p) => p !== "api" && !/^v\d+$/.test(p));
  return "/" + parts.slice(0, i + 1).join("/");
}

export function dedupe<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = inflight.get(key);
  if (existing) return existing as Promise<T>;
  const promise = fn().finally(() => {
    if (inflight.get(key) === promise) inflight.delete(key);
  });
  inflight.set(key, promise);
  return promise;
}

export function invalidateResource(url: string): void {
  generation++;
  inflight.clear();
  const resource = resourceOf(url);
  responseCache.forEach((entry, key) => {
    if (entry.resource === resource) responseCache.delete(key);
  });
}

export function clearApiCache(): void {
  generation++;
  inflight.clear();
  responseCache.clear();
}
