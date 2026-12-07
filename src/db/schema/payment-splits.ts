import { pgTable, text, serial, timestamp, numeric, integer, index } from "drizzle-orm/pg-core";
import { usersTable } from "./users";
import { paymentsTable } from "./payments";

/** How a payment was made: "Cash", "Online Transfer", "Cheque", ... */
export const PAYMENT_MODES = ["Cash", "Online Transfer", "Bank Transfer", "Cheque"] as const;
export type PaymentMode = (typeof PAYMENT_MODES)[number];

/**
 * One part of a payment (Payment In / Out) received or paid in a single mode.
 * A payment's `amount` is the sum of its splits, computed by the API.
 */
export const paymentSplitsTable = pgTable(
  "payment_splits",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
    paymentId: integer("payment_id").notNull().references(() => paymentsTable.id, { onDelete: "cascade" }),
    mode: text("mode", { enum: PAYMENT_MODES }).notNull(),
    /** Cash account, wallet or bank the money went to. */
    depositTo: text("deposit_to").notNull().default(""),
    /** Transaction reference or cheque number. */
    reference: text("reference").notNull().default(""),
    amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("payment_splits_user_payment_idx").on(t.userId, t.paymentId)],
);

export type PaymentSplit = typeof paymentSplitsTable.$inferSelect;
