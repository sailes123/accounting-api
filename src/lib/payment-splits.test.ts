import { describe, expect, it } from "vitest";
import { amountMatchesSplits, splitMethod, splitTotal } from "./payment-splits";
import { CreatePaymentBody } from "./api";

const split = (mode: "Cash" | "Online Transfer" | "Cheque", amount: number) => ({ mode, depositTo: "", reference: "", amount });

describe("payment splits", () => {
  it("adds amounts without float error", () => {
    expect(splitTotal([split("Cash", 0.1), split("Cheque", 0.2)])).toBe("0.30");
    expect(splitTotal([split("Cash", 5000), split("Online Transfer", 10000), split("Cheque", 20000)])).toBe("35000.00");
  });

  it("names the method after the only mode, else Split", () => {
    expect(splitMethod([split("Cash", 1), split("Cash", 2)])).toBe("Cash");
    expect(splitMethod([split("Cash", 1), split("Cheque", 2)])).toBe("Split");
  });

  it("checks the sent amount against the splits", () => {
    const splits = [split("Cash", 0.1), split("Cheque", 0.2)];
    expect(amountMatchesSplits(0.3, splits)).toBe(true);
    expect(amountMatchesSplits(undefined, splits)).toBe(true);
    expect(amountMatchesSplits(0.31, splits)).toBe(false);
  });

  it("validates splits at the edge", () => {
    const base = { direction: "in", date: "2026-12-06", partyName: "Ram", amount: 100 };
    expect(CreatePaymentBody.safeParse({ ...base, splits: [split("Cash", 100)] }).success).toBe(true);
    expect(CreatePaymentBody.safeParse({ ...base, splits: [] }).success).toBe(false);
    expect(CreatePaymentBody.safeParse({ ...base, splits: [split("Cash", -5)] }).success).toBe(false);
    expect(CreatePaymentBody.safeParse({ ...base, splits: [{ ...split("Cash", 5), mode: "Bitcoin" }] }).success).toBe(false);
    expect(CreatePaymentBody.safeParse({ ...base, splits: [{ ...split("Cash", 5), reference: "x".repeat(101) }] }).success).toBe(false);
  });
});
