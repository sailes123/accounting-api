/**
 * Writes a document's effect on party balances and product stock, inside the caller's transaction
 * (CLAUDE.md rule 5). Called with the effect a document had before a change (or none, for a new
 * document) and the effect it has now; only the difference is written.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { db, partiesTable, productsTable, productStockActivitiesTable } from "../db";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface StoredEffect {
  partyId: number | null;
  /** Rupees added to the party's ledger balance. */
  ledger: number;
  /** Signed stock change per product line; null product = no stock effect. */
  stock: { productId: number | null; change: number }[];
}

export const NO_EFFECT: StoredEffect = { partyId: null, ledger: 0, stock: [] };

/** Activity type shown in a product's stock history, per document type (the stock filters match these). */
export const STOCK_ACTIVITY: Record<string, string> = {
  sales_invoice: "Sales Invoice",
  purchase_invoice: "Purchase",
  sales_return: "Sales Return",
  purchase_return: "Purchase Return",
};

/** What a stock history line says about the document that caused it. */
export interface ActivityMeta {
  type: string;
  reference: string | null;
  partyName: string | null;
  remarks: string | null;
}

const paisa = (rupees: number) => Math.round((rupees + Number.EPSILON) * 100);

/** True when every given customer/vendor and product id belongs to this user. */
export async function ownsAll(tx: Tx, userId: number, partyIds: (number | null | undefined)[], productIds: (number | null | undefined)[]): Promise<boolean> {
  const parties = [...new Set(partyIds.filter((id): id is number => typeof id === "number"))];
  const products = [...new Set(productIds.filter((id): id is number => typeof id === "number"))];
  if (parties.length > 0) {
    const rows = await tx.select({ id: partiesTable.id }).from(partiesTable)
      .where(and(eq(partiesTable.userId, userId), inArray(partiesTable.id, parties)));
    if (rows.length !== parties.length) return false;
  }
  if (products.length > 0) {
    const rows = await tx.select({ id: productsTable.id }).from(productsTable)
      .where(and(eq(productsTable.userId, userId), inArray(productsTable.id, products)));
    if (rows.length !== products.length) return false;
  }
  return true;
}

/**
 * Moves the party balances and product stock from `before` to `after`. Product stock changes are
 * logged in the product's stock history, one line per product.
 */
export async function applyEffect(tx: Tx, userId: number, meta: ActivityMeta, before: StoredEffect, after: StoredEffect): Promise<void> {
  // Party balances, in paisa so the sums stay exact.
  const ledger = new Map<number, number>();
  const addLedger = (partyId: number | null, rupees: number) => {
    if (partyId === null || rupees === 0) return;
    ledger.set(partyId, (ledger.get(partyId) ?? 0) + paisa(rupees));
  };
  addLedger(before.partyId, -before.ledger);
  addLedger(after.partyId, after.ledger);
  for (const [partyId, deltaP] of ledger) {
    if (deltaP === 0) continue;
    await tx.update(partiesTable)
      .set({ ledgerBalance: sql`${partiesTable.ledgerBalance} + ${(deltaP / 100).toFixed(2)}` })
      .where(and(eq(partiesTable.id, partyId), eq(partiesTable.userId, userId)));
  }

  // Product stock, summed per product.
  const stock = new Map<number, number>();
  const addStock = (productId: number | null, change: number) => {
    if (productId === null || change === 0) return;
    stock.set(productId, (stock.get(productId) ?? 0) + paisa(change));
  };
  for (const line of before.stock) addStock(line.productId, -line.change);
  for (const line of after.stock) addStock(line.productId, line.change);
  for (const [productId, deltaP] of stock) {
    if (deltaP === 0) continue;
    const delta = deltaP / 100;
    const [updated] = await tx.update(productsTable)
      .set({ stock: sql`${productsTable.stock} + ${delta.toFixed(2)}` })
      .where(and(eq(productsTable.id, productId), eq(productsTable.userId, userId)))
      .returning({ stock: productsTable.stock });
    if (!updated) continue;
    await tx.insert(productStockActivitiesTable).values({
      productId,
      userId,
      type: meta.type,
      change: delta.toFixed(2),
      quantityAfter: updated.stock,
      adjustedDate: new Date().toISOString().slice(0, 10),
      remarks: meta.remarks,
      reference: meta.reference,
      partyName: meta.partyName,
    });
  }
}
