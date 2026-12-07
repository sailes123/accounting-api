import type { z } from "zod";
import type { PaymentSplitInput } from "./api";

type SplitInput = z.infer<typeof PaymentSplitInput>;

const toPaisa = (rupees: number) => Math.round(rupees * 100);

/** Sum of the split amounts, added in integer paisa so no float error creeps in. Returned as a 2-dp string for numeric columns. */
export function splitTotal(splits: readonly SplitInput[]): string {
  const paisa = splits.reduce((sum, s) => sum + toPaisa(s.amount), 0);
  return (paisa / 100).toFixed(2);
}

/** The payment's `method` column: the single mode, or "Split" when several modes were used. */
export function splitMethod(splits: readonly SplitInput[]): string {
  const modes = [...new Set(splits.map((s) => s.mode))];
  return modes.length === 1 ? modes[0] : "Split";
}

/** Does the `amount` the client sent (if any) match the split total, to the paisa? */
export function amountMatchesSplits(amount: number | undefined, splits: readonly SplitInput[]): boolean {
  return amount === undefined || toPaisa(amount) === Math.round(Number(splitTotal(splits)) * 100);
}

/** API shape of a stored split row (payment or document). */
export function fmtSplit(s: { id: number; mode: string; depositTo: string; reference: string; amount: string }) {
  return { id: s.id, mode: s.mode, depositTo: s.depositTo, reference: s.reference, amount: Number(s.amount) };
}
