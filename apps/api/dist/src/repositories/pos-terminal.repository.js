"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.upsertPosDisplaySettingsRecord = exports.getPosSplashDisplayData = exports.assignStaffPosPinTransaction = exports.unlockPosPinLockout = exports.authenticatePosPinSwitch = exports.listBranchKioskOperators = exports.syncPostOrderStockAndAvailability = exports.validatePosPromoCode = exports.searchPosCustomersWithLoyalty = exports.deductOrderInventoryInTx = exports.validateOrderStockAvailability = exports.verifyActiveRegisterForPosSale = exports.getPosTerminalContext = exports.PosPinAuthError = exports.POS_PIN_SECURITY_POLICY = void 0;
// apps/api/src/repositories/pos-terminal.repository.ts
const drizzle_orm_1 = require("drizzle-orm");
const crypto_1 = require("crypto");
const util_1 = require("util");
const bcryptjs_1 = __importDefault(require("bcryptjs"));
const jsonwebtoken_1 = __importDefault(require("jsonwebtoken"));
const db_1 = require("../config/db");
const schema_1 = require("../config/schema");
const role_service_1 = require("../services/role.service");
const cloudinary_1 = require("../utils/cloudinary");
const scryptAsync = (0, util_1.promisify)(crypto_1.scrypt);
// Configurable POS PIN Security Policy (overridable via environment variables)
exports.POS_PIN_SECURITY_POLICY = {
    maxConsecutiveFailures: Math.max(1, Number(process.env.POS_PIN_MAX_ATTEMPTS) || 3),
    initialCooldownMinutes: Math.max(1, Number(process.env.POS_PIN_COOLDOWN_MINUTES) || 15),
    maxCooldownMinutes: Math.max(15, Number(process.env.POS_PIN_MAX_COOLDOWN_MINUTES) || 120),
    terminalMaxFailures: Math.max(3, Number(process.env.POS_TERMINAL_MAX_ATTEMPTS) || 9),
    terminalCooldownMinutes: Math.max(1, Number(process.env.POS_TERMINAL_COOLDOWN_MINUTES) || 15),
};
const PRIVILEGED_ROLES_EXCLUDED_FROM_POS_PIN = new Set([
    'SUPER_ADMIN',
    'ADMIN',
    'SYSTEM_ADMIN',
]);
class PosPinAuthError extends Error {
    statusCode;
    code;
    attemptsRemaining;
    lockedUntil;
    retryAfterSeconds;
    constructor(params) {
        super(params.message);
        this.name = 'PosPinAuthError';
        this.statusCode = params.statusCode;
        this.code = params.code;
        this.attemptsRemaining = params.attemptsRemaining;
        this.lockedUntil = params.lockedUntil;
        this.retryAfterSeconds = params.retryAfterSeconds;
    }
}
exports.PosPinAuthError = PosPinAuthError;
/**
 * Memory-hard scrypt PIN hashing (N=16384, r=8, p=1) with 16-byte random salt.
 */
async function hashPosPinSecure(pin) {
    const salt = (0, crypto_1.randomBytes)(16).toString('hex');
    const derived = (await scryptAsync(pin, salt, 32));
    return `scrypt$16384$8$1$${salt}$${derived.toString('hex')}`;
}
/**
 * Constant-time PIN verification supporting both scrypt hashes and legacy bcrypt hashes.
 */
