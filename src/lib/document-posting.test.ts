import { describe, expect, it } from "vitest";
import { computePosting, type PostingInput } from "./document-posting";

const base: PostingInput = {
  docType: "sales_invoice",
  status: "Pending",
  customerId: 7,
  vendorId: null,
  discountPct: 0,
  taxPct: 0,
  charges: 0,
  advance: 0,
  paidOnInvoice: 0,
  lines: [{ productId: 3, quantity: 2, price: 500, discount: 0, discountType: "percent" }],
};

describe("computePosting", () => {
  it("a sales invoice: the customer owes the grand total and stock goes down", () => {
    const p = computePosting(base);
    expect(p).toMatchObject({ partyId: 7, ledgerEffect: 1000, lineStockEffects: [-2] });
  });

  it("the advance and the payment on the invoice reduce what is owed", () => {
    const p = computePosting({ ...base, advance: 300, paidOnInvoice: 200 });
    expect(p.ledgerEffect).toBe(500);
  });

  it("a purchase invoice: we owe the vendor (negative) and stock goes up", () => {
    const p = computePosting({ ...base, docType: "purchase_invoice", customerId: null, vendorId: 9 });
    expect(p).toMatchObject({ partyId: 9, ledgerEffect: -1000, lineStockEffects: [2] });
  });

  it("a sales return: the customer's debt goes down and the goods come back into stock", () => {
    const p = computePosting({ ...base, docType: "sales_return", advance: 0 });
    expect(p).toMatchObject({ ledgerEffect: -1000, lineStockEffects: [2] });
  });

  it("a refund paid back on a sales return gives some of that credit back to the customer", () => {
    expect(computePosting({ ...base, docType: "sales_return", advance: 400 }).ledgerEffect).toBe(-600);
  });

  it("a purchase return: the vendor owes us the credit and the goods leave stock", () => {
    const p = computePosting({ ...base, docType: "purchase_return", customerId: null, vendorId: 9 });
    expect(p).toMatchObject({ ledgerEffect: 1000, lineStockEffects: [-2] });
  });

  it("drafts and cancelled documents have no effect", () => {
    expect(computePosting({ ...base, status: "Draft" })).toMatchObject({ ledgerEffect: 0, lineStockEffects: [0] });
    expect(computePosting({ ...base, status: "Cancelled" })).toMatchObject({ ledgerEffect: 0, lineStockEffects: [0] });
  });

  it("orders do not move stock or money", () => {
    expect(computePosting({ ...base, docType: "sales_order" })).toMatchObject({ ledgerEffect: 0, lineStockEffects: [0] });
  });

  it("a line without a product does not touch stock, but still counts in the total", () => {
    const p = computePosting({ ...base, lines: [{ ...base.lines[0], productId: null }] });
    expect(p).toMatchObject({ ledgerEffect: 1000, lineStockEffects: [0] });
  });
});
