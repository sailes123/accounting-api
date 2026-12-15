/**
 * Document totals, computed by the server (CLAUDE.md rule 3). Same rules as the client's preview
 * (`calcOrderTotals` in accounting-client), but done in whole paisa so no float drift creeps in.
 */

export type LineDiscountType = "percent" | "amount";

export interface TotalsLine {
  quantity: number;
  price: number;
  discount: number;
  discountType: LineDiscountType;
}

export interface TotalsInput {
  lines: TotalsLine[];
  discountPct: number;
  taxPct: number;
  charges: number;
  advance: number;
}

/** All amounts are rupees with two decimals. */
export interface DocumentTotals {
  subTotal: number;
  lineDiscountTotal: number;
  discountAmount: number;
  taxAmount: number;
  charges: number;
  grandTotal: number;
  advance: number;
  /** Grand total minus advance, never negative. */
  remaining: number;
}

const toPaisa = (rupees: number) => Math.round((rupees + Number.EPSILON) * 100);
const toRupees = (paisa: number) => paisa / 100;
const nonNeg = (n: number) => Math.max(0, n);

/** Share of an amount in paisa, rounded to the paisa. */
const percentOf = (paisa: number, pct: number) => Math.round((paisa * nonNeg(pct)) / 100);

export function computeTotals({ lines, discountPct, taxPct, charges, advance }: TotalsInput): DocumentTotals {
  let subTotalP = 0;
  let lineDiscountP = 0;
  for (const line of lines) {
    const grossP = toPaisa(nonNeg(line.quantity) * nonNeg(line.price));
    const rawP = line.discountType === "percent"
      ? Math.round((grossP * Math.min(nonNeg(line.discount), 100)) / 100)
      : toPaisa(nonNeg(line.discount));
    const discountP = Math.min(rawP, grossP);
    lineDiscountP += discountP;
    subTotalP += grossP - discountP;
  }
  const docDiscountP = percentOf(subTotalP, discountPct);
  const taxP = percentOf(subTotalP, taxPct);
  const chargesP = nonNeg(toPaisa(charges));
  const grandP = nonNeg(subTotalP - docDiscountP + taxP + chargesP);
  const advanceP = nonNeg(toPaisa(advance));
  return {
    subTotal: toRupees(subTotalP),
    lineDiscountTotal: toRupees(lineDiscountP),
    discountAmount: toRupees(docDiscountP),
    taxAmount: toRupees(taxP),
    charges: toRupees(chargesP),
    grandTotal: toRupees(grandP),
    advance: toRupees(advanceP),
    remaining: toRupees(nonNeg(grandP - advanceP)),
  };
}