async function verifyPosPinSecure(pin, storedHash) {
    if (storedHash.startsWith('scrypt$')) {
        const parts = storedHash.split('$');
        if (parts.length !== 6)
            return false;
        const salt = parts[4];
        const expectedHex = parts[5];
        const derived = (await scryptAsync(pin, salt, 32));
        const expectedBuf = Buffer.from(expectedHex, 'hex');
        if (derived.length !== expectedBuf.length)
            return false;
        return (0, crypto_1.timingSafeEqual)(derived, expectedBuf);
    }
    // Legacy bcryptjs hash compatibility during 4-digit -> 6-digit migration
    if (storedHash.startsWith('$2a$') ||
        storedHash.startsWith('$2b$') ||
        storedHash.startsWith('$2y$')) {
        return bcryptjs_1.default.compare(pin, storedHash);
    }
    return false;
}
function isEligiblePosOperator(role, effectivePermissions) {
    const normalizedRole = role.trim().toUpperCase();
    // Never expose or authenticate unrestricted admin accounts via ordinary POS PIN flow
    if (PRIVILEGED_ROLES_EXCLUDED_FROM_POS_PIN.has(normalizedRole) ||
        effectivePermissions.includes('*')) {
        return false;
    }
    return (effectivePermissions.includes('pos.access') ||
        effectivePermissions.includes('pos.checkout'));
}
function computeProgressiveCooldownMinutes(lockoutCountAfterIncrement) {
    const base = exports.POS_PIN_SECURITY_POLICY.initialCooldownMinutes;
    const multiplier = Math.pow(2, Math.max(0, lockoutCountAfterIncrement - 1));
    return Math.min(exports.POS_PIN_SECURITY_POLICY.maxCooldownMinutes, base * multiplier);
}
function formatCooldownMessage(remainingSeconds) {
    const mins = Math.max(1, Math.ceil(remainingSeconds / 60));
    return `Too many failed attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`;
}
const getPosTerminalContext = async (tenantId, userId, requestedBranchId, authorizedBranchIds = null) => {
    // 1. Fetch Authorized Tenant Branches (enforced via user_branch_memberships)
    const branchConditions = [(0, drizzle_orm_1.eq)(schema_1.branches.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.branches.isActive, true)];
    if (authorizedBranchIds !== null) {
        if (authorizedBranchIds.length === 0) {
            return {
                branches: [],
                activeBranch: null,
                drawers: [],
                activeShift: null,
                custodianGuardrails: null,
                loyaltyRewards: [],
                itemAvailability: [],
                kitchenStations: [],
                itemStationMap: {},
                itemModifierGroupsMap: {},
            };
        }
        branchConditions.push((0, drizzle_orm_1.inArray)(schema_1.branches.id, authorizedBranchIds));
    }
    const accessibleBranches = await db_1.db
        .select({
        id: schema_1.branches.id,
        name: schema_1.branches.name,
        code: schema_1.branches.code,
        address: schema_1.branches.address,
        phone: schema_1.branches.phone,
        kraPin: schema_1.branches.kraPin,
        etimsBranchId: schema_1.branches.etimsBranchId,
        etimsDeviceSerial: schema_1.branches.etimsDeviceSerial,
        receiptFooter: schema_1.branches.receiptFooter,
        isMainBranch: schema_1.branches.isMainBranch,
    })
        .from(schema_1.branches)
        .where((0, drizzle_orm_1.and)(...branchConditions))
        .orderBy((0, drizzle_orm_1.desc)(schema_1.branches.isMainBranch), (0, drizzle_orm_1.asc)(schema_1.branches.name));
    const activeBranch = accessibleBranches.find((b) => b.id === requestedBranchId) ||
        accessibleBranches[0] ||
        null;
    const branchCondition = activeBranch
        ? (0, drizzle_orm_1.or)((0, drizzle_orm_1.eq)(schema_1.cashDrawers.branchId, activeBranch.id), (0, drizzle_orm_1.isNull)(schema_1.cashDrawers.branchId))
        : undefined;
    const shiftBranchCondition = activeBranch
        ? (0, drizzle_orm_1.eq)(schema_1.cashierShifts.branchId, activeBranch.id)
        : undefined;
    const assignmentBranchCondition = activeBranch
        ? (0, drizzle_orm_1.eq)(schema_1.cashierAssignments.branchId, activeBranch.id)
        : undefined;
    // 2. Parallel Fetch: Drawers, Open Drawer Sessions, User & Branch Shifts, Guardrails, Rewards, Availability, Stations, Catalog, Inventory, Recipes & Modifier Links
    const todayStr = new Date().toISOString().split('T')[0];
    const [branchDrawers, activeDrawerSessions, [userActiveShift], [branchActiveShift], [custodianAssignment], activeRewards, unavailableItems, allTenantKitchenStations, tenantCatalogRouting, tenantInventory, tenantRecipes, attachedModifierLinks,] = await Promise.all([
        db_1.db
            .select({
            id: schema_1.cashDrawers.id,
            drawerCode: schema_1.cashDrawers.drawerCode,
            name: schema_1.cashDrawers.name,
            status: schema_1.cashDrawers.status,
            currentBalance: schema_1.cashDrawers.currentBalance,
        })
            .from(schema_1.cashDrawers)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.cashDrawers.tenantId, tenantId), branchCondition))
            .orderBy((0, drizzle_orm_1.asc)(schema_1.cashDrawers.drawerCode)),
        db_1.db
            .select({
            id: schema_1.drawerSessions.id,
            drawerId: schema_1.drawerSessions.drawerId,
            cashierId: schema_1.drawerSessions.cashierId,
            status: schema_1.drawerSessions.status,
            openingFloat: schema_1.drawerSessions.openingFloat,
            expectedClosingBalance: schema_1.drawerSessions.expectedClosingBalance,
            openedAt: schema_1.drawerSessions.openedAt,
        })
            .from(schema_1.drawerSessions)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.drawerSessions.tenantId, tenantId), (0, drizzle_orm_1.sql) `${schema_1.drawerSessions.status} != 'CLOSED_RECONCILED'`))
            .orderBy((0, drizzle_orm_1.desc)(schema_1.drawerSessions.openedAt)),
        db_1.db
            .select({
            id: schema_1.cashierShifts.id,
            branchId: schema_1.cashierShifts.branchId,
            cashierId: schema_1.cashierShifts.cashierId,
            openingFloat: schema_1.cashierShifts.openingFloat,
            expectedCash: schema_1.cashierShifts.expectedCash,
            status: schema_1.cashierShifts.status,
            openedAt: schema_1.cashierShifts.openedAt,
        })
            .from(schema_1.cashierShifts)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.cashierShifts.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.cashierShifts.cashierId, userId), (0, drizzle_orm_1.eq)(schema_1.cashierShifts.status, 'OPEN'), shiftBranchCondition))
            .limit(1),
        db_1.db
            .select({
            id: schema_1.cashierShifts.id,
            branchId: schema_1.cashierShifts.branchId,
            cashierId: schema_1.cashierShifts.cashierId,
            openingFloat: schema_1.cashierShifts.openingFloat,
            expectedCash: schema_1.cashierShifts.expectedCash,
            status: schema_1.cashierShifts.status,
            openedAt: schema_1.cashierShifts.openedAt,
        })
            .from(schema_1.cashierShifts)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.cashierShifts.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.cashierShifts.status, 'OPEN'), shiftBranchCondition))
            .orderBy((0, drizzle_orm_1.desc)(schema_1.cashierShifts.openedAt))
            .limit(1),
        db_1.db
            .select({
            id: schema_1.cashierAssignments.id,
            cashDrawerId: schema_1.cashierAssignments.cashDrawerId,
            shiftType: schema_1.cashierAssignments.shiftType,
            allocatedFloat: schema_1.cashierAssignments.allocatedFloat,
            maxCashLimit: schema_1.cashierAssignments.maxCashLimit,
            allowRefunds: schema_1.cashierAssignments.allowRefunds,
            allowDrawerPop: schema_1.cashierAssignments.allowDrawerPop,
            allowManualDiscount: schema_1.cashierAssignments.allowManualDiscount,
            maxDiscountPercent: schema_1.cashierAssignments.maxDiscountPercent,
        })
            .from(schema_1.cashierAssignments)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.cashierAssignments.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.cashierAssignments.userId, userId), (0, drizzle_orm_1.eq)(schema_1.cashierAssignments.assignmentDate, todayStr), (0, drizzle_orm_1.inArray)(schema_1.cashierAssignments.status, ['ASSIGNED', 'ACTIVE']), assignmentBranchCondition))
            .limit(1),
        db_1.db
            .select({
            id: schema_1.loyaltyRewardsCatalog.id,
            name: schema_1.loyaltyRewardsCatalog.name,
            pointsCost: schema_1.loyaltyRewardsCatalog.pointsCost,
            rewardType: schema_1.loyaltyRewardsCatalog.rewardType,
            rewardValue: schema_1.loyaltyRewardsCatalog.rewardValue,
            minTierId: schema_1.loyaltyRewardsCatalog.minTierId,
        })
            .from(schema_1.loyaltyRewardsCatalog)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.loyaltyRewardsCatalog.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.loyaltyRewardsCatalog.isActive, true)))
            .orderBy((0, drizzle_orm_1.asc)(schema_1.loyaltyRewardsCatalog.pointsCost)),
        activeBranch
            ? db_1.db
                .select({
                menuItemId: schema_1.menuItemAvailability.menuItemId,
                is86ed: schema_1.menuItemAvailability.is86ed,
                remainingCount: schema_1.menuItemAvailability.remainingCount,
            })
                .from(schema_1.menuItemAvailability)
                .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.menuItemAvailability.tenantId, tenantId), (0, drizzle_orm_1.or)((0, drizzle_orm_1.eq)(schema_1.menuItemAvailability.branchId, activeBranch.id), (0, drizzle_orm_1.isNull)(schema_1.menuItemAvailability.branchId))))
            : Promise.resolve([]),
        db_1.db
            .select({
            id: schema_1.kitchenStations.id,
            branchId: schema_1.kitchenStations.branchId,
            name: schema_1.kitchenStations.name,
            code: schema_1.kitchenStations.code,
            stationType: schema_1.kitchenStations.stationType,
            colorHex: schema_1.kitchenStations.colorHex,
            targetPrepTimeMinutes: schema_1.kitchenStations.targetPrepTimeMinutes,
            assignedCategories: schema_1.kitchenStations.assignedCategories,
            backupStationId: schema_1.kitchenStations.backupStationId,
            isActive: schema_1.kitchenStations.isActive,
        })
            .from(schema_1.kitchenStations)
            .where((0, drizzle_orm_1.eq)(schema_1.kitchenStations.tenantId, tenantId))
            .orderBy((0, drizzle_orm_1.asc)(schema_1.kitchenStations.name)),
        db_1.db
            .select({
            id: schema_1.menuItems.id,
            name: schema_1.menuItems.name,
            kitchenStation: schema_1.menuItems.kitchenStation,
            stockTrackingType: schema_1.menuItems.stockTrackingType,
            directInventoryItemId: schema_1.menuItems.directInventoryItemId,
            categoryName: schema_1.menuCategories.name,
        })
            .from(schema_1.menuItems)
            .leftJoin(schema_1.menuCategories, (0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.menuItems.categoryId, schema_1.menuCategories.id), (0, drizzle_orm_1.eq)(schema_1.menuCategories.tenantId, tenantId)))
            .where((0, drizzle_orm_1.eq)(schema_1.menuItems.tenantId, tenantId)),
        db_1.db
            .select({
            id: schema_1.inventoryItems.id,
            name: schema_1.inventoryItems.name,
            unit: schema_1.inventoryItems.unit,
            currentStock: schema_1.inventoryItems.currentStock,
            allowNegativeStock: schema_1.inventoryItems.allowNegativeStock,
            isActive: schema_1.inventoryItems.isActive,
        })
            .from(schema_1.inventoryItems)
            .where((0, drizzle_orm_1.eq)(schema_1.inventoryItems.tenantId, tenantId)),
        db_1.db
            .select({
            recipeId: schema_1.recipes.id,
            menuItemId: schema_1.recipes.menuItemId,
            yieldPortions: schema_1.recipes.yieldPortions,
        })
            .from(schema_1.recipes)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.recipes.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.recipes.isActive, true))),
        db_1.db
            .select({
            menuItemId: schema_1.menuItemModifierGroups.menuItemId,
            groupId: schema_1.modifierGroups.id,
            groupName: schema_1.modifierGroups.name,
            description: schema_1.modifierGroups.description,
            minSelections: schema_1.modifierGroups.minSelections,
            maxSelections: schema_1.modifierGroups.maxSelections,
            isRequired: schema_1.modifierGroups.isRequired,
            sortOrder: schema_1.menuItemModifierGroups.sortOrder,
        })
            .from(schema_1.menuItemModifierGroups)
            .innerJoin(schema_1.modifierGroups, (0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.menuItemModifierGroups.modifierGroupId, schema_1.modifierGroups.id), (0, drizzle_orm_1.eq)(schema_1.modifierGroups.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.modifierGroups.isActive, true)))
            .where((0, drizzle_orm_1.eq)(schema_1.menuItemModifierGroups.tenantId, tenantId))
            .orderBy((0, drizzle_orm_1.asc)(schema_1.menuItemModifierGroups.sortOrder), (0, drizzle_orm_1.asc)(schema_1.modifierGroups.name)),
    ]);
    // Fetch recipe ingredients & active modifier options concurrently
    const recipeIds = tenantRecipes.map((r) => r.recipeId);
    const linkedGroupIds = Array.from(new Set(attachedModifierLinks.map((l) => l.groupId)));
    const [allRecipeIngredients, activeModifierOptions] = await Promise.all([
        recipeIds.length > 0
            ? db_1.db
                .select({
                recipeId: schema_1.recipeIngredients.recipeId,
                inventoryItemId: schema_1.recipeIngredients.inventoryItemId,
                quantity: schema_1.recipeIngredients.quantity,
                unit: schema_1.recipeIngredients.unit,
                wastagePercentage: schema_1.recipeIngredients.wastagePercentage,
            })
                .from(schema_1.recipeIngredients)
                .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.recipeIngredients.tenantId, tenantId), (0, drizzle_orm_1.inArray)(schema_1.recipeIngredients.recipeId, recipeIds)))
            : Promise.resolve([]),
        linkedGroupIds.length > 0
            ? db_1.db
                .select({
                id: schema_1.modifierOptions.id,
                modifierGroupId: schema_1.modifierOptions.modifierGroupId,
                name: schema_1.modifierOptions.name,
                priceAdjustment: schema_1.modifierOptions.priceAdjustment,
                linkedInventoryItemId: schema_1.modifierOptions.linkedInventoryItemId,
                linkedQuantity: schema_1.modifierOptions.linkedQuantity,
                linkedUnit: schema_1.modifierOptions.linkedUnit,
                isDefault: schema_1.modifierOptions.isDefault,
            })
                .from(schema_1.modifierOptions)
                .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.inArray)(schema_1.modifierOptions.modifierGroupId, linkedGroupIds), (0, drizzle_orm_1.eq)(schema_1.modifierOptions.isAvailable, true)))
                .orderBy((0, drizzle_orm_1.asc)(schema_1.modifierOptions.id))
            : Promise.resolve([]),
    ]);
    // Build itemModifierGroupsMap keyed by menuItemId
    const optionsByGroupId = new Map();
    for (const opt of activeModifierOptions) {
        const list = optionsByGroupId.get(opt.modifierGroupId) ?? [];
        list.push({
            id: opt.id,
            name: opt.name,
            priceAdjustment: Number(opt.priceAdjustment) || 0,
            linkedInventoryItemId: opt.linkedInventoryItemId,
            linkedQuantity: Number(opt.linkedQuantity) || 0,
            linkedUnit: opt.linkedUnit ?? null,
            isDefault: opt.isDefault,
        });
        optionsByGroupId.set(opt.modifierGroupId, list);
    }
    const itemModifierGroupsMap = {};
    for (const link of attachedModifierLinks) {
        const groupOptions = optionsByGroupId.get(link.groupId) ?? [];
        if (groupOptions.length === 0)
            continue;
        if (!itemModifierGroupsMap[link.menuItemId]) {
            itemModifierGroupsMap[link.menuItemId] = [];
        }
        itemModifierGroupsMap[link.menuItemId].push({
            id: link.groupId,
            name: link.groupName,
            description: link.description,
            minSelections: link.minSelections,
            maxSelections: link.maxSelections,
            isRequired: link.isRequired,
            options: groupOptions,
        });
    }
    // Index inventory and recipes for O(1) lookup
    const invById = new Map(tenantInventory.map((inv) => [
        inv.id,
        {
            ...inv,
            stockNum: parseFloat(inv.currentStock) || 0,
        },
    ]));
    const manualAvailByMenuId = new Map(unavailableItems.map((u) => [u.menuItemId, u]));
    const recipeByMenuId = new Map(tenantRecipes.map((r) => [
        r.menuItemId,
        {
            recipeId: r.recipeId,
            yieldPortions: parseFloat(r.yieldPortions) || 1,
        },
    ]));
    const ingredientsByRecipeId = new Map();
    for (const ing of allRecipeIngredients) {
        const list = ingredientsByRecipeId.get(ing.recipeId) ?? [];
        list.push(ing);
        ingredientsByRecipeId.set(ing.recipeId, list);
    }
    // 3. Compute Authoritative Per-Item Stock Availability (Manual 86 + Direct Stock + Recipe BOM)
    const computedAvailability = tenantCatalogRouting.map((item) => {
        const manualFlag = manualAvailByMenuId.get(item.id);
        const manual86 = manualFlag?.is86ed === true;
        const manualRemaining = manualFlag?.remainingCount ?? null;
        const requirements = [];
        let inventoryLimit = null;
        let limitingIngredientName = null;
        if (item.stockTrackingType === 'STOCKED_PRODUCT' && item.directInventoryItemId) {
            const inv = invById.get(item.directInventoryItemId);
            if (inv) {
                requirements.push({
                    inventoryItemId: inv.id,
                    inventoryItemName: inv.name,
                    requiredPerPortion: 1,
                    unit: inv.unit,
                    currentStock: inv.stockNum,
                    allowNegativeStock: inv.allowNegativeStock,
                });
                if (!inv.allowNegativeStock) {
                    inventoryLimit = Math.max(0, Math.floor(inv.stockNum));
                    limitingIngredientName = inv.name;
                }
            }
        }
        else if (item.stockTrackingType === 'RECIPE' ||
            item.stockTrackingType === 'COMPOSITE') {
            const rec = recipeByMenuId.get(item.id);
            if (rec) {
                const ings = ingredientsByRecipeId.get(rec.recipeId) ?? [];
                const yieldPortions = rec.yieldPortions > 0 ? rec.yieldPortions : 1;
                for (const ing of ings) {
                    const inv = invById.get(ing.inventoryItemId);
                    if (!inv)
                        continue;
                    const baseQty = parseFloat(ing.quantity) || 0;
                    const wastagePct = parseFloat(ing.wastagePercentage) || 0;
                    const requiredPerPortion = (baseQty * (1 + wastagePct / 100)) / yieldPortions;
                    if (requiredPerPortion <= 0)
                        continue;
                    requirements.push({
                        inventoryItemId: inv.id,
                        inventoryItemName: inv.name,
                        requiredPerPortion,
                        unit: ing.unit || inv.unit,
                        currentStock: inv.stockNum,
                        allowNegativeStock: inv.allowNegativeStock,
                    });
                    if (!inv.allowNegativeStock) {
                        const possiblePortions = Math.max(0, Math.floor(inv.stockNum / requiredPerPortion));
                        if (inventoryLimit === null || possiblePortions < inventoryLimit) {
                            inventoryLimit = possiblePortions;
                            limitingIngredientName = inv.name;
                        }
                    }
                }
            }
        }
        let maxAvailable = inventoryLimit;
        if (manualRemaining !== null) {
            maxAvailable =
                maxAvailable === null
                    ? Math.max(0, manualRemaining)
                    : Math.min(maxAvailable, Math.max(0, manualRemaining));
        }
        const isOutOfStock = manual86 || (maxAvailable !== null && maxAvailable <= 0);
        return {
            menuItemId: item.id,
            is86ed: isOutOfStock,
            remainingCount: maxAvailable,
            maxAvailable,
            stockTrackingType: item.stockTrackingType,
            limitingIngredientName,
            requirements,
        };
    });
    // 4. Prefer branch-specific stations; fall back to tenant-wide shared stations if branch has none
    const branchSpecificStations = activeBranch
        ? allTenantKitchenStations.filter((s) => s.branchId === activeBranch.id)
        : [];
    const effectiveStations = branchSpecificStations.length > 0 ? branchSpecificStations : allTenantKitchenStations;
    const stationById = new Map(allTenantKitchenStations.map((s) => [s.id, s]));
    const resolveFailoverStation = (stationObj) => {
        if (!stationObj.isActive && stationObj.backupStationId) {
            const backup = stationById.get(stationObj.backupStationId);
            if (backup && backup.isActive) {
                return {
                    stationName: backup.name,
                    stationCode: backup.code,
                    isFailover: true,
                    originalStationName: stationObj.name,
                };
            }
        }
        return {
            stationName: stationObj.name,
            stationCode: stationObj.code,
            isFailover: false,
            originalStationName: stationObj.name,
        };
    };
    // 5. Resolve default station per menu item
    const itemStationMap = {};
    for (const item of tenantCatalogRouting) {
        const catName = (item.categoryName || '').trim().toLowerCase();
        const rawItemStation = (item.kitchenStation || '').trim();
        const rawItemStationLower = rawItemStation.toLowerCase();
        const matchedByCategory = effectiveStations.find((st) => (st.assignedCategories || []).some((c) => {
            const cLow = c.trim().toLowerCase();
            return (cLow !== 'all' &&
                (cLow === catName || (rawItemStationLower !== '' && cLow === rawItemStationLower)));
        }));
        if (matchedByCategory) {
            itemStationMap[item.id] = resolveFailoverStation(matchedByCategory);
            continue;
        }
        const matchedByName = effectiveStations.find((st) => st.name.trim().toLowerCase() === rawItemStationLower ||
            st.code.trim().toLowerCase() === rawItemStationLower ||
            (st.stationType === 'BAR' &&
                (rawItemStationLower.includes('bar') || rawItemStationLower.includes('beverage'))));
        if (matchedByName) {
            itemStationMap[item.id] = resolveFailoverStation(matchedByName);
        }
        else {
            itemStationMap[item.id] = {
                stationName: rawItemStation || 'Main Kitchen',
                stationCode: null,
                isFailover: false,
                originalStationName: rawItemStation || 'Main Kitchen',
            };
        }
    }
    // 6. Map open drawer sessions & resolve branch-level active shift for shared waiter terminals
    const sessionByDrawerId = new Map();
    for (const s of activeDrawerSessions) {
        if (!sessionByDrawerId.has(s.drawerId)) {
            sessionByDrawerId.set(s.drawerId, s);
        }
    }
    const effectiveActiveShift = userActiveShift || branchActiveShift || null;
    return {
        branches: accessibleBranches,
        activeBranch,
        drawers: branchDrawers.map((d) => {
            const openSession = sessionByDrawerId.get(d.id) || null;
            return {
                ...d,
                currentBalance: Number(d.currentBalance),
                activeSessionId: openSession?.id ?? null,
                hasOpenSession: d.status === 'OPEN' && Boolean(openSession),
            };
        }),
        activeShift: effectiveActiveShift
            ? {
                id: effectiveActiveShift.id,
                branchId: effectiveActiveShift.branchId,
                openingFloat: Number(effectiveActiveShift.openingFloat),
                expectedCash: Number(effectiveActiveShift.expectedCash),
                status: effectiveActiveShift.status,
                openedAt: effectiveActiveShift.openedAt,
            }
            : null,
        custodianGuardrails: custodianAssignment
            ? {
                ...custodianAssignment,
                allocatedFloat: Number(custodianAssignment.allocatedFloat),
                maxCashLimit: Number(custodianAssignment.maxCashLimit),
            }
            : null,
        loyaltyRewards: activeRewards.map((r) => ({
            ...r,
            rewardValue: Number(r.rewardValue),
        })),
        itemAvailability: computedAvailability,
        kitchenStations: effectiveStations,
        itemStationMap,
        itemModifierGroupsMap,
    };
};
exports.getPosTerminalContext = getPosTerminalContext;
/**
 * Verifies that an active cash drawer session and open cashier shift exist
 * for the target branch/register before allowing a POS checkout to commit.
 * Supports shared waiter terminals operating under a supervisor/cashier's open float.
 */
