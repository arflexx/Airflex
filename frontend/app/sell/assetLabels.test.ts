import { assetLabel, type SellTranslator } from "./assetLabels";

const translator = ((key: string, values?: Record<string, string | number>) =>
  `${key}:${values?.network ?? ""}`) as SellTranslator;

describe("assetLabel", () => {
  it("returns the full Stellar Lumens label for XLM", () => {
    expect(assetLabel(translator, "XLM")).toBe("Stellar Lumens (XLM)");
  });

  it("keeps network-specific labels and falls back for unknown assets", () => {
    expect(assetLabel(translator, "MTN_AIRTIME")).toBe("assets.airtime:MTN");
    expect(assetLabel(translator, "UNKNOWN")).toBe("UNKNOWN");
  });
});
