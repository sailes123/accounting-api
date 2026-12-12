import { Router } from "express";
import { db, documentsTable, documentItemsTable, documentPaymentSplitsTable } from "../db";
import { eq, desc, and, inArray, sql } from "drizzle-orm";
import {
  CreateDocumentBody,
  UpdateDocumentBody,
  GetDocumentParams,
  UpdateDocumentParams,
  DeleteDocumentParams,
  ListDocumentsQueryParams,
} from "../lib/api";
import { resolvePagination, buildMeta } from "../lib/pagination";
import { amountMatchesSplits, fmtSplit, splitTotal } from "../lib/payment-splits";
import type { z } from "zod";

type UpdateDocumentInput = z.infer<typeof UpdateDocumentBody>;
import type { AuthRequest } from "../middlewares/auth";

const router = Router();

function fmtItem(i: typeof documentItemsTable.$inferSelect) {
  return {
    id: i.id,
    name: i.name,
    batch: i.batch,
    hsCode: i.hsCode,
    quantity: Number(i.quantity),
    price: Number(i.price),
    unit: i.unit,
    discount: Number(i.discount),
    discountType: i.discountType,
  };
}

type ItemInput = NonNullable<UpdateDocumentInput["items"]>[number];

function toItemRow(documentId: number, it: ItemInput) {
  return {
    documentId,
    name: it.name,
    batch: it.batch,
    hsCode: it.hsCode,
    quantity: String(it.quantity),
    price: String(it.price),
    unit: it.unit,
    discount: it.discount === undefined ? undefined : String(it.discount),
    discountType: it.discountType,
  };
}

type SplitRow = typeof documentPaymentSplitsTable.$inferSelect;
type SplitInput = NonNullable<UpdateDocumentInput["paymentSplits"]>[number];
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const SPLITS_MISMATCH = "Payment splits must add up to the advance amount";

/** Payment splits of the given documents, for this user only, grouped by document id. */
async function loadSplits(userId: number, documentIds: number[], tx: Tx | typeof db = db) {
  const byDoc = new Map<number, SplitRow[]>();
  if (documentIds.length === 0) return byDoc;
  const rows = await tx
    .select()
    .from(documentPaymentSplitsTable)
    .where(and(eq(documentPaymentSplitsTable.userId, userId), inArray(documentPaymentSplitsTable.documentId, documentIds)))
    .orderBy(documentPaymentSplitsTable.id);
  for (const row of rows) byDoc.set(row.documentId, [...(byDoc.get(row.documentId) ?? []), row]);
  return byDoc;
}

/** Insert the splits of a document that was just created or confirmed to belong to `userId`. */
async function insertSplits(tx: Tx, userId: number, documentId: number, splits: SplitInput[]): Promise<SplitRow[]> {
  if (splits.length === 0) return [];
  return tx
    .insert(documentPaymentSplitsTable)
    .values(splits.map((s) => ({ userId, documentId, mode: s.mode, depositTo: s.depositTo, reference: s.reference, amount: s.amount.toFixed(2) })))
    .returning();
}

function fmt(d: typeof documentsTable.$inferSelect, items: (typeof documentItemsTable.$inferSelect)[], splits: SplitRow[] = []) {
  return {
    id: d.id,
    docType: d.docType,
    sn: d.sn,
    docNo: d.docNo,
    docDate: d.docDate,
    dueDate: d.dueDate,
    supplyDate: d.supplyDate,
    reference: d.reference,
    customerId: d.customerId,
    vendorId: d.vendorId,
    taxPct: Number(d.taxPct),
    discountPct: Number(d.discountPct),
    advance: Number(d.advance),
    charges: Number(d.charges),
    remarks: d.remarks,
    terms: d.terms,
    reason: d.reason,
    status: d.status,
    linkedDocNo: d.linkedDocNo,
    paymentSplit: d.paymentSplit ? (JSON.parse(d.paymentSplit) as Record<string, number>) : undefined,
    items: items.map(fmtItem),
    paymentSplits: splits.map(fmtSplit),
    createdAt: d.createdAt.toISOString(),
  };
}