const verifyActiveRegisterForPosSale = async (tenantId, branchId, cashDrawerId) => {
    const drawerFilter = cashDrawerId
        ? (0, drizzle_orm_1.eq)(schema_1.cashDrawers.id, cashDrawerId)
        : branchId
            ? (0, drizzle_orm_1.or)((0, drizzle_orm_1.eq)(schema_1.cashDrawers.branchId, branchId), (0, drizzle_orm_1.isNull)(schema_1.cashDrawers.branchId))
            : undefined;
    const shiftBranchFilter = branchId ? (0, drizzle_orm_1.eq)(schema_1.cashierShifts.branchId, branchId) : undefined;
    const [openDrawers, [openShift]] = await Promise.all([
        db_1.db
            .select({
            id: schema_1.cashDrawers.id,
            name: schema_1.cashDrawers.name,
            status: schema_1.cashDrawers.status,
            sessionId: schema_1.drawerSessions.id,
        })
            .from(schema_1.cashDrawers)
            .leftJoin(schema_1.drawerSessions, (0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.drawerSessions.drawerId, schema_1.cashDrawers.id), (0, drizzle_orm_1.eq)(schema_1.drawerSessions.tenantId, tenantId), (0, drizzle_orm_1.sql) `${schema_1.drawerSessions.status} != 'CLOSED_RECONCILED'`))
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.cashDrawers.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.cashDrawers.status, 'OPEN'), drawerFilter))
            .orderBy((0, drizzle_orm_1.desc)(schema_1.drawerSessions.openedAt))
            .limit(1),
        db_1.db
            .select({
            id: schema_1.cashierShifts.id,
        })
            .from(schema_1.cashierShifts)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.cashierShifts.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.cashierShifts.status, 'OPEN'), shiftBranchFilter))
            .orderBy((0, drizzle_orm_1.desc)(schema_1.cashierShifts.openedAt))
            .limit(1),
    ]);
    const activeDrawer = openDrawers[0] || null;
    if (!activeDrawer || !openShift) {
        return {
            isReady: false,
            drawerId: activeDrawer?.id ?? null,
            drawerName: activeDrawer?.name ?? null,
            drawerSessionId: activeDrawer?.sessionId ?? null,
            cashierShiftId: openShift?.id ?? null,
            reason: !activeDrawer
                ? 'Cannot complete POS sale: no open cash drawer register is active for this outlet. A supervisor or cashier must open a shift float.'
                : 'Cannot complete POS sale: no open cashier shift exists for this outlet. A supervisor or cashier must open a shift float.',
        };
    }
    return {
        isReady: true,
        drawerId: activeDrawer.id,
        drawerName: activeDrawer.name,
        drawerSessionId: activeDrawer.sessionId ?? null,
        cashierShiftId: openShift.id,
    };
};
exports.verifyActiveRegisterForPosSale = verifyActiveRegisterForPosSale;
/**
 * Authoritative live database stock validation for a POS order cart.
 * Aggregates shared raw materials across all cart lines and checks manual 86'd caps.
 */
