/**
 * Integration coverage for real-time trade notifications (Issue #784).
 *
 * Renders `NotificationTray` — which consumes `useTradeNotifications` — and
 * drives the EventSource double with SSE frames in the same shape the server
 * sends. The assertion is on the rendered UI: an incoming trade update must
 * surface as a visible toast notification, not merely a hook state change.
 */

import { act, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";

import { NotificationTray } from "../components/NotificationTray";

jest.mock("./useAuth", () => ({
  useAuth: () => ({ token: "test-token" }),
}));

jest.mock("next/link", () => {
  const React = require("react");
  const MockLink = ({
    href,
    children,
    ...props
  }: {
    href?: string | { pathname?: string };
    children?: React.ReactNode;
  }) =>
    React.createElement(
      "a",
      { href: typeof href === "string" ? href : "#", ...props },
      children,
    );
  return MockLink;
});

type Listener = (event: MessageEvent<string>) => void;

class FakeEventSource {
  static instances: FakeEventSource[] = [];

  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;

  private listeners = new Map<string, Listener[]>();

  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const fn =
      typeof listener === "function"
        ? listener
        : listener.handleEvent.bind(listener);
    const current = this.listeners.get(type) ?? [];
    current.push(fn as Listener);
    this.listeners.set(type, current);
  }

  close(): void {
    this.closed = true;
  }

  /** Simulate the server writing `event: <type>` with a JSON data payload. */
  emit(type: string, payload: unknown): void {
    const event = new MessageEvent(type, { data: JSON.stringify(payload) });
    if (type === "message") {
      this.onmessage?.(event);
      return;
    }
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

describe("useTradeNotifications SSE integration", () => {
  beforeEach(() => {
    FakeEventSource.instances = [];
    (globalThis as unknown as { EventSource: unknown }).EventSource =
      FakeEventSource;
    window.localStorage.clear();
  });

  it("shows a toast when the server emits a named trade_completed event", () => {
    render(<NotificationTray />);

    expect(FakeEventSource.instances).toHaveLength(1);

    act(() => {
      FakeEventSource.instances[0]!.emit("trade_completed", {
        type: "trade_completed",
        tradeId: "abcd1234-0001",
        status: "Completed",
        txHash: "tx-1",
        message: "Payment has been released to the seller.",
      });
    });

    expect(screen.getByText("Trade completed")).toBeInTheDocument();
    expect(screen.getByText(/abcd1234/)).toBeInTheDocument();
  });

  it("shows a toast for an SSE trade_updated event", () => {
    render(<NotificationTray />);

    act(() => {
      FakeEventSource.instances[0]!.emit("trade_updated", {
        type: "trade_updated",
        tradeId: "beef5678-0002",
        newStatus: "Disputed",
      });
    });

    expect(screen.getByText("Trade disputed")).toBeInTheDocument();
  });

  it("keeps handling the legacy trade_status message frame", () => {
    render(<NotificationTray />);

    act(() => {
      FakeEventSource.instances[0]!.emit("message", {
        type: "trade_status",
        tradeId: "cafe9012-0003",
        newStatus: "locked",
      });
    });

    expect(screen.getByText("Trade locked")).toBeInTheDocument();
  });
});
