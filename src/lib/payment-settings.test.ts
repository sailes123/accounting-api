import { describe, expect, it } from "vitest";
import { formatPaymentSettings, paymentSettingsSchema } from "./payment-settings";
import { CreateDocumentBody, UpdateDocumentBody } from "./api";

describe("payment settings", () => {
  it("accepts extra modes and account lists", () => {
    expect(paymentSettingsSchema.safeParse({ modes: ["Cheque", "Online Transfer"], banks: ["Nabil Bank"], wallets: [] }).success).toBe(true);
  });

  it("rejects Cash (always on), unknown modes, blank or duplicate names", () => {
    const base = { modes: [], banks: [], wallets: [] };
    expect(paymentSettingsSchema.safeParse({ ...base, modes: ["Cash"] }).success).toBe(false);
    expect(paymentSettingsSchema.safeParse({ ...base, modes: ["Crypto"] }).success).toBe(false);
    expect(paymentSettingsSchema.safeParse({ ...base, banks: ["  "] }).success).toBe(false);
    expect(paymentSettingsSchema.safeParse({ ...base, wallets: ["eSewa", "esewa"] }).success).toBe(false);
    expect(paymentSettingsSchema.safeParse({ ...base, banks: ["x".repeat(61)] }).success).toBe(false);
  });

  it("offers only Cash and the default accounts before anything is saved", () => {
    expect(formatPaymentSettings()).toMatchObject({ modes: [], banks: expect.arrayContaining(["Nic Bank"]), wallets: expect.arrayContaining(["eSewa"]) });
  });
});

describe("document payment splits", () => {
  const doc = { docType: "sales_order", docDate: "2026-12-06", items: [{ name: "x", quantity: 1, price: 100 }] };
  const split = { mode: "Cash", amount: 100 };

  it("are optional, may be emptied on update, and are capped at 10", () => {
    expect(CreateDocumentBody.safeParse(doc).success).toBe(true);
    expect(CreateDocumentBody.safeParse({ ...doc, paymentSplits: [split] }).success).toBe(true);
    expect(UpdateDocumentBody.safeParse({ paymentSplits: [] }).success).toBe(true);
    expect(UpdateDocumentBody.safeParse({ paymentSplits: Array(11).fill(split) }).success).toBe(false);
    expect(CreateDocumentBody.safeParse({ ...doc, paymentSplits: [{ ...split, amount: 0 }] }).success).toBe(false);
  });
});
