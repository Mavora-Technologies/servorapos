// apps/api/src/repositories/pos-terminal.repository.ts
import {
  eq,
  and,
  desc,
  asc,
  sql,
  or,
  ilike,
  isNull,
  isNotNull,
  inArray,
  gte,
} from 'drizzle-orm';
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'crypto';
import { promisify } from 'util';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { db } from '../config/db';
import {
  branches,
  cashDrawers,
  drawerSessions,
  cashierShifts,
  cashierAssignments,
  customers,
  customerLoyaltyProfiles,
  loyaltyTiers,
  loyaltyRewardsCatalog,
  promotionalDiscounts,
  menuItemAvailability,
  kitchenStations,
  menuItems,
  menuCategories,
  menuItemModifierGroups,
  modifierGroups,
  modifierOptions,
  inventoryItems,
  recipes,
  recipeIngredients,
  orders,
  orderItems,
  stockMovements,
  users,
  userBranchMemberships,
  auditLogs,
  posDisplaySettings,
  posPinLockouts,
} from '../config/schema';
import {
  getEffectiveUserPermissions,
  getUserAuthorizedBranches,
} from '../services/role.service';
import { buildOptimizedCloudinaryUrl } from '../utils/cloudinary';
import type { UpsertPosDisplaySettingsInput } from '../validators/pos-terminal.validator';

export interface StockRequirementLine {
  inventoryItemId: number;
  inventoryItemName: string;
  requiredPerPortion: number;
  unit: string;
  currentStock: number;
  allowNegativeStock: boolean;
}

export interface ComputedItemAvailability {
  menuItemId: number;
  is86ed: boolean;
  remainingCount: number | null;
  maxAvailable: number | null; // null = untracked / unlimited
  stockTrackingType: string;
  limitingIngredientName: string | null;
  requirements: StockRequirementLine[];
}

export interface StockShortageDetail {
  menuItemId?: number;
  menuItemName?: string;
  inventoryItemId?: number;
  inventoryItemName?: string;
  requested: number;
  available: number;
  unit: string;
  reason: string;
}

export interface PosModifierOptionDTO {
  id: number;
  name: string;
  priceAdjustment: number;
  linkedInventoryItemId: number | null;
  linkedQuantity: number;
  linkedUnit: string | null;
  isDefault: boolean;
}

export interface PosModifierGroupDTO {
  id: number;
  name: string;
  description: string | null;
  minSelections: number;
  maxSelections: number;
  isRequired: boolean;
  options: PosModifierOptionDTO[];
}

export interface ActiveRegisterResolution {
  isReady: boolean;
  drawerId: number | null;
  drawerName: string | null;
  drawerSessionId: number | null;
  cashierShiftId: number | null;
  reason?: string;
}

export interface PosSplashMenuItemDTO {
  id: number;
  name: string;
  category: string;
  description: string | null;
  price: number;
  imageUrl: string | null;
  imageHeroUrl: string | null;
  unitsSold30d: number;
  badge: 'TOP_SELLER' | 'FEATURED' | 'MENU_HIGHLIGHT';
  rank: number;
}

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

const scryptAsync = promisify(scryptCallback);

// Configurable POS PIN Security Policy (overridable via environment variables)
export const POS_PIN_SECURITY_POLICY = {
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

export type PosPinErrorCode =
  | 'INVALID_PIN'
  | 'ACCOUNT_LOCKED'
  | 'TERMINAL_LOCKED'
  | 'ACCESS_UNAVAILABLE';

export class PosPinAuthError extends Error {
  public readonly statusCode: number;
  public readonly code: PosPinErrorCode;
  public readonly attemptsRemaining?: number;
  public readonly lockedUntil?: string;
  public readonly retryAfterSeconds?: number;

  constructor(params: {
    message: string;
    statusCode: number;
    code: PosPinErrorCode;
    attemptsRemaining?: number;
    lockedUntil?: string;
    retryAfterSeconds?: number;
  }) {
    super(params.message);
    this.name = 'PosPinAuthError';
    this.statusCode = params.statusCode;
    this.code = params.code;
    this.attemptsRemaining = params.attemptsRemaining;
    this.lockedUntil = params.lockedUntil;
    this.retryAfterSeconds = params.retryAfterSeconds;
  }
}

/**
 * Memory-hard scrypt PIN hashing (N=16384, r=8, p=1) with 16-byte random salt.
 */
async function hashPosPinSecure(pin: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const derived = (await scryptAsync(pin, salt, 32)) as Buffer;
  return `scrypt$16384$8$1$${salt}$${derived.toString('hex')}`;
}

/**
 * Constant-time PIN verification supporting both scrypt hashes and legacy bcrypt hashes.
 */
async function verifyPosPinSecure(pin: string, storedHash: string): Promise<boolean> {
  if (storedHash.startsWith('scrypt$')) {
    const parts = storedHash.split('$');
    if (parts.length !== 6) return false;
    const salt = parts[4];
    const expectedHex = parts[5];
    const derived = (await scryptAsync(pin, salt, 32)) as Buffer;
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expectedBuf.length) return false;
    return timingSafeEqual(derived, expectedBuf);
  }

  // Legacy bcryptjs hash compatibility during 4-digit -> 6-digit migration
  if (
    storedHash.startsWith('$2a$') ||
    storedHash.startsWith('$2b$') ||
    storedHash.startsWith('$2y$')
  ) {
    return bcrypt.compare(pin, storedHash);
  }

  return false;
}

function isEligiblePosOperator(role: string, effectivePermissions: string[]): boolean {
  const normalizedRole = role.trim().toUpperCase();
  // Never expose or authenticate unrestricted admin accounts via ordinary POS PIN flow
  if (
    PRIVILEGED_ROLES_EXCLUDED_FROM_POS_PIN.has(normalizedRole) ||
    effectivePermissions.includes('*')
  ) {
    return false;
  }
  return (
    effectivePermissions.includes('pos.access') ||
    effectivePermissions.includes('pos.checkout')
  );
}

function computeProgressiveCooldownMinutes(lockoutCountAfterIncrement: number): number {
  const base = POS_PIN_SECURITY_POLICY.initialCooldownMinutes;
  const multiplier = Math.pow(2, Math.max(0, lockoutCountAfterIncrement - 1));
  return Math.min(POS_PIN_SECURITY_POLICY.maxCooldownMinutes, base * multiplier);
}

function formatCooldownMessage(remainingSeconds: number): string {
  const mins = Math.max(1, Math.ceil(remainingSeconds / 60));
  return `Too many failed attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`;
}