router.get("/", async (req, res) => {
  const userId = (req as AuthRequest).userId!;
  const parsed = ListDocumentsQueryParams.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid query" });
    return;
  }
  try {
    const conditions = [eq(documentsTable.userId, userId)];
    if (parsed.data.docType) conditions.push(eq(documentsTable.docType, parsed.data.docType));

    const { page, limit, offset } = resolvePagination(parsed.data.page, parsed.data.limit);

    const [{ total }] = await db
      .select({ total: sql<string>`count(*)` })
      .from(documentsTable)
      .where(and(...conditions));

    const docs = await db
      .select()
      .from(documentsTable)
      .where(and(...conditions))
      .orderBy(desc(documentsTable.createdAt))
      .limit(limit)
      .offset(offset);

    if (docs.length === 0) {
      res.json({ data: [], meta: buildMeta(page, limit, Number(total)) });
      return;
    }

    const items = await db
      .select()
      .from(documentItemsTable)
      .where(inArray(documentItemsTable.documentId, docs.map((d) => d.id)));

    const itemsByDoc = new Map<number, (typeof documentItemsTable.$inferSelect)[]>();
    for (const item of items) {
      const list = itemsByDoc.get(item.documentId) ?? [];
      list.push(item);
      itemsByDoc.set(item.documentId, list);
    }

    const splits = await loadSplits(userId, docs.map((d) => d.id));
    res.json({
      data: docs.map((d) => fmt(d, itemsByDoc.get(d.id) ?? [], splits.get(d.id))),
      meta: buildMeta(page, limit, Number(total)),
    });
  } catch (err) {
    req.log.error({ err }, "Failed to list documents");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/", async (req, res) => {
  const userId = (req as AuthRequest).userId!;
  const parsed = CreateDocumentBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request body" });
    return;
  }
  const { items, paymentSplit, paymentSplits, ...rest } = parsed.data;
  const hasSplits = Boolean(paymentSplits?.length);
  if (paymentSplits && hasSplits && !amountMatchesSplits(rest.advance, paymentSplits)) {
    res.status(400).json({ error: SPLITS_MISMATCH });
    return;
  }
  try {
    const result = await db.transaction(async (tx) => {
      const [doc] = await tx
        .insert(documentsTable)
        .values({
          userId,
          ...rest,
          taxPct: rest.taxPct === undefined ? undefined : String(rest.taxPct),
          discountPct: rest.discountPct === undefined ? undefined : String(rest.discountPct),
          // With splits, the amount received is their sum, worked out here.
          advance: paymentSplits && hasSplits ? splitTotal(paymentSplits) : rest.advance === undefined ? undefined : String(rest.advance),
          charges: rest.charges === undefined ? undefined : String(rest.charges),
          paymentSplit: paymentSplit ? JSON.stringify(paymentSplit) : undefined,
        })
        .returning();
      const insertedItems = await tx
        .insert(documentItemsTable)
        .values(items.map((it) => toItemRow(doc.id, it)))
        .returning();
      const insertedSplits = await insertSplits(tx, userId, doc.id, paymentSplits ?? []);
      return { doc, insertedItems, insertedSplits };
    });
    res.status(201).json(fmt(result.doc, result.insertedItems, result.insertedSplits));
  } catch (err) {
    req.log.error({ err }, "Failed to create document");
    res.status(500).json({ error: "Internal server error" });
  }
});

/** Today's date (YYYY-MM-DD) in Nepal time (UTC+5:45), so late-evening conversions get the right day. */
function todayInNepal(): string {
  return new Date(Date.now() + (5 * 60 + 45) * 60_000).toISOString().slice(0, 10);
}

/**
 * Convert a pending sales order into a sales invoice. In one transaction:
 * create the invoice (header + items copied from the order) and mark the order "Converted".
 */
