import { describe, expect, it } from "vitest";
import { computeTotals } from "./totals";

const line = (quantity: number, price: number, discount = 0, discountType: "percent" | "amount" = "percent") =>
  ({ quantity, price, discount, discountType });

describe("computeTotals", () => {
  it("adds up line amounts, then document discount, tax and charges", () => {
    const t = computeTotals({ lines: [line(2, 100, 10)], discountPct: 0, taxPct: 13, charges: 5, advance: 0 });
    expect(t).toMatchObject({ subTotal: 180, lineDiscountTotal: 20, taxAmount: 23.4, charges: 5, grandTotal: 208.4 });
  });

  it("applies a fixed line discount, capped at the line gross", () => {
    expect(computeTotals({ lines: [line(1, 50, 80, "amount")], discountPct: 0, taxPct: 0, charges: 0, advance: 0 }).subTotal).toBe(0);
  });

  it("has no float drift on money that does not add up in binary", () => {
    const t = computeTotals({ lines: [line(0.1, 0.1), line(0.2, 0.2)], discountPct: 0, taxPct: 0, charges: 0, advance: 0 });
    expect(t.grandTotal).toBe(0.05);
  });

  it("works out what is still due after the advance, never negative", () => {
    const base = { lines: [line(1, 1000)], discountPct: 0, taxPct: 0, charges: 0 };
    expect(computeTotals({ ...base, advance: 400 }).remaining).toBe(600);
    expect(computeTotals({ ...base, advance: 1500 }).remaining).toBe(0);
  });
});
