import { pgTable, text, serial, timestamp, numeric, integer, boolean } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const productsTable = pgTable("products", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull(),
  type: text("type", { enum: ["Goods", "Services"] }).notNull().default("Goods"),
  name: text("name").notNull(),
  category: text("category"),
  subCategory: text("sub_category"),
  hsnCode: text("hsn_code"),
  sku: text("sku"),
  reorderPoint: numeric("reorder_point", { precision: 12, scale: 2 }),
  description: text("description"),
  unit: text("unit"),
  subUnit: text("sub_unit"),
  unitConvFrom: numeric("unit_conv_from", { precision: 12, scale: 2 }),
  unitConvTo: numeric("unit_conv_to", { precision: 12, scale: 2 }),
  stock: numeric("stock", { precision: 12, scale: 2 }).notNull().default("0"),
  sellingPrice: numeric("selling_price", { precision: 12, scale: 2 }).notNull(),
  purchasePrice: numeric("purchase_price", { precision: 12, scale: 2 }).notNull(),
  secondarySellingPrice: numeric("secondary_selling_price", { precision: 12, scale: 2 }),
  size: text("size"),
  batch: text("batch"),
  expiryDate: text("expiry_date"),
  customerId: integer("customer_id"),
  purchaseNonTaxable: boolean("purchase_non_taxable").notNull().default(false),
  salesNonTaxable: boolean("sales_non_taxable").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const productStockActivitiesTable = pgTable("product_stock_activities", {
  id: serial("id").primaryKey(),
  productId: integer("product_id").notNull().references(() => productsTable.id, { onDelete: "cascade" }),
  userId: integer("user_id").notNull(),
  type: text("type").notNull().default("Add Stock"),
  change: numeric("change", { precision: 12, scale: 2 }).notNull(),
  quantityAfter: numeric("quantity_after", { precision: 12, scale: 2 }).notNull(),
  purchasePrice: numeric("purchase_price", { precision: 12, scale: 2 }),
  adjustedDate: text("adjusted_date"),
  remarks: text("remarks"),
  /** Number of the document that moved the stock (e.g. INV-2026-001), when a sale or purchase did. */
  reference: text("reference"),
  /** The customer or vendor on that document. */
  partyName: text("party_name"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const insertProductSchema = createInsertSchema(productsTable).omit({ id: true, userId: true, createdAt: true });
export type InsertProduct = z.infer<typeof insertProductSchema>;
export type Product = typeof productsTable.$inferSelect;
