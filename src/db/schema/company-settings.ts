import { pgTable, serial, integer, text, timestamp, uniqueIndex, jsonb } from "drizzle-orm/pg-core";
import type { PaymentMode } from "./payment-splits";

/** Offered until the user changes them in Settings → Payment Modes. */
export const DEFAULT_PAYMENT_BANKS = ["Nic Bank", "Citizen Bank", "Global IME Bank", "Nepal Bank"];
export const DEFAULT_PAYMENT_WALLETS = ["eSewa", "Khalti", "Fonepay"];

export const companySettingsTable = pgTable("company_settings", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull(),
  shopName: text("shop_name").notNull().default(""),
  phone: text("phone").notNull().default(""),
  address: text("address").notNull().default(""),
  panNumber: text("pan_number").notNull().default(""),
  currency: text("currency").notNull().default("NPR"),
  fiscalYear: text("fiscal_year").notNull().default(""),
  fiscalYears: text("fiscal_years").notNull().default("[]"),
  /** Payment modes offered in payment tables. Cash is always offered, so it is not stored. */
  paymentModes: jsonb("payment_modes").$type<PaymentMode[]>().notNull().default([]),
  /** Deposit To choices for Bank Transfer / Online Transfer. */
  paymentBanks: jsonb("payment_banks").$type<string[]>().notNull().default(DEFAULT_PAYMENT_BANKS),
  paymentWallets: jsonb("payment_wallets").$type<string[]>().notNull().default(DEFAULT_PAYMENT_WALLETS),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [uniqueIndex("company_settings_user_id_unique").on(table.userId)]);
