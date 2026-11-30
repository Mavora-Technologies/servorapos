"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.upsertPosDisplaySettingsSchema = exports.POS_DISPLAY_MODES = exports.unlockPosPinLockoutSchema = exports.assignStaffPosPinSchema = exports.posPinSwitchSchema = exports.posValidateStockSchema = exports.posValidatePromoSchema = exports.posCustomerSearchQuerySchema = exports.posBootstrapQuerySchema = void 0;
// apps/api/src/validators/pos-terminal.validator.ts
const zod_1 = require("zod");
exports.posBootstrapQuerySchema = zod_1.z.object({
    branchId: zod_1.z.coerce.number().int().positive().optional(),
});
exports.posCustomerSearchQuerySchema = zod_1.z.object({
    search: zod_1.z.string().trim().min(1, 'Search query is required'),
});
exports.posValidatePromoSchema = zod_1.z.object({
    code: zod_1.z.string().trim().min(2).max(50),
    subtotalKes: zod_1.z.coerce.number().min(0),
});
exports.posValidateStockSchema = zod_1.z.object({
    branchId: zod_1.z.coerce.number().int().positive().optional(),
    items: zod_1.z
        .array(zod_1.z.object({
        menuItemId: zod_1.z.coerce.number().int().positive('Valid menu item ID is required'),
        quantity: zod_1.z.coerce.number().positive('Quantity must be greater than zero'),
    }))
        .min(1, 'At least one order item is required for stock validation'),
});
// Strict staff selection required: userId is mandatory; PIN-only identification is prohibited.
// Accepts 4–6 digits during migration for legacy 4-digit staff PINs.
exports.posPinSwitchSchema = zod_1.z.object({
    branchId: zod_1.z.coerce.number().int().positive('Active branch ID is required'),
    userId: zod_1.z.coerce.number().int().positive('Staff profile selection is required'),
    pin: zod_1.z
        .string()
        .trim()
        .regex(/^\d{4,6}$/, 'POS PIN must be 4 to 6 numeric digits'),
    terminalId: zod_1.z
        .string()
        .trim()
        .min(2)
        .max(100)
        .optional(),
});
// Newly created or reset POS PINs enforce 6 numeric digits for stronger entropy.
exports.assignStaffPosPinSchema = zod_1.z.object({
    pin: zod_1.z
        .string()
        .trim()
        .regex(/^\d{6}$/, 'New POS PIN must be exactly 6 numeric digits'),
});
exports.unlockPosPinLockoutSchema = zod_1.z.object({
    branchId: zod_1.z.coerce.number().int().positive('Branch ID is required'),
    userId: zod_1.z.coerce.number().int().positive().optional(),
    terminalId: zod_1.z.string().trim().min(2).max(100).optional(),
    reason: zod_1.z.string().trim().min(3, 'Unlock reason is required').max(255),
}).refine((data) => Boolean(data.userId || data.terminalId), {
    message: 'Either userId or terminalId must be provided to unlock.',
});
exports.POS_DISPLAY_MODES = ['TOP_SELLERS', 'CUSTOM_CURATED', 'HYBRID'];
exports.upsertPosDisplaySettingsSchema = zod_1.z.object({
    branchId: zod_1.z.coerce.number().int().positive().nullable().optional(),
    displayMode: zod_1.z.enum(exports.POS_DISPLAY_MODES).default('TOP_SELLERS'),
    inactivityTimeoutSeconds: zod_1.z.coerce
        .number()
        .int()
        .refine((v) => v === 0 || (v >= 30 && v <= 1800), {
        message: 'Inactivity timeout must be 0 (disabled) or between 30 and 1800 seconds',
    })
        .default(180),
    slideIntervalSeconds: zod_1.z.coerce.number().int().min(3).max(30).default(6),
    showPrices: zod_1.z.boolean().default(true),
    headline: zod_1.z
        .string()
        .trim()
        .max(160)
        .transform((v) => (v === '' ? null : v))
        .nullable()
        .optional(),
    subheadline: zod_1.z
        .string()
        .trim()
        .max(255)
        .transform((v) => (v === '' ? null : v))
        .nullable()
        .optional(),
    curatedMenuItemIds: zod_1.z
        .array(zod_1.z.coerce.number().int().positive())
        .max(10, 'You can pin up to 10 featured items')
        .default([]),
});
