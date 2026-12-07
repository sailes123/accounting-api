import { pgTable, text, serial, timestamp, numeric, integer, index } from "drizzle-orm/pg-core";
import { usersTable } from "./users";
import { documentsTable } from "./documents";
import { PAYMENT_MODES } from "./payment-splits";

/**
 * How the money on a document was paid: received on a sales order ("I have received the payment")
 * or refunded on a sales return. The splits add up to the document's `advance`.
 */
export const documentPaymentSplitsTable = pgTable(
  "document_payment_splits",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
    documentId: integer("document_id").notNull().references(() => documentsTable.id, { onDelete: "cascade" }),
    mode: text("mode", { enum: PAYMENT_MODES }).notNull(),
    depositTo: text("deposit_to").notNull().default(""),
    reference: text("reference").notNull().default(""),
    amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("document_payment_splits_user_document_idx").on(t.userId, t.documentId)],
);

export type DocumentPaymentSplit = typeof documentPaymentSplitsTable.$inferSelect;