const validateOrderStockAvailability = async (tenantId, requestedItems, branchId) => {
    const uniqueMenuIds = Array.from(new Set(requestedItems.map((i) => i.menuItemId)));
    if (uniqueMenuIds.length === 0) {
        return { valid: true, shortages: [] };
    }
    const qtyByMenuItem = new Map();
    for (const line of requestedItems) {
        qtyByMenuItem.set(line.menuItemId, (qtyByMenuItem.get(line.menuItemId) ?? 0) + line.quantity);
    }
    const [menuRows, availRows, recipeRows] = await Promise.all([
        db_1.db
            .select({
            id: schema_1.menuItems.id,
            name: schema_1.menuItems.name,
            stockTrackingType: schema_1.menuItems.stockTrackingType,
            directInventoryItemId: schema_1.menuItems.directInventoryItemId,
            isAvailable: schema_1.menuItems.isAvailable,
        })
            .from(schema_1.menuItems)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.menuItems.tenantId, tenantId), (0, drizzle_orm_1.inArray)(schema_1.menuItems.id, uniqueMenuIds))),
        branchId
            ? db_1.db
                .select({
                menuItemId: schema_1.menuItemAvailability.menuItemId,
                is86ed: schema_1.menuItemAvailability.is86ed,
                remainingCount: schema_1.menuItemAvailability.remainingCount,
            })
                .from(schema_1.menuItemAvailability)
                .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.menuItemAvailability.tenantId, tenantId), (0, drizzle_orm_1.inArray)(schema_1.menuItemAvailability.menuItemId, uniqueMenuIds), (0, drizzle_orm_1.or)((0, drizzle_orm_1.eq)(schema_1.menuItemAvailability.branchId, branchId), (0, drizzle_orm_1.isNull)(schema_1.menuItemAvailability.branchId))))
            : db_1.db
                .select({
                menuItemId: schema_1.menuItemAvailability.menuItemId,
                is86ed: schema_1.menuItemAvailability.is86ed,
                remainingCount: schema_1.menuItemAvailability.remainingCount,
            })
                .from(schema_1.menuItemAvailability)
                .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.menuItemAvailability.tenantId, tenantId), (0, drizzle_orm_1.inArray)(schema_1.menuItemAvailability.menuItemId, uniqueMenuIds))),
        db_1.db
            .select({
            recipeId: schema_1.recipes.id,
            menuItemId: schema_1.recipes.menuItemId,
            yieldPortions: schema_1.recipes.yieldPortions,
        })
            .from(schema_1.recipes)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.recipes.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.recipes.isActive, true), (0, drizzle_orm_1.inArray)(schema_1.recipes.menuItemId, uniqueMenuIds))),
    ]);
    const recipeIds = recipeRows.map((r) => r.recipeId);
    const ingredientRows = recipeIds.length > 0
        ? await db_1.db
            .select({
            recipeId: schema_1.recipeIngredients.recipeId,
            inventoryItemId: schema_1.recipeIngredients.inventoryItemId,
            quantity: schema_1.recipeIngredients.quantity,
            unit: schema_1.recipeIngredients.unit,
            wastagePercentage: schema_1.recipeIngredients.wastagePercentage,
        })
            .from(schema_1.recipeIngredients)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.recipeIngredients.tenantId, tenantId), (0, drizzle_orm_1.inArray)(schema_1.recipeIngredients.recipeId, recipeIds)))
        : [];
    const menuById = new Map(menuRows.map((m) => [m.id, m]));
    const availByMenuId = new Map(availRows.map((a) => [a.menuItemId, a]));
    const recipeByMenuId = new Map(recipeRows.map((r) => [r.menuItemId, r]));
    const shortages = [];
    // 1. Check menu-level availability, 86'd status, and manual remainingCount caps
    const requiredInventoryIds = new Set();
    const demandByInventoryId = new Map();
    for (const [menuItemId, requestedQty] of qtyByMenuItem.entries()) {
        const item = menuById.get(menuItemId);
        if (!item || !item.isAvailable) {
            shortages.push({
                menuItemId,
                menuItemName: item?.name ?? `Item #${menuItemId}`,
                requested: requestedQty,
                available: 0,
                unit: 'portion',
                reason: 'Menu item is currently unavailable or inactive.',
            });
            continue;
        }
        const manualAvail = availByMenuId.get(menuItemId);
        if (manualAvail?.is86ed) {
            shortages.push({
                menuItemId,
                menuItemName: item.name,
                requested: requestedQty,
                available: 0,
                unit: 'portion',
                reason: `${item.name} is currently 86'd (out of stock).`,
            });
            continue;
        }
        if (manualAvail?.remainingCount !== null &&
            manualAvail?.remainingCount !== undefined &&
            requestedQty > manualAvail.remainingCount) {
            shortages.push({
                menuItemId,
                menuItemName: item.name,
                requested: requestedQty,
                available: Math.max(0, manualAvail.remainingCount),
                unit: 'portion',
                reason: `Only ${Math.max(0, manualAvail.remainingCount)} portion(s) of ${item.name} remaining.`,
            });
            continue;
        }
        if (item.stockTrackingType === 'STOCKED_PRODUCT' && item.directInventoryItemId) {
            requiredInventoryIds.add(item.directInventoryItemId);
            demandByInventoryId.set(item.directInventoryItemId, (demandByInventoryId.get(item.directInventoryItemId) ?? 0) + requestedQty);
        }
        else if (item.stockTrackingType === 'RECIPE' ||
            item.stockTrackingType === 'COMPOSITE') {
            const rec = recipeByMenuId.get(menuItemId);
            if (rec) {
                const yieldPortions = parseFloat(rec.yieldPortions) || 1;
                const ings = ingredientRows.filter((ing) => ing.recipeId === rec.recipeId);
                for (const ing of ings) {
                    const baseQty = parseFloat(ing.quantity) || 0;
                    const wastagePct = parseFloat(ing.wastagePercentage) || 0;
                    const totalNeeded = (baseQty * (1 + wastagePct / 100) * requestedQty) / yieldPortions;
                    if (totalNeeded <= 0)
                        continue;
                    requiredInventoryIds.add(ing.inventoryItemId);
                    demandByInventoryId.set(ing.inventoryItemId, (demandByInventoryId.get(ing.inventoryItemId) ?? 0) + totalNeeded);
                }
            }
        }
    }
    // 2. Compare aggregated inventory demand against live stock balances
    if (requiredInventoryIds.size > 0) {
        const invRows = await db_1.db
            .select({
            id: schema_1.inventoryItems.id,
            name: schema_1.inventoryItems.name,
            unit: schema_1.inventoryItems.unit,
            currentStock: schema_1.inventoryItems.currentStock,
            allowNegativeStock: schema_1.inventoryItems.allowNegativeStock,
        })
            .from(schema_1.inventoryItems)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.inventoryItems.tenantId, tenantId), (0, drizzle_orm_1.inArray)(schema_1.inventoryItems.id, Array.from(requiredInventoryIds))));
        const invById = new Map(invRows.map((inv) => [inv.id, inv]));
        for (const [invId, totalRequired] of demandByInventoryId.entries()) {
            const inv = invById.get(invId);
            if (!inv)
                continue;
            if (inv.allowNegativeStock)
                continue;
            const availableStock = parseFloat(inv.currentStock) || 0;
            if (totalRequired > availableStock + 0.00001) {
                shortages.push({
                    inventoryItemId: inv.id,
                    inventoryItemName: inv.name,
                    requested: Number(totalRequired.toFixed(4)),
                    available: Number(Math.max(0, availableStock).toFixed(4)),
                    unit: inv.unit,
                    reason: `Insufficient stock for ${inv.name}: required ${totalRequired.toFixed(2)} ${inv.unit}, available ${Math.max(0, availableStock).toFixed(2)} ${inv.unit}.`,
                });
            }
        }
    }
    return {
        valid: shortages.length === 0,
        shortages,
    };
};
exports.validateOrderStockAvailability = validateOrderStockAvailability;
/**
 * Atomic transactional inventory & availability depletion for committed POS orders.
 * Locks order, manual availability rows, and inventory rows with FOR UPDATE.
 */
