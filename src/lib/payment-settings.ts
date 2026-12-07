import { z } from "zod/v4";
import { DEFAULT_PAYMENT_BANKS, DEFAULT_PAYMENT_WALLETS } from "../db/schema/company-settings";
import type { companySettingsTable } from "../db/schema/company-settings";

const accountList = z.array(z.string().trim().min(1).max(60)).max(30)
  .refine((names) => new Set(names.map((n) => n.toLowerCase())).size === names.length, "Duplicate name");

/** Settings → Payment Modes. Cash is always offered, so `modes` lists only the extra ones. */
export const paymentSettingsSchema = z.object({
  modes: z.array(z.enum(["Online Transfer", "Bank Transfer", "Cheque"])).max(3),
  banks: accountList,
  wallets: accountList,
});

export function formatPaymentSettings(row?: typeof companySettingsTable.$inferSelect) {
  return {
    modes: row?.paymentModes ?? [],
    banks: row?.paymentBanks ?? DEFAULT_PAYMENT_BANKS,
    wallets: row?.paymentWallets ?? DEFAULT_PAYMENT_WALLETS,
  };
}
