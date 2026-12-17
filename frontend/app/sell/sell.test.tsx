import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import SellPage from "./page";
import { resetConversionRateCache } from "./ratesCache";

// Mock auth module
// Real catalog text (issue #453), so assertions match what users see.
jest.mock("next-intl", () => jest.requireActual("../../i18n/testing").nextIntlMock);

jest.mock("../lib/auth", () => ({
  isAuthenticated: () => true,
  getToken: () => "mock-jwt-token",
}));

describe("SellPage Real-Time Fiat to USDC Conversion Preview (Issue #326)", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    resetConversionRateCache();
    jest.clearAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("fetches conversion rate on mount and updates conversion preview in real time as amount changes", async () => {
    global.fetch = jest.fn().mockImplementation((url: string) => {
      if (url.includes("/api/v1/profile")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ data: { kycStatus: "verified" } }),
        });
      }
      if (url.includes("/api/v1/rates")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ rate: 1600 }),
        });
      }
      return Promise.reject(new Error("Unknown URL"));
    });

    render(<SellPage />);

    // Wait for auth & KYC loading to complete
    await waitFor(() => {
      expect(screen.getByLabelText(/^Amount/i)).toBeInTheDocument();
    });

    // Check that conversion preview appears with initial 0.00 USDC
    const preview = await screen.findByTestId("conversion-preview");
    expect(preview).toHaveTextContent("≈ 0.00 USDC");

    // Enter amount 1600
    const amountInput = screen.getByLabelText(/^Amount/i);
    fireEvent.change(amountInput, { target: { value: "1600" } });

    // Expect preview to update to 1.00 USDC (1600 / 1600 = 1.00)
    expect(screen.getByTestId("conversion-preview")).toHaveTextContent("≈ 1.00 USDC");

    // Enter amount 3200
    fireEvent.change(amountInput, { target: { value: "3200" } });
    expect(screen.getByTestId("conversion-preview")).toHaveTextContent("≈ 2.00 USDC");
  });

  it("hides the conversion preview field when conversion rate is unavailable", async () => {
    global.fetch = jest.fn().mockImplementation((url: string) => {
      if (url.includes("/api/v1/profile")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ data: { kycStatus: "verified" } }),
        });
      }
      if (url.includes("/api/v1/rates")) {
        return Promise.resolve({
          ok: false,
          status: 503,
          json: async () => ({ error: "Rates service unavailable" }),
        });
      }
      return Promise.reject(new Error("Network error"));
    });

    render(<SellPage />);

    await waitFor(() => {
      expect(screen.getByLabelText(/^Amount/i)).toBeInTheDocument();
    });

    // Let any pending promises settle
    await new Promise((r) => setTimeout(r, 100));

    expect(screen.queryByTestId("conversion-preview")).not.toBeInTheDocument();
    expect(screen.queryByText(/≈.*USDC/)).not.toBeInTheDocument();
  });

  it("converts the naira amount to stroops exactly once before POSTing (Issue #292)", async () => {
    const fetchMock = jest.fn().mockImplementation((url: string) => {
      if (url.includes("/api/v1/profile")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ data: { kycStatus: "verified" } }),
        });
      }
      if (url.includes("/api/v1/rates")) {
        return Promise.resolve({ ok: true, json: async () => ({ rate: 1600 }) });
      }
      if (url.includes("/api/v1/trades")) {
        return Promise.resolve({
          ok: true,
          status: 201,
          json: async () => ({
            data: {
              id: "trade-1",
              asset_type: "MTN_AIRTIME",
              amount: 5000,
              status: "Active",
              expires_at: new Date().toISOString(),
            },
          }),
        });
      }
      return Promise.reject(new Error(`Unknown URL ${url}`));
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<SellPage />);
    await waitFor(() => {
      expect(screen.getByLabelText(/^Amount/i)).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText(/Asset type/i), {
      target: { value: "MTN_AIRTIME" },
    });
    fireEvent.change(screen.getByLabelText(/^Amount/i), { target: { value: "5000" } });
    fireEvent.click(screen.getByRole("button", { name: /create listing/i }));

    await waitFor(() => {
      const post = fetchMock.mock.calls.find((call) => {
        const [url, init] = call as [string, RequestInit | undefined];
        return String(url).includes("/api/v1/trades") && init?.method === "POST";
      });
      expect(post).toBeDefined();
      const body = JSON.parse(
        ((post as [string, RequestInit])[1].body as string) ?? "{}"
      );
      // ₦5,000 is 5,000 × 1,000,000 stroops. The API takes stroops and the
      // server forwards them untouched — a literal `* 1_000_000` on either
      // side is exactly the double conversion issue #292 removes.
      expect(body.amount).toBe(5_000_000_000);
    });
  });

  it("submits the selected payment method in the listing payload (Issue #897)", async () => {
    const fetchMock = jest.fn().mockImplementation((url: string) => {
      if (url.includes("/api/v1/profile")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ data: { kycStatus: "verified" } }),
        });
      }
      if (url.includes("/api/v1/rates")) {
        return Promise.resolve({ ok: true, json: async () => ({ rate: 1600 }) });
      }
      if (url.includes("/api/v1/trades")) {
        return Promise.resolve({
          ok: true,
          status: 201,
          json: async () => ({
            data: {
              id: "trade-2",
              asset_type: "MTN_AIRTIME",
              amount: 2000,
              status: "Active",
              expires_at: new Date().toISOString(),
            },
          }),
        });
      }
      return Promise.reject(new Error(`Unknown URL ${url}`));
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<SellPage />);
    await waitFor(() => {
      expect(screen.getByLabelText(/Payment method/i)).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText(/Asset type/i), {
      target: { value: "MTN_AIRTIME" },
    });
    fireEvent.change(screen.getByLabelText(/^Amount/i), { target: { value: "2000" } });
    fireEvent.change(screen.getByLabelText(/Payment method/i), {
      target: { value: "mobile_money" },
    });
    fireEvent.click(screen.getByRole("button", { name: /create listing/i }));

    await waitFor(() => {
      const post = fetchMock.mock.calls.find((call) => {
        const [url, init] = call as [string, RequestInit | undefined];
        return String(url).includes("/api/v1/trades") && init?.method === "POST";
      });
      expect(post).toBeDefined();
      const body = JSON.parse(
        ((post as [string, RequestInit])[1].body as string) ?? "{}"
      );
      expect(body.paymentMethod).toBe("mobile_money");
    });
  });
});