const deductOrderInventoryInTx = async (tx, params) => {
    const { tenantId, branchId, userId, orderId, orderNumber, items } = params;
    // 1. Guard against duplicate deduction on the same order
    const [orderRow] = await tx
        .select({ id: schema_1.orders.id, inventoryDeducted: schema_1.orders.inventoryDeducted })
        .from(schema_1.orders)
        .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.orders.id, orderId), (0, drizzle_orm_1.eq)(schema_1.orders.tenantId, tenantId)))
        .for('update');
    if (!orderRow || orderRow.inventoryDeducted) {
        return;
    }
    const uniqueMenuIds = Array.from(new Set(items.map((i) => i.menuItemId)));
    if (uniqueMenuIds.length === 0)
        return;
    const qtyByMenuItem = new Map();
    for (const line of items) {
        qtyByMenuItem.set(line.menuItemId, (qtyByMenuItem.get(line.menuItemId) ?? 0) + line.quantity);
    }
    // 2. Load menu items, active recipes, and manual availability caps
    const [menuRows, availRows, recipeRows] = await Promise.all([
        tx
            .select({
            id: schema_1.menuItems.id,
            name: schema_1.menuItems.name,
            stockTrackingType: schema_1.menuItems.stockTrackingType,
            directInventoryItemId: schema_1.menuItems.directInventoryItemId,
        })
            .from(schema_1.menuItems)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.menuItems.tenantId, tenantId), (0, drizzle_orm_1.inArray)(schema_1.menuItems.id, uniqueMenuIds))),
        tx
            .select()
            .from(schema_1.menuItemAvailability)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.menuItemAvailability.tenantId, tenantId), (0, drizzle_orm_1.inArray)(schema_1.menuItemAvailability.menuItemId, uniqueMenuIds), branchId
            ? (0, drizzle_orm_1.or)((0, drizzle_orm_1.eq)(schema_1.menuItemAvailability.branchId, branchId), (0, drizzle_orm_1.isNull)(schema_1.menuItemAvailability.branchId))
            : (0, drizzle_orm_1.isNull)(schema_1.menuItemAvailability.branchId)))
            .for('update'),
        tx
            .select({
            recipeId: schema_1.recipes.id,
            menuItemId: schema_1.recipes.menuItemId,
            yieldPortions: schema_1.recipes.yieldPortions,
        })
            .from(schema_1.recipes)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.recipes.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.recipes.isActive, true), (0, drizzle_orm_1.inArray)(schema_1.recipes.menuItemId, uniqueMenuIds))),
    ]);
    const recipeIds = recipeRows.map((r) => r.recipeId);
    const ingredientRows = recipeIds.length > 0
        ? await tx
            .select({
            recipeId: schema_1.recipeIngredients.recipeId,
            inventoryItemId: schema_1.recipeIngredients.inventoryItemId,
            quantity: schema_1.recipeIngredients.quantity,
            wastagePercentage: schema_1.recipeIngredients.wastagePercentage,
        })
            .from(schema_1.recipeIngredients)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.recipeIngredients.tenantId, tenantId), (0, drizzle_orm_1.inArray)(schema_1.recipeIngredients.recipeId, recipeIds)))
        : [];
    const menuById = new Map(menuRows.map((m) => [m.id, m]));
    const recipeByMenuId = new Map(recipeRows.map((r) => [r.menuItemId, r]));
    // 3. Decrement manual menu_item_availability remainingCount (if configured)
    for (const avail of availRows) {
        const soldQty = qtyByMenuItem.get(avail.menuItemId) ?? 0;
        if (soldQty <= 0)
            continue;
        if (avail.is86ed) {
            const itemName = menuById.get(avail.menuItemId)?.name ?? `Item #${avail.menuItemId}`;
            throw new Error(`${itemName} is out of stock (86'd).`);
        }
        if (avail.remainingCount !== null) {
            if (soldQty > avail.remainingCount) {
                const itemName = menuById.get(avail.menuItemId)?.name ?? `Item #${avail.menuItemId}`;
                throw new Error(`Insufficient portions for ${itemName}: only ${avail.remainingCount} remaining.`);
            }
            const nextRemaining = Math.max(0, Math.floor(avail.remainingCount - soldQty));
            await tx
                .update(schema_1.menuItemAvailability)
                .set({
                remainingCount: nextRemaining,
                is86ed: nextRemaining <= 0,
                updatedAt: new Date(),
            })
                .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.menuItemAvailability.id, avail.id), (0, drizzle_orm_1.eq)(schema_1.menuItemAvailability.tenantId, tenantId)));
        }
    }
    // 4. Aggregate total raw material / stocked product consumption across the order
    const demandByInventoryId = new Map();
    for (const [menuItemId, soldQty] of qtyByMenuItem.entries()) {
        const item = menuById.get(menuItemId);
        if (!item)
            continue;
        if (item.stockTrackingType === 'STOCKED_PRODUCT' && item.directInventoryItemId) {
            demandByInventoryId.set(item.directInventoryItemId, (demandByInventoryId.get(item.directInventoryItemId) ?? 0) + soldQty);
        }
        else if (item.stockTrackingType === 'RECIPE' ||
            item.stockTrackingType === 'COMPOSITE') {
            const rec = recipeByMenuId.get(menuItemId);
            if (!rec)
                continue;
            const yieldPortions = parseFloat(rec.yieldPortions) || 1;
            const ings = ingredientRows.filter((ing) => ing.recipeId === rec.recipeId);
            for (const ing of ings) {
                const baseQty = parseFloat(ing.quantity) || 0;
                const wastagePct = parseFloat(ing.wastagePercentage) || 0;
                const totalNeeded = (baseQty * (1 + wastagePct / 100) * soldQty) / yieldPortions;
                if (totalNeeded <= 0)
                    continue;
                demandByInventoryId.set(ing.inventoryItemId, (demandByInventoryId.get(ing.inventoryItemId) ?? 0) + totalNeeded);
            }
        }
    }
    // 5. Lock inventory rows, deduct balances, and post POS_RECIPE_DEPLETION movements
    if (demandByInventoryId.size > 0) {
        const invIds = Array.from(demandByInventoryId.keys());
        const lockedInvRows = await tx
            .select()
            .from(schema_1.inventoryItems)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.inventoryItems.tenantId, tenantId), (0, drizzle_orm_1.inArray)(schema_1.inventoryItems.id, invIds)))
            .for('update');
        const invById = new Map(lockedInvRows.map((inv) => [inv.id, inv]));
        for (const [invId, totalNeeded] of demandByInventoryId.entries()) {
            const inv = invById.get(invId);
            if (!inv)
                continue;
            const currentStock = parseFloat(inv.currentStock) || 0;
            const newStock = currentStock - totalNeeded;
            if (newStock < -0.00001 && !inv.allowNegativeStock) {
                throw new Error(`Insufficient stock for ${inv.name}: required ${totalNeeded.toFixed(2)} ${inv.unit}, available ${Math.max(0, currentStock).toFixed(2)} ${inv.unit}.`);
            }
            const finalBalance = inv.allowNegativeStock ? newStock : Math.max(0, newStock);
            const unitCost = parseFloat(inv.costPrice) || 0;
            await tx
                .update(schema_1.inventoryItems)
                .set({
                currentStock: finalBalance.toFixed(4),
                updatedAt: new Date(),
            })
                .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.inventoryItems.id, inv.id), (0, drizzle_orm_1.eq)(schema_1.inventoryItems.tenantId, tenantId)));
            await tx.insert(schema_1.stockMovements).values({
                tenantId,
                branchId: branchId ?? inv.branchId ?? null,
                inventoryItemId: inv.id,
                userId,
                orderId,
                type: 'POS_RECIPE_DEPLETION',
                quantity: (-totalNeeded).toFixed(4),
                unitCost: unitCost.toFixed(4),
                totalValuation: (totalNeeded * unitCost).toFixed(4),
                balanceAfter: finalBalance.toFixed(4),
                documentReference: orderNumber,
                locationBin: 'POS Sale Auto-Depletion',
                notes: `Automated stock depletion for POS Order ${orderNumber}`,
            });
        }
    }
    // 6. Mark order as inventory-deducted
    await tx
        .update(schema_1.orders)
        .set({ inventoryDeducted: true, updatedAt: new Date() })
        .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.orders.id, orderId), (0, drizzle_orm_1.eq)(schema_1.orders.tenantId, tenantId)));
};
exports.deductOrderInventoryInTx = deductOrderInventoryInTx;
const searchPosCustomersWithLoyalty = async (tenantId, search) => {
    const rows = await db_1.db
        .select({
        id: schema_1.customers.id,
        name: schema_1.customers.name,
        phone: schema_1.customers.phone,
        email: schema_1.customers.email,
        kraPin: schema_1.customers.kraPin,
        companyName: schema_1.customers.companyName,
        customerType: schema_1.customers.customerType,
        totalSpent: schema_1.customers.totalSpent,
        ordersCount: schema_1.customers.ordersCount,
        currentPoints: (0, drizzle_orm_1.sql) `coalesce(${schema_1.customerLoyaltyProfiles.currentPoints}, ${schema_1.customers.loyaltyPoints}, 0)`,
        tierId: schema_1.customerLoyaltyProfiles.tierId,
        tierName: schema_1.loyaltyTiers.name,
        earningMultiplier: schema_1.loyaltyTiers.earningMultiplier,
    })
        .from(schema_1.customers)
        .leftJoin(schema_1.customerLoyaltyProfiles, (0, drizzle_orm_1.eq)(schema_1.customers.id, schema_1.customerLoyaltyProfiles.customerId))
        .leftJoin(schema_1.loyaltyTiers, (0, drizzle_orm_1.eq)(schema_1.customerLoyaltyProfiles.tierId, schema_1.loyaltyTiers.id))
        .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.customers.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.customers.isActive, true), (0, drizzle_orm_1.or)((0, drizzle_orm_1.ilike)(schema_1.customers.name, `%${search}%`), (0, drizzle_orm_1.ilike)(schema_1.customers.phone, `%${search}%`), (0, drizzle_orm_1.ilike)(schema_1.customers.kraPin, `%${search}%`))))
        .orderBy((0, drizzle_orm_1.desc)(schema_1.customers.totalSpent))
        .limit(10);
    return rows.map((r) => ({
        ...r,
        totalSpent: Number(r.totalSpent),
        currentPoints: Number(r.currentPoints),
        tierName: r.tierName || 'Base Member',
        earningMultiplier: r.earningMultiplier ? Number(r.earningMultiplier) : 1.0,
    }));
};
exports.searchPosCustomersWithLoyalty = searchPosCustomersWithLoyalty;
const validatePosPromoCode = async (tenantId, code, subtotalKes) => {
    const [promo] = await db_1.db
        .select()
        .from(schema_1.promotionalDiscounts)
        .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.promotionalDiscounts.tenantId, tenantId), (0, drizzle_orm_1.ilike)(schema_1.promotionalDiscounts.code, code.trim()), (0, drizzle_orm_1.eq)(schema_1.promotionalDiscounts.isActive, true)))
        .limit(1);
    if (!promo) {
        throw new Error('Invalid or inactive promotional code.');
    }
    const now = new Date();
    if (promo.startDate && new Date(promo.startDate) > now) {
        throw new Error('This promotional code is not yet active.');
    }
    if (promo.expiresAt && new Date(promo.expiresAt) < now) {
        throw new Error('This promotional code has expired.');
    }
    if (promo.currentUsageCount >= promo.maxUsageCount) {
        throw new Error('Maximum redemption limit reached for this promo code.');
    }
    const minSubtotal = Number(promo.minOrderSubtotalKes);
    if (subtotalKes < minSubtotal) {
        throw new Error(`Minimum order subtotal of KES ${minSubtotal.toLocaleString()} required.`);
    }
    let calculatedDiscountKes = 0;
    const val = Number(promo.discountValue);
    if (promo.discountType === 'PERCENTAGE') {
        calculatedDiscountKes = subtotalKes * (val / 100);
        if (promo.maxDiscountCapKes) {
            calculatedDiscountKes = Math.min(calculatedDiscountKes, Number(promo.maxDiscountCapKes));
        }
    }
    else {
        calculatedDiscountKes = Math.min(subtotalKes, val);
    }
    return {
        id: promo.id,
        code: promo.code,
        discountType: promo.discountType,
        discountValue: val,
        calculatedDiscountKes: Math.round(calculatedDiscountKes * 100) / 100,
    };
};
exports.validatePosPromoCode = validatePosPromoCode;
/**
 * Synchronizes manual `menu_item_availability.remaining_count` (and `is_86ed`)
 * after an order is committed, and triggers inventory depletion only if
 * `orderRepo.createOrderRecord` has not already posted stock movements for this order.
 */
const syncPostOrderStockAndAvailability = async (params) => {
    const { tenantId, branchId, userId, orderId, orderNumber, items } = params;
    const uniqueMenuIds = Array.from(new Set(items.map((i) => i.menuItemId)));
    if (uniqueMenuIds.length === 0)
        return;
    const qtyByMenuItem = new Map();
    for (const line of items) {
        qtyByMenuItem.set(line.menuItemId, (qtyByMenuItem.get(line.menuItemId) ?? 0) + line.quantity);
    }
    await db_1.db.transaction(async (tx) => {
        const [orderRow] = await tx
            .select({ id: schema_1.orders.id, inventoryDeducted: schema_1.orders.inventoryDeducted })
            .from(schema_1.orders)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.orders.id, orderId), (0, drizzle_orm_1.eq)(schema_1.orders.tenantId, tenantId)))
            .for('update');
        if (!orderRow)
            return;
        const existingMovements = await tx
            .select({ id: schema_1.stockMovements.id })
            .from(schema_1.stockMovements)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.stockMovements.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.stockMovements.orderId, orderId)))
            .limit(1);
        const inventoryAlreadyDeducted = orderRow.inventoryDeducted || existingMovements.length > 0;
        if (!inventoryAlreadyDeducted) {
            await (0, exports.deductOrderInventoryInTx)(tx, {
                tenantId,
                branchId,
                userId,
                orderId,
                orderNumber,
                items,
            });
            return;
        }
        const availRows = await tx
            .select()
            .from(schema_1.menuItemAvailability)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.menuItemAvailability.tenantId, tenantId), (0, drizzle_orm_1.inArray)(schema_1.menuItemAvailability.menuItemId, uniqueMenuIds), branchId
            ? (0, drizzle_orm_1.or)((0, drizzle_orm_1.eq)(schema_1.menuItemAvailability.branchId, branchId), (0, drizzle_orm_1.isNull)(schema_1.menuItemAvailability.branchId))
            : undefined))
            .for('update');
        for (const avail of availRows) {
            const soldQty = qtyByMenuItem.get(avail.menuItemId) ?? 0;
            if (soldQty <= 0 || avail.remainingCount === null)
                continue;
            const nextRemaining = Math.max(0, Math.floor(avail.remainingCount - soldQty));
            await tx
                .update(schema_1.menuItemAvailability)
                .set({
                remainingCount: nextRemaining,
                is86ed: nextRemaining <= 0,
                updatedAt: new Date(),
            })
                .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.menuItemAvailability.id, avail.id), (0, drizzle_orm_1.eq)(schema_1.menuItemAvailability.tenantId, tenantId)));
        }
        if (!orderRow.inventoryDeducted) {
            await tx
                .update(schema_1.orders)
                .set({ inventoryDeducted: true, updatedAt: new Date() })
                .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.orders.id, orderId), (0, drizzle_orm_1.eq)(schema_1.orders.tenantId, tenantId)));
        }
    });
};
exports.syncPostOrderStockAndAvailability = syncPostOrderStockAndAvailability;
/**
 * Lists active non-privileged staff explicitly authorized for POS operations
 * at the selected branch who have a POS PIN configured.
 * Excludes SUPER_ADMIN / ADMIN / wildcard roles. Never returns passwordHash or pinHash.
 */