export const getPosTerminalContext = async (
  tenantId: number,
  userId: number,
  requestedBranchId?: number,
  authorizedBranchIds: number[] | null = null
) => {
  // 1. Fetch Authorized Tenant Branches (enforced via user_branch_memberships)
  const branchConditions = [eq(branches.tenantId, tenantId), eq(branches.isActive, true)];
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
    branchConditions.push(inArray(branches.id, authorizedBranchIds));
  }

  const accessibleBranches = await db
    .select({
      id: branches.id,
      name: branches.name,
      code: branches.code,
      address: branches.address,
      phone: branches.phone,
      kraPin: branches.kraPin,
      etimsBranchId: branches.etimsBranchId,
      etimsDeviceSerial: branches.etimsDeviceSerial,
      receiptFooter: branches.receiptFooter,
      isMainBranch: branches.isMainBranch,
    })
    .from(branches)
    .where(and(...branchConditions))
    .orderBy(desc(branches.isMainBranch), asc(branches.name));

  const activeBranch =
    accessibleBranches.find((b) => b.id === requestedBranchId) ||
    accessibleBranches[0] ||
    null;

  const branchCondition = activeBranch
    ? or(eq(cashDrawers.branchId, activeBranch.id), isNull(cashDrawers.branchId))
    : undefined;
  const shiftBranchCondition = activeBranch
    ? eq(cashierShifts.branchId, activeBranch.id)
    : undefined;
  const assignmentBranchCondition = activeBranch
    ? eq(cashierAssignments.branchId, activeBranch.id)
    : undefined;

  // 2. Parallel Fetch: Drawers, Open Drawer Sessions, User & Branch Shifts, Guardrails, Rewards, Availability, Stations, Catalog, Inventory, Recipes & Modifier Links
  const todayStr = new Date().toISOString().split('T')[0];

  const [
    branchDrawers,
    activeDrawerSessions,
    [userActiveShift],
    [branchActiveShift],
    [custodianAssignment],
    activeRewards,
    unavailableItems,
    allTenantKitchenStations,
    tenantCatalogRouting,
    tenantInventory,
    tenantRecipes,
    attachedModifierLinks,
  ] = await Promise.all([
    db
      .select({
        id: cashDrawers.id,
        drawerCode: cashDrawers.drawerCode,
        name: cashDrawers.name,
        status: cashDrawers.status,
        currentBalance: cashDrawers.currentBalance,
      })
      .from(cashDrawers)
      .where(and(eq(cashDrawers.tenantId, tenantId), branchCondition))
      .orderBy(asc(cashDrawers.drawerCode)),

    db
      .select({
        id: drawerSessions.id,
        drawerId: drawerSessions.drawerId,
        cashierId: drawerSessions.cashierId,
        status: drawerSessions.status,
        openingFloat: drawerSessions.openingFloat,
        expectedClosingBalance: drawerSessions.expectedClosingBalance,
        openedAt: drawerSessions.openedAt,
      })
      .from(drawerSessions)
      .where(
        and(
          eq(drawerSessions.tenantId, tenantId),
          sql`${drawerSessions.status} != 'CLOSED_RECONCILED'`
        )
      )
      .orderBy(desc(drawerSessions.openedAt)),

    db
      .select({
        id: cashierShifts.id,
        branchId: cashierShifts.branchId,
        cashierId: cashierShifts.cashierId,
        openingFloat: cashierShifts.openingFloat,
        expectedCash: cashierShifts.expectedCash,
        status: cashierShifts.status,
        openedAt: cashierShifts.openedAt,
      })
      .from(cashierShifts)
      .where(
        and(
          eq(cashierShifts.tenantId, tenantId),
          eq(cashierShifts.cashierId, userId),
          eq(cashierShifts.status, 'OPEN'),
          shiftBranchCondition
        )
      )
      .limit(1),

    db
      .select({
        id: cashierShifts.id,
        branchId: cashierShifts.branchId,
        cashierId: cashierShifts.cashierId,
        openingFloat: cashierShifts.openingFloat,
        expectedCash: cashierShifts.expectedCash,
        status: cashierShifts.status,
        openedAt: cashierShifts.openedAt,
      })
      .from(cashierShifts)
      .where(
        and(
          eq(cashierShifts.tenantId, tenantId),
          eq(cashierShifts.status, 'OPEN'),
          shiftBranchCondition
        )
      )
      .orderBy(desc(cashierShifts.openedAt))
      .limit(1),

    db
      .select({
        id: cashierAssignments.id,
        cashDrawerId: cashierAssignments.cashDrawerId,
        shiftType: cashierAssignments.shiftType,
        allocatedFloat: cashierAssignments.allocatedFloat,
        maxCashLimit: cashierAssignments.maxCashLimit,
        allowRefunds: cashierAssignments.allowRefunds,
        allowDrawerPop: cashierAssignments.allowDrawerPop,
        allowManualDiscount: cashierAssignments.allowManualDiscount,
        maxDiscountPercent: cashierAssignments.maxDiscountPercent,
      })
      .from(cashierAssignments)
      .where(
        and(
          eq(cashierAssignments.tenantId, tenantId),
          eq(cashierAssignments.userId, userId),
          eq(cashierAssignments.assignmentDate, todayStr),
          inArray(cashierAssignments.status, ['ASSIGNED', 'ACTIVE']),
          assignmentBranchCondition
        )
      )
      .limit(1),

    db
      .select({
        id: loyaltyRewardsCatalog.id,
        name: loyaltyRewardsCatalog.name,
        pointsCost: loyaltyRewardsCatalog.pointsCost,
        rewardType: loyaltyRewardsCatalog.rewardType,
        rewardValue: loyaltyRewardsCatalog.rewardValue,
        minTierId: loyaltyRewardsCatalog.minTierId,
      })
      .from(loyaltyRewardsCatalog)
      .where(
        and(eq(loyaltyRewardsCatalog.tenantId, tenantId), eq(loyaltyRewardsCatalog.isActive, true))
      )
      .orderBy(asc(loyaltyRewardsCatalog.pointsCost)),

    activeBranch
      ? db
          .select({
            menuItemId: menuItemAvailability.menuItemId,
            is86ed: menuItemAvailability.is86ed,
            remainingCount: menuItemAvailability.remainingCount,
          })
          .from(menuItemAvailability)
          .where(
            and(
              eq(menuItemAvailability.tenantId, tenantId),
              or(
                eq(menuItemAvailability.branchId, activeBranch.id),
                isNull(menuItemAvailability.branchId)
              )
            )
          )
      : Promise.resolve([]),

    db
      .select({
        id: kitchenStations.id,
        branchId: kitchenStations.branchId,
        name: kitchenStations.name,
        code: kitchenStations.code,
        stationType: kitchenStations.stationType,
        colorHex: kitchenStations.colorHex,
        targetPrepTimeMinutes: kitchenStations.targetPrepTimeMinutes,
        assignedCategories: kitchenStations.assignedCategories,
        backupStationId: kitchenStations.backupStationId,
        isActive: kitchenStations.isActive,
      })
      .from(kitchenStations)
      .where(eq(kitchenStations.tenantId, tenantId))
      .orderBy(asc(kitchenStations.name)),

    db
      .select({
        id: menuItems.id,
        name: menuItems.name,
        kitchenStation: menuItems.kitchenStation,
        stockTrackingType: menuItems.stockTrackingType,
        directInventoryItemId: menuItems.directInventoryItemId,
        categoryName: menuCategories.name,
      })
      .from(menuItems)
      .leftJoin(
        menuCategories,
        and(eq(menuItems.categoryId, menuCategories.id), eq(menuCategories.tenantId, tenantId))
      )
      .where(eq(menuItems.tenantId, tenantId)),

    db
      .select({
        id: inventoryItems.id,
        name: inventoryItems.name,
        unit: inventoryItems.unit,
        currentStock: inventoryItems.currentStock,
        allowNegativeStock: inventoryItems.allowNegativeStock,
        isActive: inventoryItems.isActive,
      })
      .from(inventoryItems)
      .where(eq(inventoryItems.tenantId, tenantId)),

    db
      .select({
        recipeId: recipes.id,
        menuItemId: recipes.menuItemId,
        yieldPortions: recipes.yieldPortions,
      })
      .from(recipes)
      .where(and(eq(recipes.tenantId, tenantId), eq(recipes.isActive, true))),

    db
      .select({
        menuItemId: menuItemModifierGroups.menuItemId,
        groupId: modifierGroups.id,
        groupName: modifierGroups.name,
        description: modifierGroups.description,
        minSelections: modifierGroups.minSelections,
        maxSelections: modifierGroups.maxSelections,
        isRequired: modifierGroups.isRequired,
        sortOrder: menuItemModifierGroups.sortOrder,
      })
      .from(menuItemModifierGroups)
      .innerJoin(
        modifierGroups,
        and(
          eq(menuItemModifierGroups.modifierGroupId, modifierGroups.id),
          eq(modifierGroups.tenantId, tenantId),
          eq(modifierGroups.isActive, true)
        )
      )
      .where(eq(menuItemModifierGroups.tenantId, tenantId))
      .orderBy(asc(menuItemModifierGroups.sortOrder), asc(modifierGroups.name)),
  ]);

  // Fetch recipe ingredients & active modifier options concurrently
  const recipeIds = tenantRecipes.map((r) => r.recipeId);
  const linkedGroupIds = Array.from(new Set(attachedModifierLinks.map((l) => l.groupId)));

  const [allRecipeIngredients, activeModifierOptions] = await Promise.all([
    recipeIds.length > 0
      ? db
          .select({
            recipeId: recipeIngredients.recipeId,
            inventoryItemId: recipeIngredients.inventoryItemId,
            quantity: recipeIngredients.quantity,
            unit: recipeIngredients.unit,
            wastagePercentage: recipeIngredients.wastagePercentage,
          })
          .from(recipeIngredients)
          .where(
            and(
              eq(recipeIngredients.tenantId, tenantId),
              inArray(recipeIngredients.recipeId, recipeIds)
            )
          )
      : Promise.resolve([]),

    linkedGroupIds.length > 0
      ? db
          .select({
            id: modifierOptions.id,
            modifierGroupId: modifierOptions.modifierGroupId,
            name: modifierOptions.name,
            priceAdjustment: modifierOptions.priceAdjustment,
            linkedInventoryItemId: modifierOptions.linkedInventoryItemId,
            linkedQuantity: modifierOptions.linkedQuantity,
            linkedUnit: modifierOptions.linkedUnit,
            isDefault: modifierOptions.isDefault,
          })
          .from(modifierOptions)
          .where(
            and(
              inArray(modifierOptions.modifierGroupId, linkedGroupIds),
              eq(modifierOptions.isAvailable, true)
            )
          )
          .orderBy(asc(modifierOptions.id))
      : Promise.resolve([]),
  ]);

  // Build itemModifierGroupsMap keyed by menuItemId
  const optionsByGroupId = new Map<number, PosModifierOptionDTO[]>();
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

  const itemModifierGroupsMap: Record<number, PosModifierGroupDTO[]> = {};
  for (const link of attachedModifierLinks) {
    const groupOptions = optionsByGroupId.get(link.groupId) ?? [];
    if (groupOptions.length === 0) continue;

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
  const invById = new Map(
    tenantInventory.map((inv) => [
      inv.id,
      {
        ...inv,
        stockNum: parseFloat(inv.currentStock) || 0,
      },
    ])
  );

  const manualAvailByMenuId = new Map(unavailableItems.map((u) => [u.menuItemId, u]));

  const recipeByMenuId = new Map(
    tenantRecipes.map((r) => [
      r.menuItemId,
      {
        recipeId: r.recipeId,
        yieldPortions: parseFloat(r.yieldPortions) || 1,
      },
    ])
  );

  const ingredientsByRecipeId = new Map<number, typeof allRecipeIngredients>();
  for (const ing of allRecipeIngredients) {
    const list = ingredientsByRecipeId.get(ing.recipeId) ?? [];
    list.push(ing);
    ingredientsByRecipeId.set(ing.recipeId, list);
  }

  // 3. Compute Authoritative Per-Item Stock Availability (Manual 86 + Direct Stock + Recipe BOM)
  const computedAvailability: ComputedItemAvailability[] = tenantCatalogRouting.map((item) => {
    const manualFlag = manualAvailByMenuId.get(item.id);
    const manual86 = manualFlag?.is86ed === true;
    const manualRemaining = manualFlag?.remainingCount ?? null;

    const requirements: StockRequirementLine[] = [];
    let inventoryLimit: number | null = null;
    let limitingIngredientName: string | null = null;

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
    } else if (
      item.stockTrackingType === 'RECIPE' ||
      item.stockTrackingType === 'COMPOSITE'
    ) {
      const rec = recipeByMenuId.get(item.id);
      if (rec) {
        const ings = ingredientsByRecipeId.get(rec.recipeId) ?? [];
        const yieldPortions = rec.yieldPortions > 0 ? rec.yieldPortions : 1;

        for (const ing of ings) {
          const inv = invById.get(ing.inventoryItemId);
          if (!inv) continue;

          const baseQty = parseFloat(ing.quantity) || 0;
          const wastagePct = parseFloat(ing.wastagePercentage) || 0;
          const requiredPerPortion = (baseQty * (1 + wastagePct / 100)) / yieldPortions;

          if (requiredPerPortion <= 0) continue;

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

    let maxAvailable: number | null = inventoryLimit;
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
  const effectiveStations =
    branchSpecificStations.length > 0 ? branchSpecificStations : allTenantKitchenStations;

  const stationById = new Map(allTenantKitchenStations.map((s) => [s.id, s]));
  const resolveFailoverStation = (stationObj: (typeof allTenantKitchenStations)[number]) => {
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
  const itemStationMap: Record<
    number,
    {
      stationName: string;
      stationCode: string | null;
      isFailover: boolean;
      originalStationName: string;
    }
  > = {};

  for (const item of tenantCatalogRouting) {
    const catName = (item.categoryName || '').trim().toLowerCase();
    const rawItemStation = (item.kitchenStation || '').trim();
    const rawItemStationLower = rawItemStation.toLowerCase();

    const matchedByCategory = effectiveStations.find((st) =>
      (st.assignedCategories || []).some((c) => {
        const cLow = c.trim().toLowerCase();
        return (
          cLow !== 'all' &&
          (cLow === catName || (rawItemStationLower !== '' && cLow === rawItemStationLower))
        );
      })
    );

    if (matchedByCategory) {
      itemStationMap[item.id] = resolveFailoverStation(matchedByCategory);
      continue;
    }

    const matchedByName = effectiveStations.find(
      (st) =>
        st.name.trim().toLowerCase() === rawItemStationLower ||
        st.code.trim().toLowerCase() === rawItemStationLower ||
        (st.stationType === 'BAR' &&
          (rawItemStationLower.includes('bar') || rawItemStationLower.includes('beverage')))
    );

    if (matchedByName) {
      itemStationMap[item.id] = resolveFailoverStation(matchedByName);
    } else {
      itemStationMap[item.id] = {
        stationName: rawItemStation || 'Main Kitchen',
        stationCode: null,
        isFailover: false,
        originalStationName: rawItemStation || 'Main Kitchen',
      };
    }
  }

  // 6. Map open drawer sessions & resolve branch-level active shift for shared waiter terminals
  const sessionByDrawerId = new Map<number, (typeof activeDrawerSessions)[number]>();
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

/**
 * Verifies that an active cash drawer session and open cashier shift exist
 * for the target branch/register before allowing a POS checkout to commit.
 * Supports shared waiter terminals operating under a supervisor/cashier's open float.
 */
export const verifyActiveRegisterForPosSale = async (
  tenantId: number,
  branchId: number | null,
  cashDrawerId?: number | null
): Promise<ActiveRegisterResolution> => {
  const drawerFilter = cashDrawerId
    ? eq(cashDrawers.id, cashDrawerId)
    : branchId
      ? or(eq(cashDrawers.branchId, branchId), isNull(cashDrawers.branchId))
      : undefined;

  const shiftBranchFilter = branchId ? eq(cashierShifts.branchId, branchId) : undefined;

  const [openDrawers, [openShift]] = await Promise.all([
    db
      .select({
        id: cashDrawers.id,
        name: cashDrawers.name,
        status: cashDrawers.status,
        sessionId: drawerSessions.id,
      })
      .from(cashDrawers)
      .leftJoin(
        drawerSessions,
        and(
          eq(drawerSessions.drawerId, cashDrawers.id),
          eq(drawerSessions.tenantId, tenantId),
          sql`${drawerSessions.status} != 'CLOSED_RECONCILED'`
        )
      )
      .where(and(eq(cashDrawers.tenantId, tenantId), eq(cashDrawers.status, 'OPEN'), drawerFilter))
      .orderBy(desc(drawerSessions.openedAt))
      .limit(1),

    db
      .select({
        id: cashierShifts.id,
      })
      .from(cashierShifts)
      .where(
        and(
          eq(cashierShifts.tenantId, tenantId),
          eq(cashierShifts.status, 'OPEN'),
          shiftBranchFilter
        )
      )
      .orderBy(desc(cashierShifts.openedAt))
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

/**
 * Authoritative live database stock validation for a POS order cart.
 * Aggregates shared raw materials across all cart lines and checks manual 86'd caps.
 */
export const validateOrderStockAvailability = async (
  tenantId: number,
  requestedItems: Array<{ menuItemId: number; quantity: number }>,
  branchId?: number
): Promise<{ valid: boolean; shortages: StockShortageDetail[] }> => {
  const uniqueMenuIds = Array.from(new Set(requestedItems.map((i) => i.menuItemId)));
  if (uniqueMenuIds.length === 0) {
    return { valid: true, shortages: [] };
  }

  const qtyByMenuItem = new Map<number, number>();
  for (const line of requestedItems) {
    qtyByMenuItem.set(
      line.menuItemId,
      (qtyByMenuItem.get(line.menuItemId) ?? 0) + line.quantity
    );
  }

  const [menuRows, availRows, recipeRows] = await Promise.all([
    db
      .select({
        id: menuItems.id,
        name: menuItems.name,
        stockTrackingType: menuItems.stockTrackingType,
        directInventoryItemId: menuItems.directInventoryItemId,
        isAvailable: menuItems.isAvailable,
      })
      .from(menuItems)
      .where(and(eq(menuItems.tenantId, tenantId), inArray(menuItems.id, uniqueMenuIds))),

    branchId
      ? db
          .select({
            menuItemId: menuItemAvailability.menuItemId,
            is86ed: menuItemAvailability.is86ed,
            remainingCount: menuItemAvailability.remainingCount,
          })
          .from(menuItemAvailability)
          .where(
            and(
              eq(menuItemAvailability.tenantId, tenantId),
              inArray(menuItemAvailability.menuItemId, uniqueMenuIds),
              or(
                eq(menuItemAvailability.branchId, branchId),
                isNull(menuItemAvailability.branchId)
              )
            )
          )
      : db
          .select({
            menuItemId: menuItemAvailability.menuItemId,
            is86ed: menuItemAvailability.is86ed,
            remainingCount: menuItemAvailability.remainingCount,
          })
          .from(menuItemAvailability)
          .where(
            and(
              eq(menuItemAvailability.tenantId, tenantId),
              inArray(menuItemAvailability.menuItemId, uniqueMenuIds)
            )
          ),

    db
      .select({
        recipeId: recipes.id,
        menuItemId: recipes.menuItemId,
        yieldPortions: recipes.yieldPortions,
      })
      .from(recipes)
      .where(
        and(
          eq(recipes.tenantId, tenantId),
          eq(recipes.isActive, true),
          inArray(recipes.menuItemId, uniqueMenuIds)
        )
      ),
  ]);

  const recipeIds = recipeRows.map((r) => r.recipeId);
  const ingredientRows =
    recipeIds.length > 0
      ? await db
          .select({
            recipeId: recipeIngredients.recipeId,
            inventoryItemId: recipeIngredients.inventoryItemId,
            quantity: recipeIngredients.quantity,
            unit: recipeIngredients.unit,
            wastagePercentage: recipeIngredients.wastagePercentage,
          })
          .from(recipeIngredients)
          .where(
            and(
              eq(recipeIngredients.tenantId, tenantId),
              inArray(recipeIngredients.recipeId, recipeIds)
            )
          )
      : [];

  const menuById = new Map(menuRows.map((m) => [m.id, m]));
  const availByMenuId = new Map(availRows.map((a) => [a.menuItemId, a]));
  const recipeByMenuId = new Map(recipeRows.map((r) => [r.menuItemId, r]));

  const shortages: StockShortageDetail[] = [];

  // 1. Check menu-level availability, 86'd status, and manual remainingCount caps
  const requiredInventoryIds = new Set<number>();
  const demandByInventoryId = new Map<number, number>();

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

    if (
      manualAvail?.remainingCount !== null &&
      manualAvail?.remainingCount !== undefined &&
      requestedQty > manualAvail.remainingCount
    ) {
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
      demandByInventoryId.set(
        item.directInventoryItemId,
        (demandByInventoryId.get(item.directInventoryItemId) ?? 0) + requestedQty
      );
    } else if (
      item.stockTrackingType === 'RECIPE' ||
      item.stockTrackingType === 'COMPOSITE'
    ) {
      const rec = recipeByMenuId.get(menuItemId);
      if (rec) {
        const yieldPortions = parseFloat(rec.yieldPortions) || 1;
        const ings = ingredientRows.filter((ing) => ing.recipeId === rec.recipeId);

        for (const ing of ings) {
          const baseQty = parseFloat(ing.quantity) || 0;
          const wastagePct = parseFloat(ing.wastagePercentage) || 0;
          const totalNeeded = (baseQty * (1 + wastagePct / 100) * requestedQty) / yieldPortions;
          if (totalNeeded <= 0) continue;

          requiredInventoryIds.add(ing.inventoryItemId);
          demandByInventoryId.set(
            ing.inventoryItemId,
            (demandByInventoryId.get(ing.inventoryItemId) ?? 0) + totalNeeded
          );
        }
      }
    }
  }

  // 2. Compare aggregated inventory demand against live stock balances
  if (requiredInventoryIds.size > 0) {
    const invRows = await db
      .select({
        id: inventoryItems.id,
        name: inventoryItems.name,
        unit: inventoryItems.unit,
        currentStock: inventoryItems.currentStock,
        allowNegativeStock: inventoryItems.allowNegativeStock,
      })
      .from(inventoryItems)
      .where(
        and(
          eq(inventoryItems.tenantId, tenantId),
          inArray(inventoryItems.id, Array.from(requiredInventoryIds))
        )
      );

    const invById = new Map(invRows.map((inv) => [inv.id, inv]));

    for (const [invId, totalRequired] of demandByInventoryId.entries()) {
      const inv = invById.get(invId);
      if (!inv) continue;
      if (inv.allowNegativeStock) continue;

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

/**
 * Atomic transactional inventory & availability depletion for committed POS orders.
 * Locks order, manual availability rows, and inventory rows with FOR UPDATE.
 */
export const deductOrderInventoryInTx = async (
  tx: DbTransaction,
  params: {
    tenantId: number;
    branchId: number | null;
    userId: number | null;
    orderId: number;
    orderNumber: string;
    items: Array<{ menuItemId: number; quantity: number }>;
  }
) => {
  const { tenantId, branchId, userId, orderId, orderNumber, items } = params;

  // 1. Guard against duplicate deduction on the same order
  const [orderRow] = await tx
    .select({ id: orders.id, inventoryDeducted: orders.inventoryDeducted })
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId)))
    .for('update');

  if (!orderRow || orderRow.inventoryDeducted) {
    return;
  }

  const uniqueMenuIds = Array.from(new Set(items.map((i) => i.menuItemId)));
  if (uniqueMenuIds.length === 0) return;

  const qtyByMenuItem = new Map<number, number>();
  for (const line of items) {
    qtyByMenuItem.set(
      line.menuItemId,
      (qtyByMenuItem.get(line.menuItemId) ?? 0) + line.quantity
    );
  }

  // 2. Load menu items, active recipes, and manual availability caps
  const [menuRows, availRows, recipeRows] = await Promise.all([
    tx
      .select({
        id: menuItems.id,
        name: menuItems.name,
        stockTrackingType: menuItems.stockTrackingType,
        directInventoryItemId: menuItems.directInventoryItemId,
      })
      .from(menuItems)
      .where(and(eq(menuItems.tenantId, tenantId), inArray(menuItems.id, uniqueMenuIds))),

    tx
      .select()
      .from(menuItemAvailability)
      .where(
        and(
          eq(menuItemAvailability.tenantId, tenantId),
          inArray(menuItemAvailability.menuItemId, uniqueMenuIds),
          branchId
            ? or(
                eq(menuItemAvailability.branchId, branchId),
                isNull(menuItemAvailability.branchId)
              )
            : isNull(menuItemAvailability.branchId)
        )
      )
      .for('update'),

    tx
      .select({
        recipeId: recipes.id,
        menuItemId: recipes.menuItemId,
        yieldPortions: recipes.yieldPortions,
      })
      .from(recipes)
      .where(
        and(
          eq(recipes.tenantId, tenantId),
          eq(recipes.isActive, true),
          inArray(recipes.menuItemId, uniqueMenuIds)
        )
      ),
  ]);

  const recipeIds = recipeRows.map((r) => r.recipeId);
  const ingredientRows =
    recipeIds.length > 0
      ? await tx
          .select({
            recipeId: recipeIngredients.recipeId,
            inventoryItemId: recipeIngredients.inventoryItemId,
            quantity: recipeIngredients.quantity,
            wastagePercentage: recipeIngredients.wastagePercentage,
          })
          .from(recipeIngredients)
          .where(
            and(
              eq(recipeIngredients.tenantId, tenantId),
              inArray(recipeIngredients.recipeId, recipeIds)
            )
          )
      : [];

  const menuById = new Map(menuRows.map((m) => [m.id, m]));
  const recipeByMenuId = new Map(recipeRows.map((r) => [r.menuItemId, r]));

  // 3. Decrement manual menu_item_availability remainingCount (if configured)
  for (const avail of availRows) {
    const soldQty = qtyByMenuItem.get(avail.menuItemId) ?? 0;
    if (soldQty <= 0) continue;

    if (avail.is86ed) {
      const itemName = menuById.get(avail.menuItemId)?.name ?? `Item #${avail.menuItemId}`;
      throw new Error(`${itemName} is out of stock (86'd).`);
    }

    if (avail.remainingCount !== null) {
      if (soldQty > avail.remainingCount) {
        const itemName = menuById.get(avail.menuItemId)?.name ?? `Item #${avail.menuItemId}`;
        throw new Error(
          `Insufficient portions for ${itemName}: only ${avail.remainingCount} remaining.`
        );
      }

      const nextRemaining = Math.max(0, Math.floor(avail.remainingCount - soldQty));
      await tx
        .update(menuItemAvailability)
        .set({
          remainingCount: nextRemaining,
          is86ed: nextRemaining <= 0,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(menuItemAvailability.id, avail.id),
            eq(menuItemAvailability.tenantId, tenantId)
          )
        );
    }
  }

  // 4. Aggregate total raw material / stocked product consumption across the order
  const demandByInventoryId = new Map<number, number>();

  for (const [menuItemId, soldQty] of qtyByMenuItem.entries()) {
    const item = menuById.get(menuItemId);
    if (!item) continue;

    if (item.stockTrackingType === 'STOCKED_PRODUCT' && item.directInventoryItemId) {
      demandByInventoryId.set(
        item.directInventoryItemId,
        (demandByInventoryId.get(item.directInventoryItemId) ?? 0) + soldQty
      );
    } else if (
      item.stockTrackingType === 'RECIPE' ||
      item.stockTrackingType === 'COMPOSITE'
    ) {
      const rec = recipeByMenuId.get(menuItemId);
      if (!rec) continue;

      const yieldPortions = parseFloat(rec.yieldPortions) || 1;
      const ings = ingredientRows.filter((ing) => ing.recipeId === rec.recipeId);

      for (const ing of ings) {
        const baseQty = parseFloat(ing.quantity) || 0;
        const wastagePct = parseFloat(ing.wastagePercentage) || 0;
        const totalNeeded = (baseQty * (1 + wastagePct / 100) * soldQty) / yieldPortions;
        if (totalNeeded <= 0) continue;

        demandByInventoryId.set(
          ing.inventoryItemId,
          (demandByInventoryId.get(ing.inventoryItemId) ?? 0) + totalNeeded
        );
      }
    }
  }

  // 5. Lock inventory rows, deduct balances, and post POS_RECIPE_DEPLETION movements
  if (demandByInventoryId.size > 0) {
    const invIds = Array.from(demandByInventoryId.keys());
    const lockedInvRows = await tx
      .select()
      .from(inventoryItems)
      .where(and(eq(inventoryItems.tenantId, tenantId), inArray(inventoryItems.id, invIds)))
      .for('update');

    const invById = new Map(lockedInvRows.map((inv) => [inv.id, inv]));

    for (const [invId, totalNeeded] of demandByInventoryId.entries()) {
      const inv = invById.get(invId);
      if (!inv) continue;

      const currentStock = parseFloat(inv.currentStock) || 0;
      const newStock = currentStock - totalNeeded;

      if (newStock < -0.00001 && !inv.allowNegativeStock) {
        throw new Error(
          `Insufficient stock for ${inv.name}: required ${totalNeeded.toFixed(2)} ${inv.unit}, available ${Math.max(0, currentStock).toFixed(2)} ${inv.unit}.`
        );
      }

      const finalBalance = inv.allowNegativeStock ? newStock : Math.max(0, newStock);
      const unitCost = parseFloat(inv.costPrice) || 0;

      await tx
        .update(inventoryItems)
        .set({
          currentStock: finalBalance.toFixed(4),
          updatedAt: new Date(),
        })
        .where(and(eq(inventoryItems.id, inv.id), eq(inventoryItems.tenantId, tenantId)));

      await tx.insert(stockMovements).values({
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
    .update(orders)
    .set({ inventoryDeducted: true, updatedAt: new Date() })
    .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId)));
};

export const searchPosCustomersWithLoyalty = async (tenantId: number, search: string) => {
  const rows = await db
    .select({
      id: customers.id,
      name: customers.name,
      phone: customers.phone,
      email: customers.email,
      kraPin: customers.kraPin,
      companyName: customers.companyName,
      customerType: customers.customerType,
      totalSpent: customers.totalSpent,
      ordersCount: customers.ordersCount,
      currentPoints: sql<number>`coalesce(${customerLoyaltyProfiles.currentPoints}, ${customers.loyaltyPoints}, 0)`,
      tierId: customerLoyaltyProfiles.tierId,
      tierName: loyaltyTiers.name,
      earningMultiplier: loyaltyTiers.earningMultiplier,
    })
    .from(customers)
    .leftJoin(customerLoyaltyProfiles, eq(customers.id, customerLoyaltyProfiles.customerId))
    .leftJoin(loyaltyTiers, eq(customerLoyaltyProfiles.tierId, loyaltyTiers.id))
    .where(
      and(
        eq(customers.tenantId, tenantId),
        eq(customers.isActive, true),
        or(
          ilike(customers.name, `%${search}%`),
          ilike(customers.phone, `%${search}%`),
          ilike(customers.kraPin, `%${search}%`)
        )
      )
    )
    .orderBy(desc(customers.totalSpent))
    .limit(10);

  return rows.map((r) => ({
    ...r,
    totalSpent: Number(r.totalSpent),
    currentPoints: Number(r.currentPoints),
    tierName: r.tierName || 'Base Member',
    earningMultiplier: r.earningMultiplier ? Number(r.earningMultiplier) : 1.0,
  }));
};

export const validatePosPromoCode = async (
  tenantId: number,
  code: string,
  subtotalKes: number
) => {
  const [promo] = await db
    .select()
    .from(promotionalDiscounts)
    .where(
      and(
        eq(promotionalDiscounts.tenantId, tenantId),
        ilike(promotionalDiscounts.code, code.trim()),
        eq(promotionalDiscounts.isActive, true)
      )
    )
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
  } else {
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

/**
 * Synchronizes manual `menu_item_availability.remaining_count` (and `is_86ed`)
 * after an order is committed, and triggers inventory depletion only if
 * `orderRepo.createOrderRecord` has not already posted stock movements for this order.
 */
export const syncPostOrderStockAndAvailability = async (params: {
  tenantId: number;
  branchId: number | null;
  userId: number | null;
  orderId: number;
  orderNumber: string;
  items: Array<{ menuItemId: number; quantity: number }>;
}) => {
  const { tenantId, branchId, userId, orderId, orderNumber, items } = params;
  const uniqueMenuIds = Array.from(new Set(items.map((i) => i.menuItemId)));
  if (uniqueMenuIds.length === 0) return;

  const qtyByMenuItem = new Map<number, number>();
  for (const line of items) {
    qtyByMenuItem.set(
      line.menuItemId,
      (qtyByMenuItem.get(line.menuItemId) ?? 0) + line.quantity
    );
  }

  await db.transaction(async (tx) => {
    const [orderRow] = await tx
      .select({ id: orders.id, inventoryDeducted: orders.inventoryDeducted })
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId)))
      .for('update');

    if (!orderRow) return;

    const existingMovements = await tx
      .select({ id: stockMovements.id })
      .from(stockMovements)
      .where(and(eq(stockMovements.tenantId, tenantId), eq(stockMovements.orderId, orderId)))
      .limit(1);

    const inventoryAlreadyDeducted =
      orderRow.inventoryDeducted || existingMovements.length > 0;

    if (!inventoryAlreadyDeducted) {
      await deductOrderInventoryInTx(tx, {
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
      .from(menuItemAvailability)
      .where(
        and(
          eq(menuItemAvailability.tenantId, tenantId),
          inArray(menuItemAvailability.menuItemId, uniqueMenuIds),
          branchId
            ? or(
                eq(menuItemAvailability.branchId, branchId),
                isNull(menuItemAvailability.branchId)
              )
            : undefined
        )
      )
      .for('update');

    for (const avail of availRows) {
      const soldQty = qtyByMenuItem.get(avail.menuItemId) ?? 0;
      if (soldQty <= 0 || avail.remainingCount === null) continue;

      const nextRemaining = Math.max(0, Math.floor(avail.remainingCount - soldQty));
      await tx
        .update(menuItemAvailability)
        .set({
          remainingCount: nextRemaining,
          is86ed: nextRemaining <= 0,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(menuItemAvailability.id, avail.id),
            eq(menuItemAvailability.tenantId, tenantId)
          )
        );
    }

    if (!orderRow.inventoryDeducted) {
      await tx
        .update(orders)
        .set({ inventoryDeducted: true, updatedAt: new Date() })
        .where(and(eq(orders.id, orderId), eq(orders.tenantId, tenantId)));
    }
  });
};

/**
 * Lists active non-privileged staff explicitly authorized for POS operations
 * at the selected branch who have a POS PIN configured.
 * Excludes SUPER_ADMIN / ADMIN / wildcard roles. Never returns passwordHash or pinHash.
 */
export const listBranchKioskOperators = async (tenantId: number, branchId: number) => {
  const memberSubquery = db
    .select({ userId: userBranchMemberships.userId })
    .from(userBranchMemberships)
    .where(
      and(
        eq(userBranchMemberships.tenantId, tenantId),
        eq(userBranchMemberships.branchId, branchId),
        eq(userBranchMemberships.isActive, true)
      )
    );

  const candidateRows = await db
    .select({
      id: users.id,
      firstName: users.firstName,
      lastName: users.lastName,
      role: users.role,
      defaultBranchId: users.defaultBranchId,
    })
    .from(users)
    .where(
      and(
        eq(users.tenantId, tenantId),
        eq(users.isActive, true),
        isNotNull(users.pinHash),
        or(eq(users.defaultBranchId, branchId), inArray(users.id, memberSubquery))
      )
    )
    .orderBy(asc(users.firstName), asc(users.lastName));

  const eligibleOperators: Array<{
    id: number;
    firstName: string;
    lastName: string;
    fullName: string;
    role: string;
  }> = [];

  for (const u of candidateRows) {
    if (PRIVILEGED_ROLES_EXCLUDED_FROM_POS_PIN.has(u.role.trim().toUpperCase())) {
      continue;
    }
    const perms = await getEffectiveUserPermissions(tenantId, u.id, u.role, branchId);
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

/**
 * Strict, server-enforced POS PIN authentication against an explicitly selected staff profile.
 * - Rejects missing userId (no PIN-only auto-identification).
 * - Enforces DB-persisted 3-attempt user lockout + terminal-level rate limiting.
 * - Rejects inactive, cross-branch, and unrestricted administrator accounts.
 * - Writes comprehensive, PIN-free security audit logs.
 */
export const authenticatePosPinSwitch = async (params: {
  tenantId: number;
  branchId: number;
  targetUserId: number;
  pin: string;
  previousUserId: number;
  terminalId?: string | null;
  ipAddress?: string | null;
  requestId?: string | null;
}) => {
  const {
    tenantId,
    branchId,
    targetUserId,
    pin,
    previousUserId,
    ipAddress,
    requestId,
  } = params;
  const normalizedTerminalId = (params.terminalId || ipAddress || 'DEFAULT').slice(0, 100);
  const now = new Date();

  const recordTerminalFailure = async () => {
    await db.transaction(async (tx) => {
      const [termRow] = await tx
        .select()
        .from(posPinLockouts)
        .where(
          and(
            eq(posPinLockouts.tenantId, tenantId),
            eq(posPinLockouts.branchId, branchId),
            eq(posPinLockouts.scopeType, 'TERMINAL_BRANCH'),
            eq(posPinLockouts.terminalId, normalizedTerminalId)
          )
        )
        .for('update')
        .limit(1);

      const nextFailures = (termRow?.consecutiveFailures ?? 0) + 1;
      const reachedLimit = nextFailures >= POS_PIN_SECURITY_POLICY.terminalMaxFailures;
      const nextLockoutCount = reachedLimit
        ? (termRow?.lockoutCount ?? 0) + 1
        : termRow?.lockoutCount ?? 0;
      const lockedUntil = reachedLimit
        ? new Date(now.getTime() + POS_PIN_SECURITY_POLICY.terminalCooldownMinutes * 60 * 1000)
        : null;

      if (termRow) {
        await tx
          .update(posPinLockouts)
          .set({
            consecutiveFailures: reachedLimit ? 0 : nextFailures,
            lockoutCount: nextLockoutCount,
            lockedUntil,
            lastFailedAt: now,
            updatedAt: now,
          })
          .where(eq(posPinLockouts.id, termRow.id));
      } else {
        await tx.insert(posPinLockouts).values({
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
        await tx.insert(auditLogs).values({
          tenantId,
          branchId,
          userId: previousUserId,
          action: 'POS_TERMINAL_LOCKED',
          module: 'AUTH',
          entityType: 'pos_pin_lockouts',
          entityId: normalizedTerminalId,
          reason: `POS terminal temporarily blocked after ${POS_PIN_SECURITY_POLICY.terminalMaxFailures} consecutive failed PIN attempts across profiles`,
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
  const [terminalLock] = await db
    .select()
    .from(posPinLockouts)
    .where(
      and(
        eq(posPinLockouts.tenantId, tenantId),
        eq(posPinLockouts.branchId, branchId),
        eq(posPinLockouts.scopeType, 'TERMINAL_BRANCH'),
        eq(posPinLockouts.terminalId, normalizedTerminalId)
      )
    )
    .limit(1);

  if (terminalLock?.lockedUntil) {
    if (terminalLock.lockedUntil > now) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((terminalLock.lockedUntil.getTime() - now.getTime()) / 1000)
      );
      throw new PosPinAuthError({
        message: formatCooldownMessage(retryAfterSeconds),
        statusCode: 429,
        code: 'TERMINAL_LOCKED',
        attemptsRemaining: 0,
        lockedUntil: terminalLock.lockedUntil.toISOString(),
        retryAfterSeconds,
      });
    } else {
      await db
        .update(posPinLockouts)
        .set({ lockedUntil: null, consecutiveFailures: 0, updatedAt: now })
        .where(eq(posPinLockouts.id, terminalLock.id));

      await db.insert(auditLogs).values({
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
  const [targetUser] = await db
    .select({
      id: users.id,
      tenantId: users.tenantId,
      firstName: users.firstName,
      lastName: users.lastName,
      email: users.email,
      role: users.role,
      isActive: users.isActive,
      defaultBranchId: users.defaultBranchId,
      pinHash: users.pinHash,
    })
    .from(users)
    .where(and(eq(users.id, targetUserId), eq(users.tenantId, tenantId)))
    .limit(1);

  if (!targetUser || !targetUser.isActive || !targetUser.pinHash) {
    await recordTerminalFailure();
    await db.insert(auditLogs).values({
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
  const allowedBranches = await getUserAuthorizedBranches(
    tenantId,
    targetUser.id,
    targetUser.role
  );
  const hasBranchAccess =
    allowedBranches === 'ALL' || allowedBranches.includes(branchId);

  const effectivePermissions = await getEffectiveUserPermissions(
    tenantId,
    targetUser.id,
    targetUser.role,
    branchId
  );

  if (!hasBranchAccess) {
    await recordTerminalFailure();
    await db.insert(auditLogs).values({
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
    await db.insert(auditLogs).values({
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
  const [userLock] = await db
    .select()
    .from(posPinLockouts)
    .where(
      and(
        eq(posPinLockouts.tenantId, tenantId),
        eq(posPinLockouts.branchId, branchId),
        eq(posPinLockouts.scopeType, 'USER_BRANCH'),
        eq(posPinLockouts.userId, targetUser.id)
      )
    )
    .limit(1);

  if (userLock?.lockedUntil) {
    if (userLock.lockedUntil > now) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((userLock.lockedUntil.getTime() - now.getTime()) / 1000)
      );
      throw new PosPinAuthError({
        message: formatCooldownMessage(retryAfterSeconds),
        statusCode: 429,
        code: 'ACCOUNT_LOCKED',
        attemptsRemaining: 0,
        lockedUntil: userLock.lockedUntil.toISOString(),
        retryAfterSeconds,
      });
    } else {
      await db
        .update(posPinLockouts)
        .set({ lockedUntil: null, consecutiveFailures: 0, updatedAt: now })
        .where(eq(posPinLockouts.id, userLock.id));

      await db.insert(auditLogs).values({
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
    const failureOutcome = await db.transaction(async (tx) => {
      const [lockedUserRow] = await tx
        .select()
        .from(posPinLockouts)
        .where(
          and(
            eq(posPinLockouts.tenantId, tenantId),
            eq(posPinLockouts.branchId, branchId),
            eq(posPinLockouts.scopeType, 'USER_BRANCH'),
            eq(posPinLockouts.userId, targetUser.id)
          )
        )
        .for('update')
        .limit(1);

      const nextFailures = (lockedUserRow?.consecutiveFailures ?? 0) + 1;
      const maxAttempts = POS_PIN_SECURITY_POLICY.maxConsecutiveFailures;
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
          .update(posPinLockouts)
          .set({
            terminalId: normalizedTerminalId,
            consecutiveFailures: nextFailures,
            lockoutCount: nextLockoutCount,
            lockedUntil,
            lastFailedAt: now,
            updatedAt: now,
          })
          .where(eq(posPinLockouts.id, lockedUserRow.id));
      } else {
        await tx.insert(posPinLockouts).values({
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

      await tx.insert(auditLogs).values({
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

    const message =
      failureOutcome.attemptsRemaining === 1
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
  const token = jwt.sign(
    {
      userId: targetUser.id,
      tenantId: targetUser.tenantId,
      role: targetUser.role,
      email: targetUser.email,
      defaultBranchId: branchId,
    },
    secret,
    { expiresIn: '12h' }
  );

  await Promise.all([
    db
      .update(posPinLockouts)
      .set({
        consecutiveFailures: 0,
        lockoutCount: 0,
        lockedUntil: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(posPinLockouts.tenantId, tenantId),
          eq(posPinLockouts.branchId, branchId),
          eq(posPinLockouts.scopeType, 'USER_BRANCH'),
          eq(posPinLockouts.userId, targetUser.id)
        )
      ),
    db
      .update(posPinLockouts)
      .set({
        consecutiveFailures: 0,
        lockedUntil: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(posPinLockouts.tenantId, tenantId),
          eq(posPinLockouts.branchId, branchId),
          eq(posPinLockouts.scopeType, 'TERMINAL_BRANCH'),
          eq(posPinLockouts.terminalId, normalizedTerminalId)
        )
      ),
    db
      .update(users)
      .set({ lastLoginAt: now, updatedAt: now })
      .where(and(eq(users.id, targetUser.id), eq(users.tenantId, tenantId))),
    db.insert(auditLogs).values({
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

/**
 * Supervisor-assisted unlock for a locked staff account or POS terminal.
 */
export const unlockPosPinLockout = async (params: {
  tenantId: number;
  branchId: number;
  supervisorUserId: number;
  targetUserId?: number;
  terminalId?: string;
  reason: string;
  ipAddress?: string | null;
}) => {
  const { tenantId, branchId, supervisorUserId, targetUserId, terminalId, reason, ipAddress } =
    params;
  const now = new Date();

  return await db.transaction(async (tx) => {
    if (targetUserId) {
      await tx
        .update(posPinLockouts)
        .set({
          consecutiveFailures: 0,
          lockoutCount: 0,
          lockedUntil: null,
          lastUnlockedByUserId: supervisorUserId,
          lastUnlockedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(posPinLockouts.tenantId, tenantId),
            eq(posPinLockouts.branchId, branchId),
            eq(posPinLockouts.scopeType, 'USER_BRANCH'),
            eq(posPinLockouts.userId, targetUserId)
          )
        );
    }

    if (terminalId) {
      await tx
        .update(posPinLockouts)
        .set({
          consecutiveFailures: 0,
          lockoutCount: 0,
          lockedUntil: null,
          lastUnlockedByUserId: supervisorUserId,
          lastUnlockedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(posPinLockouts.tenantId, tenantId),
            eq(posPinLockouts.branchId, branchId),
            eq(posPinLockouts.scopeType, 'TERMINAL_BRANCH'),
            eq(posPinLockouts.terminalId, terminalId)
          )
        );
    }

    await tx.insert(auditLogs).values({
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

/**
 * Assigns or resets a 6-digit POS PIN using memory-hard scrypt hashing
 * and clears any active PIN lockout for that employee.
 */
export const assignStaffPosPinTransaction = async (params: {
  tenantId: number;
  targetUserId: number;
  pin: string;
  actorUserId: number;
  ipAddress?: string | null;
}) => {
  const { tenantId, targetUserId, pin, actorUserId, ipAddress } = params;

  return await db.transaction(async (tx) => {
    const [target] = await tx
      .select({
        id: users.id,
        firstName: users.firstName,
        lastName: users.lastName,
        defaultBranchId: users.defaultBranchId,
        isActive: users.isActive,
      })
      .from(users)
      .where(and(eq(users.id, targetUserId), eq(users.tenantId, tenantId)))
      .limit(1);

    if (!target || !target.isActive) {
      throw new Error('Staff member not found or inactive.');
    }

    const pinHash = await hashPosPinSecure(pin);
    const now = new Date();

    await tx
      .update(users)
      .set({ pinHash, updatedAt: now })
      .where(and(eq(users.id, targetUserId), eq(users.tenantId, tenantId)));

    // Reset any stale lockout state when an administrator resets the employee's PIN
    await tx
      .update(posPinLockouts)
      .set({
        consecutiveFailures: 0,
        lockoutCount: 0,
        lockedUntil: null,
        lastUnlockedByUserId: actorUserId,
        lastUnlockedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(posPinLockouts.tenantId, tenantId),
          eq(posPinLockouts.scopeType, 'USER_BRANCH'),
          eq(posPinLockouts.userId, targetUserId)
        )
      );

    await tx.insert(auditLogs).values({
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

/**
 * Resolves the POS Idle Splash / Lock Screen configuration and up to 5 live,
 * available, non-86'd menu items (Top 5 Sold, Custom Curated, or Hybrid).
 * Zero synthetic data or auto-seeding on SELECT.
 */
export const getPosSplashDisplayData = async (
  tenantId: number,
  branchId?: number | null
) => {
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

  const settingsRows = await db
    .select()
    .from(posDisplaySettings)
    .where(
      and(
        eq(posDisplaySettings.tenantId, tenantId),
        branchId
          ? or(eq(posDisplaySettings.branchId, branchId), isNull(posDisplaySettings.branchId))
          : isNull(posDisplaySettings.branchId)
      )
    );

  // Prefer branch-specific configuration over tenant-wide default
  const resolvedSetting =
    (branchId ? settingsRows.find((s) => s.branchId === branchId) : undefined) ??
    settingsRows.find((s) => s.branchId === null) ??
    null;

  const settings = {
    branchId: resolvedSetting?.branchId ?? branchId ?? null,
    displayMode: (resolvedSetting?.displayMode ?? 'TOP_SELLERS') as
      | 'TOP_SELLERS'
      | 'CUSTOM_CURATED'
      | 'HYBRID',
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
    db
      .select({
        id: menuItems.id,
        name: menuItems.name,
        description: menuItems.description,
        price: menuItems.price,
        imageUrl: menuItems.imageUrl,
        categoryName: menuCategories.name,
      })
      .from(menuItems)
      .innerJoin(
        menuCategories,
        and(eq(menuItems.categoryId, menuCategories.id), eq(menuCategories.tenantId, tenantId))
      )
      .where(
        and(
          eq(menuItems.tenantId, tenantId),
          eq(menuItems.isAvailable, true),
          eq(menuCategories.isActive, true),
          branchId
            ? or(eq(menuItems.branchId, branchId), isNull(menuItems.branchId))
            : undefined
        )
      )
      .orderBy(asc(menuItems.name)),

    db
      .select({
        menuItemId: menuItemAvailability.menuItemId,
        is86ed: menuItemAvailability.is86ed,
        remainingCount: menuItemAvailability.remainingCount,
      })
      .from(menuItemAvailability)
      .where(
        and(
          eq(menuItemAvailability.tenantId, tenantId),
          branchId
            ? or(
                eq(menuItemAvailability.branchId, branchId),
                isNull(menuItemAvailability.branchId)
              )
            : isNull(menuItemAvailability.branchId)
        )
      ),

    db
      .select({
        menuItemId: orderItems.menuItemId,
        unitsSold: sql<number>`COALESCE(SUM(CAST(${orderItems.quantity} AS NUMERIC)), 0)::int`,
        grossRevenue: sql<number>`COALESCE(SUM(CAST(${orderItems.totalPrice} AS NUMERIC)), 0)::numeric`,
      })
      .from(orderItems)
      .innerJoin(orders, eq(orderItems.orderId, orders.id))
      .where(
        and(
          eq(orders.tenantId, tenantId),
          sql`UPPER(${orders.status}) != 'CANCELLED'`,
          sql`UPPER(${orders.paymentStatus}) != 'REFUNDED'`,
          gte(orders.createdAt, thirtyDaysAgo),
          branchId ? eq(orders.branchId, branchId) : undefined
        )
      )
      .groupBy(orderItems.menuItemId)
      .orderBy(desc(sql`COALESCE(SUM(CAST(${orderItems.totalPrice} AS NUMERIC)), 0)`))
      .limit(20),
  ]);

  const blockedIds = new Set<number>();
  for (const row of unavailableRows) {
    if (row.is86ed || (row.remainingCount !== null && row.remainingCount <= 0)) {
      blockedIds.add(row.menuItemId);
    }
  }

  const liveMenuById = new Map(
    availableMenuRows
      .filter((m) => !blockedIds.has(m.id))
      .map((m) => [m.id, m])
  );

  const unitsSoldById = new Map<number, number>(
    salesRankRows.map((r) => [r.menuItemId, Number(r.unitsSold || 0)])
  );

  const toDto = (
    item: (typeof availableMenuRows)[number],
    badge: PosSplashMenuItemDTO['badge'],
    rank: number
  ): PosSplashMenuItemDTO => ({
    id: item.id,
    name: item.name,
    category: item.categoryName,
    description: item.description,
    price: Number(item.price) || 0,
    imageUrl: item.imageUrl,
    imageHeroUrl: buildOptimizedCloudinaryUrl(item.imageUrl, 1200, 900),
    unitsSold30d: unitsSoldById.get(item.id) ?? 0,
    badge,
    rank,
  });

  const selected: PosSplashMenuItemDTO[] = [];
  const addedIds = new Set<number>();
  const MAX_SLIDES = 5;

  // 1. Add Manager-Curated Items first for CUSTOM_CURATED or HYBRID
  if (settings.displayMode === 'CUSTOM_CURATED' || settings.displayMode === 'HYBRID') {
    for (const id of settings.curatedMenuItemIds) {
      if (selected.length >= MAX_SLIDES) break;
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
      if (selected.length >= MAX_SLIDES) break;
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
      if (selected.length >= MAX_SLIDES) break;
      addedIds.add(item.id);
      selected.push(toDto(item, 'MENU_HIGHLIGHT', selected.length + 1));
    }
  }

  return {
    settings,
    items: selected,
  };
};

/**
 * Upserts tenant-wide or branch-specific POS Idle Splash / Lock Screen configuration.
 * Validates tenant ownership of all curated menu item IDs and writes an audit log.
 */
export const upsertPosDisplaySettingsRecord = async (
  tenantId: number,
  actorUserId: number,
  input: UpsertPosDisplaySettingsInput
) => {
  return await db.transaction(async (tx) => {
    const targetBranchId = input.branchId ?? null;
    const uniqueCuratedIds = Array.from(new Set(input.curatedMenuItemIds || []));

    if (uniqueCuratedIds.length > 0) {
      const validItems = await tx
        .select({ id: menuItems.id })
        .from(menuItems)
        .where(
          and(eq(menuItems.tenantId, tenantId), inArray(menuItems.id, uniqueCuratedIds))
        );

      if (validItems.length !== uniqueCuratedIds.length) {
        throw new Error(
          'One or more selected featured menu items do not belong to this workspace.'
        );
      }
    }

    const [existing] = await tx
      .select()
      .from(posDisplaySettings)
      .where(
        and(
          eq(posDisplaySettings.tenantId, tenantId),
          targetBranchId !== null
            ? eq(posDisplaySettings.branchId, targetBranchId)
            : isNull(posDisplaySettings.branchId)
        )
      )
      .limit(1);

    let saved;
    if (existing) {
      const [updated] = await tx
        .update(posDisplaySettings)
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
        .where(eq(posDisplaySettings.id, existing.id))
        .returning();
      saved = updated;
    } else {
      const [created] = await tx
        .insert(posDisplaySettings)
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

    await tx.insert(auditLogs).values({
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