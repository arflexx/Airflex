/**
 * sseEmitter.reconnect.test.ts
 *
 * Unit tests for SSE reconnection and Last-Event-ID replay (issue #817).
 *
 * Covers:
 *  - Missed events are replayed to a reconnecting client from Last-Event-ID.
 *  - Events older than the 5-minute TTL are dropped during replay.
 *  - The ring buffer caps at 100 events per channel; oldest events are evicted.
 *  - Clients with an unknown / expired Last-Event-ID receive no replay.
 *  - Clients with no Last-Event-ID receive no replay.
 *  - Only events belonging to the reconnecting user's channel are replayed.
 */

import { SseEmitter, DEFAULT_MAX_USER_EVENTS, SSE_EVENT_TTL_SECONDS } from "../services/sseEmitter";
import type { Response } from "express";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Creates a minimal mock Express Response that records what was written. */
function makeMockRes(): Response & { written: string[] } {
  const written: string[] = [];
  return {
    written,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writableLength: 0,
    setHeader: jest.fn(),
    flushHeaders: jest.fn(),
    write: jest.fn((chunk: string) => {
      written.push(chunk);
      return true;
    }),
    end: jest.fn(),
    on: jest.fn(),
    flush: jest.fn(),
  } as unknown as Response & { written: string[] };
}

/** Extracts SSE `id:` values from a mock res's written output. */
function extractIds(written: string[]): number[] {
  return written
    .filter((line) => /^id: \d+/.test(line))
    .map((line) => parseInt(line.replace("id: ", "").trim(), 10));
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

jest.mock("../services/cache", () => ({
  cache: {
    set: jest.fn().mockResolvedValue(undefined),
    get: jest.fn().mockResolvedValue(null),
    ping: jest.fn().mockResolvedValue(true),
  },
}));

beforeEach(() => {
  SseEmitter.reset();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("SSE ring buffer cap (issue #817)", () => {
  it(`retains at most ${DEFAULT_MAX_USER_EVENTS} events per channel`, () => {
    expect(DEFAULT_MAX_USER_EVENTS).toBe(100);

    // Emit 110 events to user A — only the last 100 should survive.
    for (let i = 0; i < 110; i++) {
      SseEmitter.emit(["user-a"], { type: "ping", seq: i });
    }

    // Connect a fresh client asking to replay from event 0 (all events).
    const res = makeMockRes();
    SseEmitter.addClient("user-a", res, "0");

    const replayed = extractIds(res.written);
    // Should have replayed exactly 100 events (IDs 11–110).
    expect(replayed.length).toBe(100);
    expect(Math.min(...replayed)).toBe(11);
    expect(Math.max(...replayed)).toBe(110);
  });
});

describe("SSE Last-Event-ID replay (issue #817)", () => {
  it("replays only events after the given Last-Event-ID", () => {
    // Emit 5 events.
    for (let i = 0; i < 5; i++) {
      SseEmitter.emit(["user-b"], { type: "update", seq: i });
    }

    // Reconnect claiming to have seen event 3.
    const res = makeMockRes();
    SseEmitter.addClient("user-b", res, "3");

    const replayed = extractIds(res.written);
    // Should replay events 4 and 5 only.
    expect(replayed).toEqual([4, 5]);
  });

  it("replays all buffered events when Last-Event-ID is 0", () => {
    for (let i = 0; i < 3; i++) {
      SseEmitter.emit(["user-c"], { type: "update", seq: i });
    }

    const res = makeMockRes();
    SseEmitter.addClient("user-c", res, "0");

    const replayed = extractIds(res.written);
    expect(replayed).toEqual([1, 2, 3]);
  });

  it("replays nothing when Last-Event-ID is the latest event ID", () => {
    SseEmitter.emit(["user-d"], { type: "ping" });
    SseEmitter.emit(["user-d"], { type: "ping" });

    const res = makeMockRes();
    SseEmitter.addClient("user-d", res, "2");

    const replayed = extractIds(res.written);
    expect(replayed).toHaveLength(0);
  });
});

describe("SSE graceful fallback (issue #817)", () => {
  it("sends no replay when Last-Event-ID is absent", () => {
    SseEmitter.emit(["user-e"], { type: "ping" });

    const res = makeMockRes();
    SseEmitter.addClient("user-e", res); // no lastSeenEventId

    const replayed = extractIds(res.written);
    expect(replayed).toHaveLength(0);
  });

  it("sends no replay when Last-Event-ID is non-numeric", () => {
    SseEmitter.emit(["user-f"], { type: "ping" });

    const res = makeMockRes();
    SseEmitter.addClient("user-f", res, "not-a-number");

    const replayed = extractIds(res.written);
    expect(replayed).toHaveLength(0);
  });

  it("sends no replay when Last-Event-ID is higher than any buffered event (expired/unknown)", () => {
    SseEmitter.emit(["user-g"], { type: "ping" });

    const res = makeMockRes();
    SseEmitter.addClient("user-g", res, "9999");

    const replayed = extractIds(res.written);
    expect(replayed).toHaveLength(0);
  });
});

describe("SSE cross-channel isolation (issue #817)", () => {
  it("does not replay another user's events to a reconnecting client", () => {
    // Emit to user-h and user-i separately.
    SseEmitter.emit(["user-h"], { type: "h-event" });
    SseEmitter.emit(["user-h"], { type: "h-event" });
    SseEmitter.emit(["user-i"], { type: "i-event" });

    // user-i reconnects from event 0.
    const res = makeMockRes();
    SseEmitter.addClient("user-i", res, "0");

    const replayed = extractIds(res.written);
    // user-i has only 1 event (ID 3 in the global counter but stored under user-i).
    expect(replayed).toHaveLength(1);

    // The replayed data should contain only user-i's event type. addClient
    // also writes a "connected" confirmation (no id), which is not a replay.
    const dataLines = res.written.filter(
      (l) => l.startsWith("data:") && !l.includes('"type":"connected"')
    );
    expect(dataLines).toHaveLength(1);
    expect(dataLines.every((l) => l.includes("i-event"))).toBe(true);
  });
});

describe("SSE TTL eviction (issue #817)", () => {
  it("drops events older than SSE_EVENT_TTL_SECONDS during replay", () => {
    const originalNow = Date.now;

    // Emit an event that will appear old.
    const oldTimestamp = Date.now() - (SSE_EVENT_TTL_SECONDS + 1) * 1000;
    Date.now = jest.fn().mockReturnValue(oldTimestamp);
    SseEmitter.emit(["user-j"], { type: "old-event" });

    // Restore time and emit a fresh event.
    Date.now = originalNow;
    SseEmitter.emit(["user-j"], { type: "fresh-event" });

    const res = makeMockRes();
    SseEmitter.addClient("user-j", res, "0");

    const dataLines = res.written.filter((l) => l.startsWith("data:"));
    // The old event should have been evicted; only the fresh event replays.
    expect(dataLines.some((l) => l.includes("old-event"))).toBe(false);
    expect(dataLines.some((l) => l.includes("fresh-event"))).toBe(true);

    Date.now = originalNow;
  });
});