const listBranchKioskOperators = async (tenantId, branchId) => {
    const memberSubquery = db_1.db
        .select({ userId: schema_1.userBranchMemberships.userId })
        .from(schema_1.userBranchMemberships)
        .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.userBranchMemberships.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.userBranchMemberships.branchId, branchId), (0, drizzle_orm_1.eq)(schema_1.userBranchMemberships.isActive, true)));
    const candidateRows = await db_1.db
        .select({
        id: schema_1.users.id,
        firstName: schema_1.users.firstName,
        lastName: schema_1.users.lastName,
        role: schema_1.users.role,
        defaultBranchId: schema_1.users.defaultBranchId,
    })
        .from(schema_1.users)
        .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.users.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.users.isActive, true), (0, drizzle_orm_1.isNotNull)(schema_1.users.pinHash), (0, drizzle_orm_1.or)((0, drizzle_orm_1.eq)(schema_1.users.defaultBranchId, branchId), (0, drizzle_orm_1.inArray)(schema_1.users.id, memberSubquery))))
        .orderBy((0, drizzle_orm_1.asc)(schema_1.users.firstName), (0, drizzle_orm_1.asc)(schema_1.users.lastName));
    const eligibleOperators = [];
    for (const u of candidateRows) {
        if (PRIVILEGED_ROLES_EXCLUDED_FROM_POS_PIN.has(u.role.trim().toUpperCase())) {
            continue;
        }
        const perms = await (0, role_service_1.getEffectiveUserPermissions)(tenantId, u.id, u.role, branchId);
        if (!isEligiblePosOperator(u.role, perms)) {
            continue;
        }
        eligibleOperators.push({
            id: u.id,
            firstName: u.firstName,
            lastName: u.lastName,
            fullName: `${u.firstName} ${u.lastName}`.trim(),
            role: u.role,
        });
    }
    return eligibleOperators;
};
exports.listBranchKioskOperators = listBranchKioskOperators;
/**
 * Strict, server-enforced POS PIN authentication against an explicitly selected staff profile.
 * - Rejects missing userId (no PIN-only auto-identification).
 * - Enforces DB-persisted 3-attempt user lockout + terminal-level rate limiting.
 * - Rejects inactive, cross-branch, and unrestricted administrator accounts.
 * - Writes comprehensive, PIN-free security audit logs.
 */
const authenticatePosPinSwitch = async (params) => {
    const { tenantId, branchId, targetUserId, pin, previousUserId, ipAddress, requestId, } = params;
    const normalizedTerminalId = (params.terminalId || ipAddress || 'DEFAULT').slice(0, 100);
    const now = new Date();
    const recordTerminalFailure = async () => {
        await db_1.db.transaction(async (tx) => {
            const [termRow] = await tx
                .select()
                .from(schema_1.posPinLockouts)
                .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.posPinLockouts.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.branchId, branchId), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.scopeType, 'TERMINAL_BRANCH'), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.terminalId, normalizedTerminalId)))
                .for('update')
                .limit(1);
            const nextFailures = (termRow?.consecutiveFailures ?? 0) + 1;
            const reachedLimit = nextFailures >= exports.POS_PIN_SECURITY_POLICY.terminalMaxFailures;
            const nextLockoutCount = reachedLimit
                ? (termRow?.lockoutCount ?? 0) + 1
                : termRow?.lockoutCount ?? 0;
            const lockedUntil = reachedLimit
                ? new Date(now.getTime() + exports.POS_PIN_SECURITY_POLICY.terminalCooldownMinutes * 60 * 1000)
                : null;
            if (termRow) {
                await tx
                    .update(schema_1.posPinLockouts)
                    .set({
                    consecutiveFailures: reachedLimit ? 0 : nextFailures,
                    lockoutCount: nextLockoutCount,
                    lockedUntil,
                    lastFailedAt: now,
                    updatedAt: now,
                })
                    .where((0, drizzle_orm_1.eq)(schema_1.posPinLockouts.id, termRow.id));
            }
            else {
                await tx.insert(schema_1.posPinLockouts).values({
                    tenantId,
                    branchId,
                    scopeType: 'TERMINAL_BRANCH',
                    userId: null,
                    terminalId: normalizedTerminalId,
                    consecutiveFailures: reachedLimit ? 0 : nextFailures,
                    lockoutCount: nextLockoutCount,
                    lockedUntil,
                    lastFailedAt: now,
                });
            }
            if (reachedLimit && lockedUntil) {
                await tx.insert(schema_1.auditLogs).values({
                    tenantId,
                    branchId,
                    userId: previousUserId,
                    action: 'POS_TERMINAL_LOCKED',
                    module: 'AUTH',
                    entityType: 'pos_pin_lockouts',
                    entityId: normalizedTerminalId,
                    reason: `POS terminal temporarily blocked after ${exports.POS_PIN_SECURITY_POLICY.terminalMaxFailures} consecutive failed PIN attempts across profiles`,
                    newValues: {
                        terminalId: normalizedTerminalId,
                        lockedUntil: lockedUntil.toISOString(),
                        requestId: requestId ?? null,
                    },
                    ipAddress: ipAddress ?? null,
                });
            }
        });
    };
    // 1. Check Terminal-Level Lockout first (blocks profile-switching brute force)
    const [terminalLock] = await db_1.db
        .select()
        .from(schema_1.posPinLockouts)
        .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.posPinLockouts.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.branchId, branchId), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.scopeType, 'TERMINAL_BRANCH'), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.terminalId, normalizedTerminalId)))
        .limit(1);
    if (terminalLock?.lockedUntil) {
        if (terminalLock.lockedUntil > now) {
            const retryAfterSeconds = Math.max(1, Math.ceil((terminalLock.lockedUntil.getTime() - now.getTime()) / 1000));
            throw new PosPinAuthError({
                message: formatCooldownMessage(retryAfterSeconds),
                statusCode: 429,
                code: 'TERMINAL_LOCKED',
                attemptsRemaining: 0,
                lockedUntil: terminalLock.lockedUntil.toISOString(),
                retryAfterSeconds,
            });
        }
        else {
            await db_1.db
                .update(schema_1.posPinLockouts)
                .set({ lockedUntil: null, consecutiveFailures: 0, updatedAt: now })
                .where((0, drizzle_orm_1.eq)(schema_1.posPinLockouts.id, terminalLock.id));
            await db_1.db.insert(schema_1.auditLogs).values({
                tenantId,
                branchId,
                userId: previousUserId,
                action: 'POS_PIN_COOLDOWN_EXPIRED',
                module: 'AUTH',
                entityType: 'pos_pin_lockouts',
                entityId: normalizedTerminalId,
                reason: 'Terminal PIN cooldown window expired',
                newValues: { scopeType: 'TERMINAL_BRANCH', requestId: requestId ?? null },
                ipAddress: ipAddress ?? null,
            });
        }
    }
    // 2. Fetch the exact selected staff account within this tenant (never scan other users)
    const [targetUser] = await db_1.db
        .select({
        id: schema_1.users.id,
        tenantId: schema_1.users.tenantId,
        firstName: schema_1.users.firstName,
        lastName: schema_1.users.lastName,
        email: schema_1.users.email,
        role: schema_1.users.role,
        isActive: schema_1.users.isActive,
        defaultBranchId: schema_1.users.defaultBranchId,
        pinHash: schema_1.users.pinHash,
    })
        .from(schema_1.users)
        .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.users.id, targetUserId), (0, drizzle_orm_1.eq)(schema_1.users.tenantId, tenantId)))
        .limit(1);
    if (!targetUser || !targetUser.isActive || !targetUser.pinHash) {
        await recordTerminalFailure();
        await db_1.db.insert(schema_1.auditLogs).values({
            tenantId,
            branchId,
            userId: previousUserId,
            action: 'POS_PIN_UNAUTHORIZED_ACCOUNT',
            module: 'AUTH',
            entityType: 'pos_terminal_session',
            entityId: String(targetUserId),
            reason: 'POS PIN attempt against nonexistent, inactive, or unconfigured account',
            newValues: { terminalId: normalizedTerminalId, requestId: requestId ?? null },
            ipAddress: ipAddress ?? null,
        });
        throw new PosPinAuthError({
            message: 'Your POS access is currently unavailable. Contact your supervisor.',
            statusCode: 403,
            code: 'ACCESS_UNAVAILABLE',
        });
    }
    // 3. Enforce Branch Clearance & Explicit Non-Privileged POS Eligibility
    const allowedBranches = await (0, role_service_1.getUserAuthorizedBranches)(tenantId, targetUser.id, targetUser.role);
    const hasBranchAccess = allowedBranches === 'ALL' || allowedBranches.includes(branchId);
    const effectivePermissions = await (0, role_service_1.getEffectiveUserPermissions)(tenantId, targetUser.id, targetUser.role, branchId);
    if (!hasBranchAccess) {
        await recordTerminalFailure();
        await db_1.db.insert(schema_1.auditLogs).values({
            tenantId,
            branchId,
            userId: targetUser.id,
            action: 'POS_PIN_UNAUTHORIZED_BRANCH',
            module: 'AUTH',
            entityType: 'pos_terminal_session',
            entityId: String(targetUser.id),
            reason: 'POS PIN attempt for branch outside employee clearance',
            newValues: { terminalId: normalizedTerminalId, requestId: requestId ?? null },
            ipAddress: ipAddress ?? null,
        });
        throw new PosPinAuthError({
            message: 'Your POS access is currently unavailable. Contact your supervisor.',
            statusCode: 403,
            code: 'ACCESS_UNAVAILABLE',
        });
    }
    if (!isEligiblePosOperator(targetUser.role, effectivePermissions)) {
        await recordTerminalFailure();
        await db_1.db.insert(schema_1.auditLogs).values({
            tenantId,
            branchId,
            userId: targetUser.id,
            action: 'POS_PIN_PRIVILEGED_OR_UNAUTHORIZED_DENIED',
            module: 'AUTH',
            entityType: 'pos_terminal_session',
            entityId: String(targetUser.id),
            reason: 'Account is not authorized for ordinary POS PIN authentication',
            newValues: { terminalId: normalizedTerminalId, requestId: requestId ?? null },
            ipAddress: ipAddress ?? null,
        });
        throw new PosPinAuthError({
            message: 'Your POS access is currently unavailable. Contact your supervisor.',
            statusCode: 403,
            code: 'ACCESS_UNAVAILABLE',
        });
    }
    // 4. Check User + Branch Lockout State
    const [userLock] = await db_1.db
        .select()
        .from(schema_1.posPinLockouts)
        .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.posPinLockouts.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.branchId, branchId), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.scopeType, 'USER_BRANCH'), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.userId, targetUser.id)))
        .limit(1);
    if (userLock?.lockedUntil) {
        if (userLock.lockedUntil > now) {
            const retryAfterSeconds = Math.max(1, Math.ceil((userLock.lockedUntil.getTime() - now.getTime()) / 1000));
            throw new PosPinAuthError({
                message: formatCooldownMessage(retryAfterSeconds),
                statusCode: 429,
                code: 'ACCOUNT_LOCKED',
                attemptsRemaining: 0,
                lockedUntil: userLock.lockedUntil.toISOString(),
                retryAfterSeconds,
            });
        }
        else {
            await db_1.db
                .update(schema_1.posPinLockouts)
                .set({ lockedUntil: null, consecutiveFailures: 0, updatedAt: now })
                .where((0, drizzle_orm_1.eq)(schema_1.posPinLockouts.id, userLock.id));
            await db_1.db.insert(schema_1.auditLogs).values({
                tenantId,
                branchId,
                userId: targetUser.id,
                action: 'POS_PIN_COOLDOWN_EXPIRED',
                module: 'AUTH',
                entityType: 'pos_pin_lockouts',
                entityId: String(targetUser.id),
                reason: 'Staff POS PIN cooldown window expired',
                newValues: {
                    scopeType: 'USER_BRANCH',
                    terminalId: normalizedTerminalId,
                    requestId: requestId ?? null,
                },
                ipAddress: ipAddress ?? null,
            });
        }
    }
    // 5. Verify PIN against this exact user's hash
    const isPinValid = await verifyPosPinSecure(pin, targetUser.pinHash);
    if (!isPinValid) {
        const failureOutcome = await db_1.db.transaction(async (tx) => {
            const [lockedUserRow] = await tx
                .select()
                .from(schema_1.posPinLockouts)
                .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.posPinLockouts.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.branchId, branchId), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.scopeType, 'USER_BRANCH'), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.userId, targetUser.id)))
                .for('update')
                .limit(1);
            const nextFailures = (lockedUserRow?.consecutiveFailures ?? 0) + 1;
            const maxAttempts = exports.POS_PIN_SECURITY_POLICY.maxConsecutiveFailures;
            const triggeredLockout = nextFailures >= maxAttempts;
            const nextLockoutCount = triggeredLockout
                ? (lockedUserRow?.lockoutCount ?? 0) + 1
                : lockedUserRow?.lockoutCount ?? 0;
            const cooldownMinutes = triggeredLockout
                ? computeProgressiveCooldownMinutes(nextLockoutCount)
                : 0;
            const lockedUntil = triggeredLockout
                ? new Date(now.getTime() + cooldownMinutes * 60 * 1000)
                : null;
            if (lockedUserRow) {
                await tx
                    .update(schema_1.posPinLockouts)
                    .set({
                    terminalId: normalizedTerminalId,
                    consecutiveFailures: nextFailures,
                    lockoutCount: nextLockoutCount,
                    lockedUntil,
                    lastFailedAt: now,
                    updatedAt: now,
                })
                    .where((0, drizzle_orm_1.eq)(schema_1.posPinLockouts.id, lockedUserRow.id));
            }
            else {
                await tx.insert(schema_1.posPinLockouts).values({
                    tenantId,
                    branchId,
                    scopeType: 'USER_BRANCH',
                    userId: targetUser.id,
                    terminalId: normalizedTerminalId,
                    consecutiveFailures: nextFailures,
                    lockoutCount: nextLockoutCount,
                    lockedUntil,
                    lastFailedAt: now,
                });
            }
            await tx.insert(schema_1.auditLogs).values({
                tenantId,
                branchId,
                userId: targetUser.id,
                action: triggeredLockout ? 'POS_PIN_ACCOUNT_LOCKED' : 'POS_PIN_SWITCH_FAILED',
                module: 'AUTH',
                entityType: 'pos_terminal_session',
                entityId: String(targetUser.id),
                reason: triggeredLockout
                    ? `Account locked for ${cooldownMinutes}m after ${nextFailures}/${maxAttempts} consecutive failed POS PIN attempts`
                    : `Invalid POS PIN attempt (${nextFailures}/${maxAttempts})`,
                newValues: {
                    terminalId: normalizedTerminalId,
                    attemptCount: nextFailures,
                    maxAttempts,
                    lockedUntil: lockedUntil ? lockedUntil.toISOString() : null,
                    requestId: requestId ?? null,
                },
                ipAddress: ipAddress ?? null,
            });
            return {
                nextFailures,
                attemptsRemaining: Math.max(0, maxAttempts - nextFailures),
                triggeredLockout,
                lockedUntil,
                cooldownMinutes,
            };
        });
        await recordTerminalFailure();
        if (failureOutcome.triggeredLockout && failureOutcome.lockedUntil) {
            const retryAfterSeconds = failureOutcome.cooldownMinutes * 60;
            throw new PosPinAuthError({
                message: formatCooldownMessage(retryAfterSeconds),
                statusCode: 429,
                code: 'ACCOUNT_LOCKED',
                attemptsRemaining: 0,
                lockedUntil: failureOutcome.lockedUntil.toISOString(),
                retryAfterSeconds,
            });
        }
        const message = failureOutcome.attemptsRemaining === 1
            ? 'Incorrect PIN. One attempt remaining.'
            : 'Incorrect PIN. Please try again.';
        throw new PosPinAuthError({
            message,
            statusCode: 401,
            code: 'INVALID_PIN',
            attemptsRemaining: failureOutcome.attemptsRemaining,
        });
    }
    // 6. Successful Authentication: Reset consecutive failures & issue scoped POS JWT
    const secret = process.env.JWT_SECRET || 'servora-super-secret-key-2026';
    const token = jsonwebtoken_1.default.sign({
        userId: targetUser.id,
        tenantId: targetUser.tenantId,
        role: targetUser.role,
        email: targetUser.email,
        defaultBranchId: branchId,
    }, secret, { expiresIn: '12h' });
    await Promise.all([
        db_1.db
            .update(schema_1.posPinLockouts)
            .set({
            consecutiveFailures: 0,
            lockoutCount: 0,
            lockedUntil: null,
            updatedAt: now,
        })
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.posPinLockouts.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.branchId, branchId), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.scopeType, 'USER_BRANCH'), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.userId, targetUser.id))),
        db_1.db
            .update(schema_1.posPinLockouts)
            .set({
            consecutiveFailures: 0,
            lockedUntil: null,
            updatedAt: now,
        })
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.posPinLockouts.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.branchId, branchId), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.scopeType, 'TERMINAL_BRANCH'), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.terminalId, normalizedTerminalId))),
        db_1.db
            .update(schema_1.users)
            .set({ lastLoginAt: now, updatedAt: now })
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.users.id, targetUser.id), (0, drizzle_orm_1.eq)(schema_1.users.tenantId, tenantId))),
        db_1.db.insert(schema_1.auditLogs).values({
            tenantId,
            branchId,
            userId: targetUser.id,
            action: 'POS_OPERATOR_PIN_SWITCH',
            module: 'AUTH',
            entityType: 'pos_terminal_session',
            entityId: String(targetUser.id),
            reason: `Operator authenticated on POS terminal (previous userId: ${previousUserId})`,
            newValues: {
                operatorId: targetUser.id,
                branchId,
                terminalId: normalizedTerminalId,
                requestId: requestId ?? null,
            },
            ipAddress: ipAddress ?? null,
        }),
    ]);
    return {
        token,
        user: {
            id: targetUser.id,
            firstName: targetUser.firstName,
            lastName: targetUser.lastName,
            fullName: `${targetUser.firstName} ${targetUser.lastName}`.trim(),
            email: targetUser.email,
            role: targetUser.role,
            defaultBranchId: branchId,
            permissions: effectivePermissions,
        },
    };
};
exports.authenticatePosPinSwitch = authenticatePosPinSwitch;
/**
 * Supervisor-assisted unlock for a locked staff account or POS terminal.
 */