describe("SellPage minimum trade amount (Issue #894)", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    resetConversionRateCache();
    jest.clearAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  function mockApi(): jest.Mock {
    const fetchMock = jest.fn().mockImplementation((url: string) => {
      if (url.includes("/api/v1/profile")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ data: { kycStatus: "verified" } }),
        });
      }
      if (url.includes("/api/v1/rates")) {
        return Promise.resolve({ ok: true, json: async () => ({ rate: 1600 }) });
      }
      if (url.includes("/api/v1/trades")) {
        return Promise.resolve({
          ok: true,
          status: 201,
          json: async () => ({
            data: {
              id: "trade-1",
              asset_type: "MTN_AIRTIME",
              amount: 5000,
              status: "Active",
              expires_at: new Date().toISOString(),
            },
          }),
        });
      }
      return Promise.reject(new Error(`Unknown URL ${url}`));
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
  }

  function tradePosts(fetchMock: jest.Mock): RequestInit[] {
    return fetchMock.mock.calls
      .map((call) => call as [string, RequestInit | undefined])
      .filter(([url, init]) => String(url).includes("/api/v1/trades") && init?.method === "POST")
      .map(([, init]) => init as RequestInit);
  }

  async function fillForm(amount: string, minAmount?: string): Promise<void> {
    await waitFor(() => {
      expect(screen.getByLabelText(/Minimum amount/i)).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText(/Asset type/i), {
      target: { value: "MTN_AIRTIME" },
    });
    fireEvent.change(screen.getByLabelText(/^Amount/i), { target: { value: amount } });
    if (minAmount !== undefined) {
      fireEvent.change(screen.getByLabelText(/Minimum amount/i), {
        target: { value: minAmount },
      });
    }
  }

  it("renders an optional Minimum amount input on the sell form", async () => {
    mockApi();
    render(<SellPage />);

    const input = await screen.findByLabelText(/Minimum amount/i);
    expect(input).toHaveAttribute("id", "minAmount");
    expect(input).toHaveAttribute("name", "minAmount");
    expect(input).toHaveValue("");
  });

  it("shows a validation error and does not submit when the minimum is higher than the total", async () => {
    const fetchMock = mockApi();
    render(<SellPage />);

    await fillForm("5000", "6000");
    fireEvent.click(screen.getByRole("button", { name: /create listing/i }));

    expect(
      await screen.findByText("Minimum amount cannot be higher than the total amount.")
    ).toBeInTheDocument();
    expect(screen.getByLabelText(/Minimum amount/i)).toHaveAttribute("aria-invalid", "true");
    expect(tradePosts(fetchMock)).toHaveLength(0);
  });

  it("clears the validation error once the minimum is edited", async () => {
    mockApi();
    render(<SellPage />);

    await fillForm("5000", "6000");
    fireEvent.click(screen.getByRole("button", { name: /create listing/i }));
    await screen.findByText("Minimum amount cannot be higher than the total amount.");

    fireEvent.change(screen.getByLabelText(/Minimum amount/i), { target: { value: "4000" } });
    expect(
      screen.queryByText("Minimum amount cannot be higher than the total amount.")
    ).not.toBeInTheDocument();
  });

  it("sends the minimum in stroops alongside the total when it is valid", async () => {
    const fetchMock = mockApi();
    render(<SellPage />);

    await fillForm("5000", "5000");
    fireEvent.click(screen.getByRole("button", { name: /create listing/i }));

    await waitFor(() => {
      const [post] = tradePosts(fetchMock);
      expect(post).toBeDefined();
      const body = JSON.parse((post as RequestInit).body as string);
      expect(body.amount).toBe(5_000_000_000);
      // A minimum equal to the total is allowed; it uses the same unit.
      expect(body.minAmount).toBe(5_000_000_000);
    });
  });

  it("omits minAmount from the payload when the seller leaves it empty", async () => {
    const fetchMock = mockApi();
    render(<SellPage />);

    await fillForm("5000");
    fireEvent.click(screen.getByRole("button", { name: /create listing/i }));

    await waitFor(() => {
      const [post] = tradePosts(fetchMock);
      expect(post).toBeDefined();
      const body = JSON.parse((post as RequestInit).body as string);
      expect(body).not.toHaveProperty("minAmount");
    });
  });
});
