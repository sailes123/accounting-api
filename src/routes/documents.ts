import { Router } from "express";
import { db, documentsTable, documentItemsTable, documentPaymentSplitsTable, partiesTable } from "../db";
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
import { computePosting, isPosted, type Posting, type PostingDocType, type PostingLine } from "../lib/document-posting";
import { applyEffect, NO_EFFECT, ownsAll, STOCK_ACTIVITY, type ActivityMeta, type StoredEffect } from "../lib/document-ledger";
import type { z } from "zod";

type UpdateDocumentInput = z.infer<typeof UpdateDocumentBody>;
import type { AuthRequest } from "../middlewares/auth";

const router = Router();

type DocRow = typeof documentsTable.$inferSelect;
type ItemRow = typeof documentItemsTable.$inferSelect;

const UNKNOWN_REFERENCE = "Customer, vendor or product not found";

function fmtItem(i: ItemRow) {
  return {
    id: i.id,
    productId: i.productId,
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
    productId: it.productId ?? null,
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

function fmt(d: DocRow, items: ItemRow[], splits: SplitRow[] = []) {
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

/* ─── Effects on party balances and stock ─────────────────────────────────────────────────────── */

/** A line as the posting rules read it (DB rows hold numeric strings). */
function postingLine(it: { productId?: number | null; quantity: number | string; price: number | string; discount?: number | string | null; discountType?: "percent" | "amount" | null }): PostingLine {
  return {
    productId: it.productId ?? null,
    quantity: Number(it.quantity),
    price: Number(it.price),
    discount: Number(it.discount ?? 0),
    discountType: it.discountType ?? "percent",
  };
}

/** Sum of a document's per-mode payment split (`paymentSplit`), in rupees. */
function paidOnInvoiceOf(raw: string | null): number {
  const split = raw ? (JSON.parse(raw) as Record<string, number>) : {};
  return Object.values(split).reduce((sum, n) => sum + (Number(n) || 0), 0);
}

/** The effect a saved document has now, as it was stored the last time it was written. */
function storedEffectOf(doc: DocRow, items: ItemRow[]): StoredEffect {
  return {
    partyId: doc.customerId ?? doc.vendorId ?? null,
    ledger: Number(doc.ledgerEffect),
    stock: items.map((i) => ({ productId: i.productId, change: Number(i.stockEffect) })),
  };
}

/** The stock history line for a document; `remarks` says why it moved (cancelled, deleted). */
async function activityOf(tx: Tx, doc: Pick<DocRow, "docType" | "docNo" | "sn" | "status" | "customerId" | "vendorId">, remarks: string | null): Promise<ActivityMeta> {
  const partyId = doc.customerId ?? doc.vendorId ?? null;
  const [party] = partyId === null ? [] : await tx.select({ name: partiesTable.name }).from(partiesTable).where(eq(partiesTable.id, partyId));
  return {
    type: STOCK_ACTIVITY[doc.docType] ?? "Document",
    reference: doc.docNo || doc.sn || null,
    partyName: party?.name ?? null,
    remarks,
  };
}

/**
 * Store what a saved document now does to the books and move the party balance and stock from
 * `before` to that. Runs inside the caller's transaction, after the document and its items are written.
 */
async function settleDocument(tx: Tx, userId: number, before: StoredEffect, doc: DocRow, items: ItemRow[]): Promise<Posting> {
  const posting = computePosting({
    docType: doc.docType as PostingDocType,
    status: doc.status,
    customerId: doc.customerId,
    vendorId: doc.vendorId,
    discountPct: Number(doc.discountPct),
    taxPct: Number(doc.taxPct),
    charges: Number(doc.charges),
    advance: Number(doc.advance),
    paidOnInvoice: paidOnInvoiceOf(doc.paymentSplit),
    lines: items.map(postingLine),
  });
  await tx
    .update(documentsTable)
    .set({ ledgerEffect: posting.ledgerEffect.toFixed(2) })
    .where(and(eq(documentsTable.id, doc.id), eq(documentsTable.userId, userId)));
  for (const [i, item] of items.entries()) {
    await tx
      .update(documentItemsTable)
      .set({ stockEffect: posting.lineStockEffects[i].toFixed(2) })
      .where(eq(documentItemsTable.id, item.id));
  }
  await applyEffect(tx, userId, await activityOf(tx, doc, isPosted(doc.status) ? null : "Cancelled"), before, {
    partyId: posting.partyId,
    ledger: posting.ledgerEffect,
    stock: items.map((item, i) => ({ productId: item.productId, change: posting.lineStockEffects[i] })),
  });
  return posting;
}

/** Answer for a request whose customer, vendor or product id is not the user's. */
const refused = { status: 400 as const, error: UNKNOWN_REFERENCE };

/**
 * Today's date (YYYY-MM-DD) in Nepal time (UTC+5:45), so late-evening conversions get the right day.
 */
function todayInNepal(): string {
  return new Date(Date.now() + (5 * 60 + 45) * 60_000).toISOString().slice(0, 10);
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

    const itemsByDoc = new Map<number, ItemRow[]>();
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
      if (!(await ownsAll(tx, userId, [rest.customerId, rest.vendorId], items.map((i) => i.productId)))) return refused;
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
      // Worked out from the saved row, so the server's defaults (tax, status) count.
      const [saved] = await tx.select().from(documentsTable).where(eq(documentsTable.id, doc.id));
      await settleDocument(tx, userId, NO_EFFECT, saved, insertedItems);
      return { status: 201 as const, doc: saved, insertedItems, insertedSplits };
    });
    if ("error" in result) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.status(201).json(fmt(result.doc, result.insertedItems, result.insertedSplits));
  } catch (err) {
    req.log.error({ err }, "Failed to create document");
    res.status(500).json({ error: "Internal server error" });
  }
});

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
        .values(orderItems.map(({ id: _id, documentId: _documentId, stockEffect: _stockEffect, ...item }) => ({ ...item, documentId: invoice.id })))
        .returning();

      // The invoice is posted from now on: it moves the customer's balance and the stock of its products.
      await settleDocument(tx, userId, NO_EFFECT, invoice, invoiceItems);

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
      // Lock the document, then read what it did before this change, so that change can be reversed exactly.
      const [before] = await tx
        .select()
        .from(documentsTable)
        .where(and(eq(documentsTable.id, idParsed.data.id), eq(documentsTable.userId, userId)))
        .for("update");
      if (!before) return null;
      const oldItems = await tx.select().from(documentItemsTable).where(eq(documentItemsTable.documentId, before.id)).orderBy(documentItemsTable.id);
      const beforeEffect = storedEffectOf(before, oldItems);

      const nextCustomer = rest.customerId !== undefined ? rest.customerId : before.customerId;
      const nextVendor = rest.vendorId !== undefined ? rest.vendorId : before.vendorId;
      if (!(await ownsAll(tx, userId, [nextCustomer, nextVendor], (items ?? oldItems).map((i) => i.productId)))) return refused;

      const [doc] = await tx
        .update(documentsTable)
        .set(updates)
        .where(and(eq(documentsTable.id, before.id), eq(documentsTable.userId, userId)))
        .returning();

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

      let docItems: ItemRow[];
      if (items) {
        await tx.delete(documentItemsTable).where(eq(documentItemsTable.documentId, doc.id));
        docItems = await tx
          .insert(documentItemsTable)
          .values(items.map((it) => toItemRow(doc.id, it)))
          .returning();
      } else {
        docItems = oldItems;
      }
      await settleDocument(tx, userId, beforeEffect, doc, docItems);
      return { status: 200 as const, doc, docItems, docSplits };
    });
    if (!result) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (result.status !== 200) {
      res.status(result.status).json({ error: result.error });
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
        .select()
        .from(documentsTable)
        .where(and(eq(documentsTable.id, parsed.data.id), eq(documentsTable.userId, userId)))
        .for("update");
      if (!doc) return false;
      const items = await tx.select().from(documentItemsTable).where(eq(documentItemsTable.documentId, doc.id));
      // Whatever the document did to the balances and stock is undone.
      await applyEffect(tx, userId, await activityOf(tx, doc, "Deleted"), storedEffectOf(doc, items), NO_EFFECT);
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