const unlockPosPinLockout = async (params) => {
    const { tenantId, branchId, supervisorUserId, targetUserId, terminalId, reason, ipAddress } = params;
    const now = new Date();
    return await db_1.db.transaction(async (tx) => {
        if (targetUserId) {
            await tx
                .update(schema_1.posPinLockouts)
                .set({
                consecutiveFailures: 0,
                lockoutCount: 0,
                lockedUntil: null,
                lastUnlockedByUserId: supervisorUserId,
                lastUnlockedAt: now,
                updatedAt: now,
            })
                .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.posPinLockouts.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.branchId, branchId), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.scopeType, 'USER_BRANCH'), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.userId, targetUserId)));
        }
        if (terminalId) {
            await tx
                .update(schema_1.posPinLockouts)
                .set({
                consecutiveFailures: 0,
                lockoutCount: 0,
                lockedUntil: null,
                lastUnlockedByUserId: supervisorUserId,
                lastUnlockedAt: now,
                updatedAt: now,
            })
                .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.posPinLockouts.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.branchId, branchId), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.scopeType, 'TERMINAL_BRANCH'), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.terminalId, terminalId)));
        }
        await tx.insert(schema_1.auditLogs).values({
            tenantId,
            branchId,
            userId: supervisorUserId,
            action: 'POS_PIN_SUPERVISOR_UNLOCK',
            module: 'AUTH',
            entityType: 'pos_pin_lockouts',
            entityId: String(targetUserId ?? terminalId ?? branchId),
            reason,
            newValues: { targetUserId: targetUserId ?? null, terminalId: terminalId ?? null },
            ipAddress: ipAddress ?? null,
        });
        return { unlocked: true };
    });
};
exports.unlockPosPinLockout = unlockPosPinLockout;
/**
 * Assigns or resets a 6-digit POS PIN using memory-hard scrypt hashing
 * and clears any active PIN lockout for that employee.
 */
const assignStaffPosPinTransaction = async (params) => {
    const { tenantId, targetUserId, pin, actorUserId, ipAddress } = params;
    return await db_1.db.transaction(async (tx) => {
        const [target] = await tx
            .select({
            id: schema_1.users.id,
            firstName: schema_1.users.firstName,
            lastName: schema_1.users.lastName,
            defaultBranchId: schema_1.users.defaultBranchId,
            isActive: schema_1.users.isActive,
        })
            .from(schema_1.users)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.users.id, targetUserId), (0, drizzle_orm_1.eq)(schema_1.users.tenantId, tenantId)))
            .limit(1);
        if (!target || !target.isActive) {
            throw new Error('Staff member not found or inactive.');
        }
        const pinHash = await hashPosPinSecure(pin);
        const now = new Date();
        await tx
            .update(schema_1.users)
            .set({ pinHash, updatedAt: now })
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.users.id, targetUserId), (0, drizzle_orm_1.eq)(schema_1.users.tenantId, tenantId)));
        // Reset any stale lockout state when an administrator resets the employee's PIN
        await tx
            .update(schema_1.posPinLockouts)
            .set({
            consecutiveFailures: 0,
            lockoutCount: 0,
            lockedUntil: null,
            lastUnlockedByUserId: actorUserId,
            lastUnlockedAt: now,
            updatedAt: now,
        })
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.posPinLockouts.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.scopeType, 'USER_BRANCH'), (0, drizzle_orm_1.eq)(schema_1.posPinLockouts.userId, targetUserId)));
        await tx.insert(schema_1.auditLogs).values({
            tenantId,
            branchId: target.defaultBranchId ?? null,
            userId: actorUserId,
            action: 'STAFF_POS_PIN_ASSIGNED',
            module: 'WORKFORCE_HCM',
            entityType: 'users',
            entityId: String(targetUserId),
            reason: `POS PIN updated for ${target.firstName} ${target.lastName}`,
            ipAddress: ipAddress ?? null,
        });
        return {
            userId: target.id,
            fullName: `${target.firstName} ${target.lastName}`.trim(),
            pinConfigured: true,
        };
    });
};
exports.assignStaffPosPinTransaction = assignStaffPosPinTransaction;
/**
 * Resolves the POS Idle Splash / Lock Screen configuration and up to 5 live,
 * available, non-86'd menu items (Top 5 Sold, Custom Curated, or Hybrid).
 * Zero synthetic data or auto-seeding on SELECT.
 */
