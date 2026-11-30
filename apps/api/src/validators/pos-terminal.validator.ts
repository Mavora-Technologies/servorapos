// apps/api/src/validators/pos-terminal.validator.ts
import { z } from 'zod';

export const posBootstrapQuerySchema = z.object({
  branchId: z.coerce.number().int().positive().optional(),
});

export const posCustomerSearchQuerySchema = z.object({
  search: z.string().trim().min(1, 'Search query is required'),
});

export const posValidatePromoSchema = z.object({
  code: z.string().trim().min(2).max(50),
  subtotalKes: z.coerce.number().min(0),
});

export const posValidateStockSchema = z.object({
  branchId: z.coerce.number().int().positive().optional(),
  items: z
    .array(
      z.object({
        menuItemId: z.coerce.number().int().positive('Valid menu item ID is required'),
        quantity: z.coerce.number().positive('Quantity must be greater than zero'),
      })
    )
    .min(1, 'At least one order item is required for stock validation'),
});

// Strict staff selection required: userId is mandatory; PIN-only identification is prohibited.
// Accepts 4–6 digits during migration for legacy 4-digit staff PINs.
export const posPinSwitchSchema = z.object({
  branchId: z.coerce.number().int().positive('Active branch ID is required'),
  userId: z.coerce.number().int().positive('Staff profile selection is required'),
  pin: z
    .string()
    .trim()
    .regex(/^\d{4,6}$/, 'POS PIN must be 4 to 6 numeric digits'),
  terminalId: z
    .string()
    .trim()
    .min(2)
    .max(100)
    .optional(),
});

// Newly created or reset POS PINs enforce 6 numeric digits for stronger entropy.
export const assignStaffPosPinSchema = z.object({
  pin: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'New POS PIN must be exactly 6 numeric digits'),
});

export const unlockPosPinLockoutSchema = z.object({
  branchId: z.coerce.number().int().positive('Branch ID is required'),
  userId: z.coerce.number().int().positive().optional(),
  terminalId: z.string().trim().min(2).max(100).optional(),
  reason: z.string().trim().min(3, 'Unlock reason is required').max(255),
}).refine((data) => Boolean(data.userId || data.terminalId), {
  message: 'Either userId or terminalId must be provided to unlock.',
});

export const POS_DISPLAY_MODES = ['TOP_SELLERS', 'CUSTOM_CURATED', 'HYBRID'] as const;

export const upsertPosDisplaySettingsSchema = z.object({
  branchId: z.coerce.number().int().positive().nullable().optional(),
  displayMode: z.enum(POS_DISPLAY_MODES).default('TOP_SELLERS'),
  inactivityTimeoutSeconds: z.coerce
    .number()
    .int()
    .refine((v) => v === 0 || (v >= 30 && v <= 1800), {
      message: 'Inactivity timeout must be 0 (disabled) or between 30 and 1800 seconds',
    })
    .default(180),
  slideIntervalSeconds: z.coerce.number().int().min(3).max(30).default(6),
  showPrices: z.boolean().default(true),
  headline: z
    .string()
    .trim()
    .max(160)
    .transform((v) => (v === '' ? null : v))
    .nullable()
    .optional(),
  subheadline: z
    .string()
    .trim()
    .max(255)
    .transform((v) => (v === '' ? null : v))
    .nullable()
    .optional(),
  curatedMenuItemIds: z
    .array(z.coerce.number().int().positive())
    .max(10, 'You can pin up to 10 featured items')
    .default([]),
});

export type UpsertPosDisplaySettingsInput = z.infer<typeof upsertPosDisplaySettingsSchema>;
export type PosBootstrapQuery = z.infer<typeof posBootstrapQuerySchema>;
export type PosCustomerSearchQuery = z.infer<typeof posCustomerSearchQuerySchema>;
export type PosValidatePromoInput = z.infer<typeof posValidatePromoSchema>;
export type PosValidateStockInput = z.infer<typeof posValidateStockSchema>;
export type PosPinSwitchInput = z.infer<typeof posPinSwitchSchema>;
export type AssignStaffPosPinInput = z.infer<typeof assignStaffPosPinSchema>;
export type UnlockPosPinLockoutInput = z.infer<typeof unlockPosPinLockoutSchema>;