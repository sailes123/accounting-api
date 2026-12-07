import { Router } from "express";
import { db, paymentsTable, paymentSplitsTable } from "../db";
import { eq, desc, and, sql, inArray } from "drizzle-orm";
import {
  CreatePaymentBody,
  UpdatePaymentBody,
  GetPaymentParams,
  UpdatePaymentParams,
  DeletePaymentParams,
  ListPaymentsQueryParams,
} from "../lib/api";
import { resolvePagination, buildMeta } from "../lib/pagination";
import { amountMatchesSplits, fmtSplit, splitMethod, splitTotal } from "../lib/payment-splits";
import type { AuthRequest } from "../middlewares/auth";

const router = Router();

type PaymentRow = typeof paymentsTable.$inferSelect;
type SplitRow = typeof paymentSplitsTable.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const SPLITS_MISMATCH = "Split amounts must add up to the received amount";

/** Splits of the given payments, for this user only, grouped by payment id. */
async function loadSplits(userId: number, paymentIds: number[], tx: Tx | typeof db = db) {
  const byPayment = new Map<number, SplitRow[]>();
  if (paymentIds.length === 0) return byPayment;
  const rows = await tx
    .select()
    .from(paymentSplitsTable)
    .where(and(eq(paymentSplitsTable.userId, userId), inArray(paymentSplitsTable.paymentId, paymentIds)))
    .orderBy(paymentSplitsTable.id);
  for (const row of rows) byPayment.set(row.paymentId, [...(byPayment.get(row.paymentId) ?? []), row]);
  return byPayment;
}

/** Insert the splits of a payment that was just created or confirmed to belong to `userId`. */
async function insertSplits(tx: Tx, userId: number, paymentId: number, splits: { mode: SplitRow["mode"]; depositTo: string; reference: string; amount: number }[]) {
  return tx
    .insert(paymentSplitsTable)
    .values(splits.map((s) => ({ userId, paymentId, mode: s.mode, depositTo: s.depositTo, reference: s.reference, amount: s.amount.toFixed(2) })))
    .returning();
}

function fmt(p: PaymentRow, splits: SplitRow[] = []) {
  return {
    id: p.id,
    direction: p.direction,
    receiptNo: p.receiptNo,
    date: p.date,
    customerId: p.customerId,
    vendorId: p.vendorId,
    partyName: p.partyName,
    amount: Number(p.amount),
    method: p.method,
    remarks: p.remarks,
    splits: splits.map(fmtSplit),
    createdAt: p.createdAt.toISOString(),
  };
}

router.get("/", async (req, res) => {
  const userId = (req as AuthRequest).userId!;
  const parsed = ListPaymentsQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid query" });
    return;
  }
  try {
    const conditions = [eq(paymentsTable.userId, userId)];
    if (parsed.data.direction) conditions.push(eq(paymentsTable.direction, parsed.data.direction));

    const { page, limit, offset } = resolvePagination(parsed.data.page, parsed.data.limit);

    const [{ total }] = await db
      .select({ total: sql<string>`count(*)` })
      .from(paymentsTable)
      .where(and(...conditions));

    const payments = await db
      .select()
      .from(paymentsTable)
      .where(and(...conditions))
      .orderBy(desc(paymentsTable.createdAt))
      .limit(limit)
      .offset(offset);

    const splits = await loadSplits(userId, payments.map((p) => p.id));
    res.json({ data: payments.map((p) => fmt(p, splits.get(p.id))), meta: buildMeta(page, limit, Number(total)) });
  } catch (err) {
    req.log.error({ err }, "Failed to list payments");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/", async (req, res) => {
  const userId = (req as AuthRequest).userId!;
  const parsed = CreatePaymentBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request body" });
    return;
  }
  const { amount, splits, ...rest } = parsed.data;
  if (splits && !amountMatchesSplits(amount, splits)) {
    res.status(400).json({ error: SPLITS_MISMATCH });
    return;
  }
  try {
    // With splits, the amount and method are worked out here from the splits, not taken from the client.
    const result = await db.transaction(async (tx) => {
      const [payment] = await tx
        .insert(paymentsTable)
        .values({
          userId,
          ...rest,
          amount: splits ? splitTotal(splits) : String(amount),
          method: splits ? splitMethod(splits) : rest.method,
        })
        .returning();
      const inserted = splits ? await insertSplits(tx, userId, payment.id, splits) : [];
      return { payment, inserted };
    });
    res.status(201).json(fmt(result.payment, result.inserted));
  } catch (err) {
    req.log.error({ err }, "Failed to create payment");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/:id", async (req, res) => {
  const userId = (req as AuthRequest).userId!;
  const parsed = GetPaymentParams.safeParse({ id: Number(req.params.id) });
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  try {
    const [payment] = await db
      .select()
      .from(paymentsTable)
      .where(and(eq(paymentsTable.id, parsed.data.id), eq(paymentsTable.userId, userId)));
    if (!payment) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const splits = await loadSplits(userId, [payment.id]);
    res.json(fmt(payment, splits.get(payment.id)));
  } catch (err) {
    req.log.error({ err }, "Failed to get payment");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.patch("/:id", async (req, res) => {
  const userId = (req as AuthRequest).userId!;
  const idParsed = UpdatePaymentParams.safeParse({ id: Number(req.params.id) });
  if (!idParsed.success) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const parsed = UpdatePaymentBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request body" });
    return;
  }
  const updates: Record<string, unknown> = {};
  const d = parsed.data;
  if (d.receiptNo !== undefined) updates.receiptNo = d.receiptNo;
  if (d.date !== undefined) updates.date = d.date;
  if (d.customerId !== undefined) updates.customerId = d.customerId;
  if (d.vendorId !== undefined) updates.vendorId = d.vendorId;
  if (d.partyName !== undefined) updates.partyName = d.partyName;
  if (d.amount !== undefined) updates.amount = String(d.amount);
  if (d.method !== undefined) updates.method = d.method;
  if (d.remarks !== undefined) updates.remarks = d.remarks;
  if (d.splits) {
    if (!amountMatchesSplits(d.amount, d.splits)) {
      res.status(400).json({ error: SPLITS_MISMATCH });
      return;
    }
    updates.amount = splitTotal(d.splits);
    updates.method = splitMethod(d.splits);
  }
  try {
    const result = await db.transaction(async (tx) => {
      // The update is scoped to the caller, so the splits below are only replaced on their own payment.
      const [payment] = await tx
        .update(paymentsTable)
        .set(updates)
        .where(and(eq(paymentsTable.id, idParsed.data.id), eq(paymentsTable.userId, userId)))
        .returning();
      if (!payment) return null;
      if (d.splits) {
        await tx
          .delete(paymentSplitsTable)
          .where(and(eq(paymentSplitsTable.paymentId, payment.id), eq(paymentSplitsTable.userId, userId)));
        return { payment, splits: await insertSplits(tx, userId, payment.id, d.splits) };
      }
      const splits = await loadSplits(userId, [payment.id], tx);
      return { payment, splits: splits.get(payment.id) ?? [] };
    });
    if (!result) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(fmt(result.payment, result.splits));
  } catch (err) {
    req.log.error({ err }, "Failed to update payment");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.delete("/:id", async (req, res) => {
  const userId = (req as AuthRequest).userId!;
  const parsed = DeletePaymentParams.safeParse({ id: Number(req.params.id) });
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  try {
    await db
      .delete(paymentsTable)
      .where(and(eq(paymentsTable.id, parsed.data.id), eq(paymentsTable.userId, userId)));
    res.status(204).send();
  } catch (err) {
    req.log.error({ err }, "Failed to delete payment");
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