const getPosSplashDisplayData = async (tenantId, branchId) => {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const settingsRows = await db_1.db
        .select()
        .from(schema_1.posDisplaySettings)
        .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.posDisplaySettings.tenantId, tenantId), branchId
        ? (0, drizzle_orm_1.or)((0, drizzle_orm_1.eq)(schema_1.posDisplaySettings.branchId, branchId), (0, drizzle_orm_1.isNull)(schema_1.posDisplaySettings.branchId))
        : (0, drizzle_orm_1.isNull)(schema_1.posDisplaySettings.branchId)));
    // Prefer branch-specific configuration over tenant-wide default
    const resolvedSetting = (branchId ? settingsRows.find((s) => s.branchId === branchId) : undefined) ??
        settingsRows.find((s) => s.branchId === null) ??
        null;
    const settings = {
        branchId: resolvedSetting?.branchId ?? branchId ?? null,
        displayMode: (resolvedSetting?.displayMode ?? 'TOP_SELLERS'),
        inactivityTimeoutSeconds: resolvedSetting?.inactivityTimeoutSeconds ?? 180,
        slideIntervalSeconds: resolvedSetting?.slideIntervalSeconds ?? 6,
        showPrices: resolvedSetting?.showPrices ?? true,
        headline: resolvedSetting?.headline ?? null,
        subheadline: resolvedSetting?.subheadline ?? null,
        curatedMenuItemIds: Array.isArray(resolvedSetting?.curatedMenuItemIds)
            ? resolvedSetting.curatedMenuItemIds
            : [],
    };
    // Fetch available menu items, 86'd flags, and 30-day sales leaderboard concurrently
    const [availableMenuRows, unavailableRows, salesRankRows] = await Promise.all([
        db_1.db
            .select({
            id: schema_1.menuItems.id,
            name: schema_1.menuItems.name,
            description: schema_1.menuItems.description,
            price: schema_1.menuItems.price,
            imageUrl: schema_1.menuItems.imageUrl,
            categoryName: schema_1.menuCategories.name,
        })
            .from(schema_1.menuItems)
            .innerJoin(schema_1.menuCategories, (0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.menuItems.categoryId, schema_1.menuCategories.id), (0, drizzle_orm_1.eq)(schema_1.menuCategories.tenantId, tenantId)))
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.menuItems.tenantId, tenantId), (0, drizzle_orm_1.eq)(schema_1.menuItems.isAvailable, true), (0, drizzle_orm_1.eq)(schema_1.menuCategories.isActive, true), branchId
            ? (0, drizzle_orm_1.or)((0, drizzle_orm_1.eq)(schema_1.menuItems.branchId, branchId), (0, drizzle_orm_1.isNull)(schema_1.menuItems.branchId))
            : undefined))
            .orderBy((0, drizzle_orm_1.asc)(schema_1.menuItems.name)),
        db_1.db
            .select({
            menuItemId: schema_1.menuItemAvailability.menuItemId,
            is86ed: schema_1.menuItemAvailability.is86ed,
            remainingCount: schema_1.menuItemAvailability.remainingCount,
        })
            .from(schema_1.menuItemAvailability)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.menuItemAvailability.tenantId, tenantId), branchId
            ? (0, drizzle_orm_1.or)((0, drizzle_orm_1.eq)(schema_1.menuItemAvailability.branchId, branchId), (0, drizzle_orm_1.isNull)(schema_1.menuItemAvailability.branchId))
            : (0, drizzle_orm_1.isNull)(schema_1.menuItemAvailability.branchId))),
        db_1.db
            .select({
            menuItemId: schema_1.orderItems.menuItemId,
            unitsSold: (0, drizzle_orm_1.sql) `COALESCE(SUM(CAST(${schema_1.orderItems.quantity} AS NUMERIC)), 0)::int`,
            grossRevenue: (0, drizzle_orm_1.sql) `COALESCE(SUM(CAST(${schema_1.orderItems.totalPrice} AS NUMERIC)), 0)::numeric`,
        })
            .from(schema_1.orderItems)
            .innerJoin(schema_1.orders, (0, drizzle_orm_1.eq)(schema_1.orderItems.orderId, schema_1.orders.id))
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.orders.tenantId, tenantId), (0, drizzle_orm_1.sql) `UPPER(${schema_1.orders.status}) != 'CANCELLED'`, (0, drizzle_orm_1.sql) `UPPER(${schema_1.orders.paymentStatus}) != 'REFUNDED'`, (0, drizzle_orm_1.gte)(schema_1.orders.createdAt, thirtyDaysAgo), branchId ? (0, drizzle_orm_1.eq)(schema_1.orders.branchId, branchId) : undefined))
            .groupBy(schema_1.orderItems.menuItemId)
            .orderBy((0, drizzle_orm_1.desc)((0, drizzle_orm_1.sql) `COALESCE(SUM(CAST(${schema_1.orderItems.totalPrice} AS NUMERIC)), 0)`))
            .limit(20),
    ]);
    const blockedIds = new Set();
    for (const row of unavailableRows) {
        if (row.is86ed || (row.remainingCount !== null && row.remainingCount <= 0)) {
            blockedIds.add(row.menuItemId);
        }
    }
    const liveMenuById = new Map(availableMenuRows
        .filter((m) => !blockedIds.has(m.id))
        .map((m) => [m.id, m]));
    const unitsSoldById = new Map(salesRankRows.map((r) => [r.menuItemId, Number(r.unitsSold || 0)]));
    const toDto = (item, badge, rank) => ({
        id: item.id,
        name: item.name,
        category: item.categoryName,
        description: item.description,
        price: Number(item.price) || 0,
        imageUrl: item.imageUrl,
        imageHeroUrl: (0, cloudinary_1.buildOptimizedCloudinaryUrl)(item.imageUrl, 1200, 900),
        unitsSold30d: unitsSoldById.get(item.id) ?? 0,
        badge,
        rank,
    });
    const selected = [];
    const addedIds = new Set();
    const MAX_SLIDES = 5;
    // 1. Add Manager-Curated Items first for CUSTOM_CURATED or HYBRID
    if (settings.displayMode === 'CUSTOM_CURATED' || settings.displayMode === 'HYBRID') {
        for (const id of settings.curatedMenuItemIds) {
            if (selected.length >= MAX_SLIDES)
                break;
            const item = liveMenuById.get(id);
            if (item && !addedIds.has(id)) {
                addedIds.add(id);
                selected.push(toDto(item, 'FEATURED', selected.length + 1));
            }
        }
    }
    // 2. Add Live Top Sellers for TOP_SELLERS or HYBRID backfill
    if (settings.displayMode === 'TOP_SELLERS' || settings.displayMode === 'HYBRID') {
        for (const rankRow of salesRankRows) {
            if (selected.length >= MAX_SLIDES)
                break;
            const item = liveMenuById.get(rankRow.menuItemId);
            if (item && !addedIds.has(item.id) && Number(rankRow.unitsSold) > 0) {
                addedIds.add(item.id);
                selected.push(toDto(item, 'TOP_SELLER', selected.length + 1));
            }
        }
    }
    // 3. For brand-new tenants with < 5 historical orders, backfill from real available catalog (preferring items with images)
    if (settings.displayMode !== 'CUSTOM_CURATED' && selected.length < MAX_SLIDES) {
        const remainingCatalog = Array.from(liveMenuById.values())
            .filter((m) => !addedIds.has(m.id))
            .sort((a, b) => Number(Boolean(b.imageUrl)) - Number(Boolean(a.imageUrl)));
        for (const item of remainingCatalog) {
            if (selected.length >= MAX_SLIDES)
                break;
            addedIds.add(item.id);
            selected.push(toDto(item, 'MENU_HIGHLIGHT', selected.length + 1));
        }
    }
    return {
        settings,
        items: selected,
    };
};
exports.getPosSplashDisplayData = getPosSplashDisplayData;
/**
 * Upserts tenant-wide or branch-specific POS Idle Splash / Lock Screen configuration.
 * Validates tenant ownership of all curated menu item IDs and writes an audit log.
 */
const upsertPosDisplaySettingsRecord = async (tenantId, actorUserId, input) => {
    return await db_1.db.transaction(async (tx) => {
        const targetBranchId = input.branchId ?? null;
        const uniqueCuratedIds = Array.from(new Set(input.curatedMenuItemIds || []));
        if (uniqueCuratedIds.length > 0) {
            const validItems = await tx
                .select({ id: schema_1.menuItems.id })
                .from(schema_1.menuItems)
                .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.menuItems.tenantId, tenantId), (0, drizzle_orm_1.inArray)(schema_1.menuItems.id, uniqueCuratedIds)));
            if (validItems.length !== uniqueCuratedIds.length) {
                throw new Error('One or more selected featured menu items do not belong to this workspace.');
            }
        }
        const [existing] = await tx
            .select()
            .from(schema_1.posDisplaySettings)
            .where((0, drizzle_orm_1.and)((0, drizzle_orm_1.eq)(schema_1.posDisplaySettings.tenantId, tenantId), targetBranchId !== null
            ? (0, drizzle_orm_1.eq)(schema_1.posDisplaySettings.branchId, targetBranchId)
            : (0, drizzle_orm_1.isNull)(schema_1.posDisplaySettings.branchId)))
            .limit(1);
        let saved;
        if (existing) {
            const [updated] = await tx
                .update(schema_1.posDisplaySettings)
                .set({
                displayMode: input.displayMode,
                inactivityTimeoutSeconds: input.inactivityTimeoutSeconds,
                slideIntervalSeconds: input.slideIntervalSeconds,
                showPrices: input.showPrices,
                headline: input.headline ?? null,
                subheadline: input.subheadline ?? null,
                curatedMenuItemIds: uniqueCuratedIds,
                updatedByUserId: actorUserId,
                updatedAt: new Date(),
            })
                .where((0, drizzle_orm_1.eq)(schema_1.posDisplaySettings.id, existing.id))
                .returning();
            saved = updated;
        }
        else {
            const [created] = await tx
                .insert(schema_1.posDisplaySettings)
                .values({
                tenantId,
                branchId: targetBranchId,
                displayMode: input.displayMode,
                inactivityTimeoutSeconds: input.inactivityTimeoutSeconds,
                slideIntervalSeconds: input.slideIntervalSeconds,
                showPrices: input.showPrices,
                headline: input.headline ?? null,
                subheadline: input.subheadline ?? null,
                curatedMenuItemIds: uniqueCuratedIds,
                updatedByUserId: actorUserId,
            })
                .returning();
            saved = created;
        }
        await tx.insert(schema_1.auditLogs).values({
            tenantId,
            branchId: targetBranchId,
            userId: actorUserId,
            action: 'POS_DISPLAY_SETTINGS_UPDATED',
            module: 'POS',
            entityType: 'pos_display_settings',
            entityId: String(saved.id),
            reason: `Updated POS splash screen (${saved.displayMode}, idle lock: ${saved.inactivityTimeoutSeconds}s)`,
            newValues: {
                displayMode: saved.displayMode,
                inactivityTimeoutSeconds: saved.inactivityTimeoutSeconds,
                curatedCount: uniqueCuratedIds.length,
            },
        });
        return saved;
    });
};
exports.upsertPosDisplaySettingsRecord = upsertPosDisplaySettingsRecord;
