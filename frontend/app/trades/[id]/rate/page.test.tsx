import React from "react";
import { render, screen } from "@testing-library/react";
import RateSellerPage from "./page";

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "trade-123" }),
  useRouter: () => ({ push: jest.fn() }),
}));

describe("RateSellerPage", () => {
  it("renders a back link to the trade detail page", () => {
    render(<RateSellerPage />);

    const backLink = screen.getByRole("link", { name: /Back to trade/i });
    expect(backLink).toBeInTheDocument();
    expect(backLink).toHaveAttribute("href", "/trades/trade-123");
  });
});
