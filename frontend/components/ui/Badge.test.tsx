
import React from "react";
import { render, screen } from "@testing-library/react";
import { axe, toHaveNoViolations } from "jest-axe";
import { Badge, BadgeStatusVariant } from "./Badge";

expect.extend(toHaveNoViolations);

describe("Badge accessibility", () => {
  const variants: BadgeStatusVariant[] = [
    "Open",
    "Active",
    "Locked",
    "Completed",
    "Cancelled",
    "Disputed",
  ];

  it.each(variants)(
    "%s variant has no axe accessibility violations",
    async (variant) => {
      const { container } = render(<Badge variant={variant} />);

      const results = await axe(container);

      expect(results).toHaveNoViolations();
    },
  );
});

describe("Badge disputed variant", () => {
  it("renders the Disputed label with red/amber styling", () => {
    render(<Badge variant="Disputed" />);

    const label = screen.getByText("Disputed");
    const badge = label.parentElement;

    expect(badge).toHaveClass("bg-rose-100", "text-rose-800", "border-rose-200");
    expect(badge?.querySelector(".bg-rose-500")).toBeInTheDocument();
  });

  it("supports a custom label and can hide the dot", () => {
    render(
      <Badge variant="Disputed" showDot={false}>
        Dispute Filed
      </Badge>,
    );

    const label = screen.getByText("Dispute Filed");
    expect(label).toBeInTheDocument();
    expect(label.parentElement?.querySelector(".bg-rose-500")).toBeNull();
  });
});

