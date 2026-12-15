/**
 * What a saved document does to the books: its change to the party's balance and to product stock.
 *
 * Party ledger (`parties.ledger_balance`) = the amount the party owes us. Positive: a customer owes us
 * or we have paid a vendor in advance. Negative: we owe the vendor, or the customer has credit.
 * Stock change is per product, in the product's unit.
 *
 * Only posted documents count. Drafts and cancelled documents have no effect, and neither do orders:
 * an order promises a sale but does not move stock or money. Converting an order makes an invoice,
 * which then counts.
 */
import { computeTotals, type LineDiscountType, type DocumentTotals } from "./totals";

export type PostingDocType =
  | "sales_order"
  | "purchase_order"
  | "sales_invoice"
  | "purchase_invoice"
  | "sales_return"
  | "purchase_return";

export interface PostingLine {
  productId: number | null;
  quantity: number;
  price: number;
  discount: number;
  discountType: LineDiscountType;
}

export interface PostingInput {
  docType: PostingDocType;
  status: string;
  customerId: number | null;
  vendorId: number | null;
  discountPct: number;
  taxPct: number;
  charges: number;
  advance: number;
  /** Money received on the invoice itself, from its per-mode payment split. */
  paidOnInvoice: number;
  lines: PostingLine[];
}

export interface Posting {
  /** The party this document belongs to (customer, or vendor for purchases). */
  partyId: number | null;
  totals: DocumentTotals;
  /** Change to the party's ledger balance, in rupees. */
  ledgerEffect: number;
  /** Change to each line's product stock, in the same order as the lines. 0 when there is no product. */
  lineStockEffects: number[];
}

const toPaisa = (rupees: number) => Math.round((rupees + Number.EPSILON) * 100);
const fromPaisa = (paisa: number) => paisa / 100;

/** Drafts and cancelled documents are not posted. */
export const isPosted = (status: string) => status !== "Draft" && status !== "Cancelled";

/** Sign of a line's quantity on product stock: sales and purchase returns move goods the other way. */
const STOCK_SIGN: Record<PostingDocType, number> = {
  sales_order: 0,
  purchase_order: 0,
  sales_invoice: -1,
  purchase_invoice: 1,
  sales_return: 1,
  purchase_return: -1,
};

export function computePosting(input: PostingInput): Posting {
  const totals = computeTotals({
    lines: input.lines,
    discountPct: input.discountPct,
    taxPct: input.taxPct,
    charges: input.charges,
    advance: input.advance,
  });
  const posted = isPosted(input.status);
  const partyId = input.customerId ?? input.vendorId ?? null;

  const grandP = toPaisa(totals.grandTotal);
  const advanceP = toPaisa(totals.advance);
  const paidP = toPaisa(Math.max(0, input.paidOnInvoice));
  // Invoice: what the customer still owes (or we still owe the vendor). Return: the credit we give, less any refund paid back.
  const invoiceOwedP = grandP - advanceP - paidP;
  const returnCreditP = grandP - advanceP;

  let ledgerP = 0;
  if (posted) {
    if (input.docType === "sales_invoice") ledgerP = invoiceOwedP;
    else if (input.docType === "purchase_invoice") ledgerP = -invoiceOwedP;
    else if (input.docType === "sales_return") ledgerP = -returnCreditP;
    else if (input.docType === "purchase_return") ledgerP = returnCreditP;
  }

  const sign = posted ? STOCK_SIGN[input.docType] : 0;
  const lineStockEffects = input.lines.map((line) =>
    line.productId && sign !== 0 ? fromPaisa(toPaisa(sign * line.quantity)) : 0,
  );

  return { partyId, totals, ledgerEffect: fromPaisa(ledgerP), lineStockEffects };
}