router.post("/:id/convert", async (req, res) => {
  const userId = (req as AuthRequest).userId!;
  const parsed = GetDocumentParams.safeParse({ id: Number(req.params.id) });
  if (!parsed.success || !Number.isInteger(parsed.data.id) || parsed.data.id <= 0) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  try {
    const result = await db.transaction(async (tx) => {
      const [order] = await tx
        .select()
        .from(documentsTable)
        .where(and(eq(documentsTable.id, parsed.data.id), eq(documentsTable.userId, userId)))
        .for("update");
      if (!order) return { status: 404 as const, error: "Not found" };
      if (order.docType !== "sales_order") return { status: 422 as const, error: "Only sales orders can be converted" };
      if (order.status !== "Pending") return { status: 409 as const, error: "Only pending sales orders can be converted" };

      const orderItems = await tx.select().from(documentItemsTable).where(eq(documentItemsTable.documentId, order.id));
      const [{ count }] = await tx
        .select({ count: sql<string>`count(*)` })
        .from(documentsTable)
        .where(and(eq(documentsTable.userId, userId), eq(documentsTable.docType, "sales_invoice")));
      const seq = Number(count) + 1;
      const today = todayInNepal();

      const [invoice] = await tx
        .insert(documentsTable)
        .values({
          userId,
          docType: "sales_invoice",
          sn: String(seq),
          docNo: `INV-${today.slice(0, 4)}-${String(seq).padStart(3, "0")}`,
          docDate: today,
          dueDate: order.supplyDate,
          customerId: order.customerId,
          reference: order.docNo,
          linkedDocNo: order.docNo,
          taxPct: order.taxPct,
          discountPct: order.discountPct,
          advance: order.advance,
          charges: order.charges,
          remarks: order.remarks,
          terms: order.terms,
          status: "Pending",
        })
        .returning();

      const invoiceItems = orderItems.length === 0 ? [] : await tx
        .insert(documentItemsTable)
        .values(orderItems.map(({ id: _id, documentId: _documentId, ...item }) => ({ ...item, documentId: invoice.id })))
        .returning();

      await tx
        .update(documentsTable)
        .set({ status: "Converted", linkedDocNo: invoice.docNo })
        .where(eq(documentsTable.id, order.id));

      return { status: 201 as const, invoice, invoiceItems };
    });

    if ("error" in result) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.status(201).json(fmt(result.invoice, result.invoiceItems));
  } catch (err) {
    req.log.error({ err }, "Failed to convert sales order");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/:id", async (req, res) => {
  const userId = (req as AuthRequest).userId!;
  const parsed = GetDocumentParams.safeParse({ id: Number(req.params.id) });
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  try {
    const [doc] = await db
      .select()
      .from(documentsTable)
      .where(and(eq(documentsTable.id, parsed.data.id), eq(documentsTable.userId, userId)));
    if (!doc) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const items = await db
      .select()
      .from(documentItemsTable)
      .where(eq(documentItemsTable.documentId, doc.id));
    const splits = await loadSplits(userId, [doc.id]);
    res.json(fmt(doc, items, splits.get(doc.id)));
  } catch (err) {
    req.log.error({ err }, "Failed to get document");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.patch("/:id", async (req, res) => {
  const userId = (req as AuthRequest).userId!;
  const idParsed = UpdateDocumentParams.safeParse({ id: Number(req.params.id) });
  if (!idParsed.success) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const parsed = UpdateDocumentBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request body" });
    return;
  }
  const { items, paymentSplit, paymentSplits, ...rest } = parsed.data;
  if (paymentSplits?.length && !amountMatchesSplits(rest.advance, paymentSplits)) {
    res.status(400).json({ error: SPLITS_MISMATCH });
    return;
  }
  const updates: Record<string, unknown> = {};
  if (rest.docType !== undefined) updates.docType = rest.docType;
  if (rest.sn !== undefined) updates.sn = rest.sn;
  if (rest.docNo !== undefined) updates.docNo = rest.docNo;
  if (rest.docDate !== undefined) updates.docDate = rest.docDate;
  if (rest.dueDate !== undefined) updates.dueDate = rest.dueDate;
  if (rest.supplyDate !== undefined) updates.supplyDate = rest.supplyDate;
  if (rest.reference !== undefined) updates.reference = rest.reference;
  if (rest.customerId !== undefined) updates.customerId = rest.customerId;
  if (rest.vendorId !== undefined) updates.vendorId = rest.vendorId;
  if (rest.taxPct !== undefined) updates.taxPct = String(rest.taxPct);
  if (rest.discountPct !== undefined) updates.discountPct = String(rest.discountPct);
  if (rest.advance !== undefined) updates.advance = String(rest.advance);
  if (rest.charges !== undefined) updates.charges = String(rest.charges);
  if (rest.remarks !== undefined) updates.remarks = rest.remarks;
  if (rest.terms !== undefined) updates.terms = rest.terms;
  if (rest.reason !== undefined) updates.reason = rest.reason;
  if (rest.status !== undefined) updates.status = rest.status;
  if (rest.linkedDocNo !== undefined) updates.linkedDocNo = rest.linkedDocNo;
  if (paymentSplit !== undefined) updates.paymentSplit = JSON.stringify(paymentSplit);
  if (paymentSplits?.length) updates.advance = splitTotal(paymentSplits);

  try {
    const result = await db.transaction(async (tx) => {
      const [doc] = await tx
        .update(documentsTable)
        .set(updates)
        .where(and(eq(documentsTable.id, idParsed.data.id), eq(documentsTable.userId, userId)))
        .returning();
      if (!doc) return null;

      // The update above is scoped to the caller, so the splits are only replaced on their own document.
      let docSplits: SplitRow[];
      if (paymentSplits) {
        await tx
          .delete(documentPaymentSplitsTable)
          .where(and(eq(documentPaymentSplitsTable.documentId, doc.id), eq(documentPaymentSplitsTable.userId, userId)));
        docSplits = await insertSplits(tx, userId, doc.id, paymentSplits);
      } else {
        docSplits = (await loadSplits(userId, [doc.id], tx)).get(doc.id) ?? [];
      }

      if (items) {
        await tx.delete(documentItemsTable).where(eq(documentItemsTable.documentId, doc.id));
        const insertedItems = await tx
          .insert(documentItemsTable)
          .values(items.map((it) => toItemRow(doc.id, it)))
          .returning();
        return { doc, docItems: insertedItems, docSplits };
      }
      const docItems = await tx.select().from(documentItemsTable).where(eq(documentItemsTable.documentId, doc.id));
      return { doc, docItems, docSplits };
    });
    if (!result) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(fmt(result.doc, result.docItems, result.docSplits));
  } catch (err) {
    req.log.error({ err }, "Failed to update document");
    res.status(500).json({ error: "Internal server error" });
  }
});

router.delete("/:id", async (req, res) => {
  const userId = (req as AuthRequest).userId!;
  const parsed = DeleteDocumentParams.safeParse({ id: Number(req.params.id) });
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  try {
    const deleted = await db.transaction(async (tx) => {
      // Confirm the document belongs to the caller before touching its items (tenant isolation).
      const [doc] = await tx
        .select({ id: documentsTable.id })
        .from(documentsTable)
        .where(and(eq(documentsTable.id, parsed.data.id), eq(documentsTable.userId, userId)));
      if (!doc) return false;
      await tx.delete(documentItemsTable).where(eq(documentItemsTable.documentId, doc.id));
      await tx
        .delete(documentsTable)
        .where(and(eq(documentsTable.id, doc.id), eq(documentsTable.userId, userId)));
      return true;
    });
    if (!deleted) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(204).send();
  } catch (err) {
    req.log.error({ err }, "Failed to delete document");
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
