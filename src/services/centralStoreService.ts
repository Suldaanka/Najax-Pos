import { AuditAction, NotificationType, Prisma, StoreMovementType } from '@prisma/client';
import Decimal from 'decimal.js';
import { quantityToBase, resolveProductUnit, validateQuantity } from '@najax/shared/unit-policy';
import { applyStockMovement } from './stockMovement';

export class CentralStoreError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'CentralStoreError';
    this.status = status;
  }
}

export interface StoreActor {
  id: string;
  activeBusinessId: string;
  role: string;
  memberBranchId?: string | null;
}

export interface EffectiveStorePermissions {
  isAdmin: boolean;
  isStoreManager: boolean;
  isStorekeeper: boolean;
  isBranchManager: boolean;
  canViewWarehouse: boolean;
  canReceiveStock: boolean;
  canApproveRequests: boolean;
  canDispatch: boolean;
  canAdjustStock: boolean;
  canManageUsers: boolean;
  canRequestStock: boolean;
  canReceiveBranch: boolean;
  canViewReports: boolean;
  assignedBranchId: string | null;
}

const ADMIN_ROLES = new Set(['OWNER', 'PLATFORM_ADMIN', 'MANAGER']);

function parsePositiveDecimal(value: unknown, label: string): Decimal {
  const d = new Decimal(value === undefined || value === null || value === '' ? 'NaN' : String(value));
  if (!d.isFinite() || d.lte(0)) {
    throw new CentralStoreError(`${label} must be greater than zero`);
  }
  return d;
}

function parseNonNegativeDecimal(value: unknown, label: string): Decimal {
  const d = new Decimal(value === undefined || value === null || value === '' ? '0' : String(value));
  if (!d.isFinite() || d.lt(0)) {
    throw new CentralStoreError(`${label} cannot be negative`);
  }
  return d;
}

function makeDocNumber(prefix: string): string {
  const year = new Date().getFullYear();
  const suffix = `${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 5)}`.toUpperCase();
  return `${prefix}-${year}-${suffix}`;
}

/** Ensure every business has ONE Central Store (Main Warehouse). */
export async function ensureCentralStore(tx: Prisma.TransactionClient, businessId: string) {
  const existing = await tx.centralStore.findUnique({ where: { businessId } });
  if (existing) return existing;
  return tx.centralStore.create({
    data: {
      businessId,
      name: 'Main Warehouse',
      code: 'WH-01',
      allowNegativeStock: false,
      isActive: true,
    },
  });
}

/** Resolve combined Business Role + CentralStoreUser permissions on the server. */
export async function resolveStoreActorPermissions(
  tx: Prisma.TransactionClient,
  storeId: string,
  actor: StoreActor,
): Promise<EffectiveStorePermissions> {
  const role = String(actor.role || '').toUpperCase();
  const isAdmin = ADMIN_ROLES.has(role);
  const storeUser = await tx.centralStoreUser.findUnique({
    where: { storeId_userId: { storeId, userId: actor.id } },
  });
  const activeStoreUser = storeUser && storeUser.isActive ? storeUser : null;

  const isStoreManager = isAdmin || role === 'STORE_MANAGER' || activeStoreUser?.role === 'STORE_MANAGER';
  const isStorekeeper = role === 'STOREKEEPER' || activeStoreUser?.role === 'STOREKEEPER';
  const isBranchManager = role === 'BRANCH_MANAGER' || role === 'INVENTORY_MANAGER';

  return {
    isAdmin,
    isStoreManager,
    isStorekeeper,
    isBranchManager,
    canViewWarehouse: isAdmin || isStoreManager || isStorekeeper,
    canReceiveStock: isAdmin || isStoreManager || Boolean(activeStoreUser?.canReceiveStock) || role === 'STOREKEEPER',
    canApproveRequests: isAdmin || isStoreManager || Boolean(activeStoreUser?.canApproveRequests),
    canDispatch: isAdmin || isStoreManager || Boolean(activeStoreUser?.canDispatch),
    canAdjustStock: isAdmin || isStoreManager || Boolean(activeStoreUser?.canAdjustStock),
    canManageUsers: isAdmin,
    canRequestStock: isAdmin || isBranchManager,
    canReceiveBranch: isAdmin || isBranchManager,
    canViewReports: isAdmin || isStoreManager || role === 'ACCOUNTANT',
    assignedBranchId: isAdmin ? null : (actor.memberBranchId ?? null),
  };
}

/** Resolve unit conversion for a product cleanly using shared unit-policy. */
function resolveLineUnits(product: any, unitIdOrName?: string | null, rawQty?: unknown) {
  const qty = parsePositiveDecimal(rawQty, 'Quantity');
  const unit = resolveProductUnit(product, unitIdOrName || undefined);
  validateQuantity(qty.toString(), { name: unit.name, quantityKind: unit.quantityKind || 'COUNT' });
  const baseQty = new Decimal(quantityToBase(product, qty.toString(), unit.id).toString());
  const multiplier = new Decimal(unit.baseUnitQty ?? 1);
  return {
    qty,
    baseQty,
    multiplier,
    unitId: unit.id ?? null,
    unitName: unit.name || product.baseUnit || 'pcs',
    quantityKind: unit.quantityKind || 'COUNT',
  };
}

/** Find or clone a catalog product into a destination branch (never duplicates). */
async function findOrCloneBranchProduct(
  tx: Prisma.TransactionClient,
  businessId: string,
  branchId: string,
  source: any,
) {
  if (source.branchId === branchId) return source;
  let target = await tx.product.findFirst({
    where: {
      businessId,
      branchId,
      OR: [
        { sourceProductId: source.id },
        ...(source.sourceProductId
          ? [{ id: source.sourceProductId }, { sourceProductId: source.sourceProductId }]
          : []),
      ],
    },
    include: { units: true },
  });
  if (!target) {
    target = await tx.product.create({
      data: {
        businessId,
        branchId,
        sourceProductId: source.id,
        sourceBranchId: source.branchId,
        name: source.name,
        categoryId: source.categoryId,
        brandId: source.brandId,
        measurementKind: source.measurementKind,
        baseUnit: source.baseUnit,
        purchaseUnitName: source.purchaseUnitName,
        purchaseUnitQuantity: source.purchaseUnitQuantity,
        unitId: source.unitId,
        costPrice: source.costPrice,
        sellingPrice: source.sellingPrice,
        lowStockThreshold: source.lowStockThreshold,
        imageUrl: source.imageUrl,
        stockQuantity: 0,
        units: {
          create: (source.units ?? []).map(({ id: _id, productId: _pid, barcode: _bc, ...u }: any) => ({
            ...u,
            barcode: null,
          })),
        },
      },
      include: { units: true },
    });
  }
  return target;
}

/** 1. Receive stock into Central Store (direct receiving or from an existing Purchase). */
export async function receiveStoreStock(
  tx: Prisma.TransactionClient,
  actor: StoreActor,
  input: {
    purchaseId?: string;
    reference?: string;
    note?: string;
    items: Array<{
      productId: string;
      quantity: number | string;
      productUnitId?: string;
      unitName?: string;
      unitCost?: number | string;
    }>;
  },
) {
  const store = await ensureCentralStore(tx, actor.activeBusinessId);
  const perms = await resolveStoreActorPermissions(tx, store.id, actor);
  if (!perms.canReceiveStock) {
    throw new CentralStoreError('You do not have permission to receive stock into the Central Store', 403);
  }
  if (!Array.isArray(input.items) || !input.items.length) {
    throw new CentralStoreError('Add at least one product to receive');
  }

  let purchaseId: string | null = null;
  if (input.purchaseId) {
    const purchase = await tx.purchase.findFirst({
      where: { id: input.purchaseId, businessId: actor.activeBusinessId },
    });
    if (!purchase) throw new CentralStoreError('Purchase order not found in this business', 404);
    // Prevent duplicate receiving of the same purchase order into Central Store.
    const alreadyReceived = await tx.storeStockMovement.findFirst({
      where: { storeId: store.id, purchaseId: purchase.id, type: StoreMovementType.PURCHASE_RECEIVE },
    });
    if (alreadyReceived) {
      throw new CentralStoreError('This purchase order has already been received into the Central Store', 409);
    }
    purchaseId = purchase.id;
  }

  const movementType = purchaseId ? StoreMovementType.PURCHASE_RECEIVE : StoreMovementType.RECEIVE;
  const movements = [];

  for (const line of input.items) {
    const product = await tx.product.findFirst({
      where: { id: line.productId, businessId: actor.activeBusinessId },
      include: { units: true },
    });
    if (!product) throw new CentralStoreError('Product not found in this business', 404);

    const { qty, baseQty, multiplier, unitName } = resolveLineUnits(
      product,
      line.productUnitId || line.unitName,
      line.quantity,
    );
    const incomingUnitCost = line.unitCost !== undefined && line.unitCost !== ''
      ? parseNonNegativeDecimal(line.unitCost, 'Unit cost')
      : new Decimal(product.costPrice?.toString() ?? '0');
    const baseUnitCost = multiplier.gt(0) ? incomingUnitCost.div(multiplier) : incomingUnitCost;

    const existing = await tx.storeInventory.findUnique({
      where: { storeId_productId: { storeId: store.id, productId: product.id } },
    });
    const oldStock = new Decimal(existing?.quantity?.toString() ?? '0');
    const newStock = oldStock.plus(baseQty);
    const oldAvgCost = new Decimal(existing?.averageCost?.toString() ?? product.costPrice?.toString() ?? '0');
    const newAvgCost = newStock.gt(0)
      ? oldStock.times(oldAvgCost).plus(baseQty.times(baseUnitCost)).div(newStock)
      : baseUnitCost;

    await tx.storeInventory.upsert({
      where: { storeId_productId: { storeId: store.id, productId: product.id } },
      create: {
        storeId: store.id,
        productId: product.id,
        quantity: newStock,
        lowStockThreshold: product.lowStockThreshold || 10,
        averageCost: newAvgCost,
      },
      update: {
        quantity: newStock,
        averageCost: newAvgCost,
      },
    });

    const movement = await tx.storeStockMovement.create({
      data: {
        businessId: actor.activeBusinessId,
        storeId: store.id,
        productId: product.id,
        type: movementType,
        quantity: baseQty,
        oldStock,
        newStock,
        unitName,
        selectedQuantity: qty,
        unitMultiplier: multiplier,
        unitCost: baseUnitCost,
        reference: input.reference?.trim() || (purchaseId ? `PO-${purchaseId.slice(-6).toUpperCase()}` : makeDocNumber('RCV-WH')),
        note: input.note?.trim() || (purchaseId ? 'Received from supplier purchase' : 'Direct warehouse receiving'),
        purchaseId,
        createdById: actor.id,
      },
    });
    movements.push(movement);
  }

  await tx.auditLog.create({
    data: {
      businessId: actor.activeBusinessId,
      userId: actor.id,
      action: AuditAction.CREATE,
      entity: 'CENTRAL_STORE_RECEIVE',
      entityId: purchaseId ?? store.id,
      details: JSON.stringify({ movementCount: movements.length, purchaseId, note: input.note }),
    },
  });

  return { storeId: store.id, movements };
}

/** 2. Adjust Central Store stock (positive or negative, prevents negative unless authorized). */
export async function adjustStoreStock(
  tx: Prisma.TransactionClient,
  actor: StoreActor,
  input: {
    productId: string;
    adjustment: number | string;
    productUnitId?: string;
    unitName?: string;
    type?: 'ADJUSTMENT' | 'DAMAGED';
    reason: string;
    allowNegative?: boolean;
  },
) {
  const store = await ensureCentralStore(tx, actor.activeBusinessId);
  const perms = await resolveStoreActorPermissions(tx, store.id, actor);
  if (!perms.canAdjustStock) {
    throw new CentralStoreError('You do not have permission to adjust Central Store inventory', 403);
  }
  const reason = String(input.reason ?? '').trim();
  if (!reason) throw new CentralStoreError('A reason is required for stock adjustment');

  const rawAdj = new Decimal(input.adjustment === undefined || input.adjustment === '' ? 'NaN' : String(input.adjustment));
  if (!rawAdj.isFinite() || rawAdj.isZero()) {
    throw new CentralStoreError('Adjustment quantity must be a non-zero number');
  }

  const product = await tx.product.findFirst({
    where: { id: input.productId, businessId: actor.activeBusinessId },
    include: { units: true },
  });
  if (!product) throw new CentralStoreError('Product not found in this business', 404);

  const unit = resolveProductUnit(product, input.productUnitId || input.unitName || undefined);
  const absQty = rawAdj.abs();
  validateQuantity(absQty.toString(), { name: unit.name, quantityKind: unit.quantityKind || 'COUNT' });
  const multiplier = new Decimal(unit.baseUnitQty ?? 1);
  const baseDelta = new Decimal(quantityToBase(product, absQty.toString(), unit.id).toString()).times(rawAdj.isNegative() ? -1 : 1);

  const existing = await tx.storeInventory.findUnique({
    where: { storeId_productId: { storeId: store.id, productId: product.id } },
  });
  const oldStock = new Decimal(existing?.quantity?.toString() ?? '0');
  const newStock = oldStock.plus(baseDelta);
  const canGoNegative = store.allowNegativeStock || (input.allowNegative === true && perms.isAdmin);
  if (newStock.lt(0) && !canGoNegative) {
    throw new CentralStoreError(
      `Insufficient Central Store stock for ${product.name} (available: ${oldStock.toString()} ${product.baseUnit})`,
      400,
    );
  }

  const updated = await tx.storeInventory.upsert({
    where: { storeId_productId: { storeId: store.id, productId: product.id } },
    create: {
      storeId: store.id,
      productId: product.id,
      quantity: newStock,
      lowStockThreshold: product.lowStockThreshold || 10,
      averageCost: product.costPrice ?? 0,
    },
    update: { quantity: newStock },
  });

  const movement = await tx.storeStockMovement.create({
    data: {
      businessId: actor.activeBusinessId,
      storeId: store.id,
      productId: product.id,
      type: input.type === 'DAMAGED' ? StoreMovementType.DAMAGED : StoreMovementType.ADJUSTMENT,
      quantity: baseDelta,
      oldStock,
      newStock,
      unitName: unit.name,
      selectedQuantity: rawAdj,
      unitMultiplier: multiplier,
      unitCost: updated.averageCost,
      reference: makeDocNumber('ADJ-WH'),
      note: reason,
      createdById: actor.id,
    },
  });

  await tx.auditLog.create({
    data: {
      businessId: actor.activeBusinessId,
      userId: actor.id,
      action: AuditAction.UPDATE,
      entity: 'CENTRAL_STORE_ADJUSTMENT',
      entityId: updated.id,
      details: JSON.stringify({ productId: product.id, oldStock: oldStock.toString(), newStock: newStock.toString(), reason }),
    },
  });

  return { inventory: updated, movement };
}

/** 3. Branch Manager submits a Stock Request to the Central Store. */
export async function createStockRequest(
  tx: Prisma.TransactionClient,
  actor: StoreActor,
  input: {
    branchId?: string;
    priority?: 'NORMAL' | 'URGENT';
    note?: string;
    items: Array<{
      productId: string;
      quantity: number | string;
      productUnitId?: string;
      unitName?: string;
      note?: string;
    }>;
  },
) {
  const store = await ensureCentralStore(tx, actor.activeBusinessId);
  const perms = await resolveStoreActorPermissions(tx, store.id, actor);
  if (!perms.canRequestStock) {
    throw new CentralStoreError('You do not have permission to submit branch stock requests', 403);
  }
  const branchId = perms.assignedBranchId || input.branchId;
  if (!branchId) throw new CentralStoreError('Select a branch for this stock request');
  if (perms.assignedBranchId && input.branchId && input.branchId !== perms.assignedBranchId) {
    throw new CentralStoreError('You can only submit stock requests for your assigned branch', 403);
  }

  const branch = await tx.branch.findFirst({ where: { id: branchId, businessId: actor.activeBusinessId } });
  if (!branch) throw new CentralStoreError('Branch not found in this business', 404);
  if (!Array.isArray(input.items) || !input.items.length) {
    throw new CentralStoreError('Add at least one product to the stock request');
  }

  const preparedItems = [];
  for (const line of input.items) {
    const product = await tx.product.findFirst({
      where: { id: line.productId, businessId: actor.activeBusinessId },
      include: { units: true },
    });
    if (!product) throw new CentralStoreError('Product not found in this business', 404);
    const { qty, baseQty, multiplier, unitId, unitName } = resolveLineUnits(
      product,
      line.productUnitId || line.unitName,
      line.quantity,
    );
    preparedItems.push({
      productId: product.id,
      productUnitId: unitId,
      unitName,
      unitMultiplier: multiplier,
      requestedQty: qty,
      requestedBaseQty: baseQty,
      note: line.note?.trim() || null,
    });
  }

  const request = await tx.stockRequest.create({
    data: {
      businessId: actor.activeBusinessId,
      storeId: store.id,
      branchId: branch.id,
      requestNumber: makeDocNumber('REQ'),
      status: 'SUBMITTED',
      priority: input.priority === 'URGENT' ? 'URGENT' : 'NORMAL',
      note: input.note?.trim() || null,
      requestedById: actor.id,
      items: { create: preparedItems },
    },
    include: {
      branch: { select: { id: true, name: true } },
      items: { include: { product: { select: { id: true, name: true, baseUnit: true } } } },
    },
  });

  // Notify Central Store managers about the new branch stock request.
  const storeManagers = await tx.centralStoreUser.findMany({
    where: { storeId: store.id, isActive: true, role: 'STORE_MANAGER' },
    select: { userId: true },
  });
  for (const mgr of storeManagers) {
    await tx.notification.create({
      data: {
        businessId: actor.activeBusinessId,
        branchId: branch.id,
        userId: mgr.userId,
        type: NotificationType.STOCK_TRANSFER,
        title: `New stock request ${request.requestNumber}`,
        body: `${branch.name} requested ${preparedItems.length} item(s).`,
        actionUrl: '/central-store',
      },
    });
  }

  await tx.auditLog.create({
    data: {
      businessId: actor.activeBusinessId,
      userId: actor.id,
      action: AuditAction.CREATE,
      entity: 'STOCK_REQUEST',
      entityId: request.id,
      details: JSON.stringify({ requestNumber: request.requestNumber, branchId: branch.id, itemCount: preparedItems.length }),
    },
  });

  return request;
}

/**
 * 4. Store Manager reviews a Stock Request: APPROVE, PARTIAL_APPROVE, or REJECT.
 * Approved / partially approved requests automatically create a Transfer Preparation task
 * and reserve Central Store inventory until dispatch.
 */
export async function reviewStockRequest(
  tx: Prisma.TransactionClient,
  actor: StoreActor,
  requestId: string,
  input: {
    decision: 'APPROVE' | 'REJECT';
    reviewNote?: string;
    items?: Array<{ requestItemId: string; approvedQty: number | string }>;
  },
) {
  const store = await ensureCentralStore(tx, actor.activeBusinessId);
  const perms = await resolveStoreActorPermissions(tx, store.id, actor);
  if (!perms.canApproveRequests) {
    throw new CentralStoreError('You do not have permission to review stock requests', 403);
  }

  await tx.$queryRaw`SELECT id FROM "StockRequest" WHERE id = ${requestId} FOR UPDATE`;
  const request = await tx.stockRequest.findFirst({
    where: { id: requestId, businessId: actor.activeBusinessId, storeId: store.id },
    include: {
      branch: { select: { id: true, name: true, managerId: true } },
      items: { include: { product: { include: { units: true } } } },
    },
  });
  if (!request) throw new CentralStoreError('Stock request not found', 404);
  if (request.status !== 'SUBMITTED') {
    throw new CentralStoreError(`Stock request cannot be reviewed from status ${request.status}`, 409);
  }

  if (input.decision === 'REJECT') {
    const rejected = await tx.stockRequest.update({
      where: { id: request.id },
      data: {
        status: 'REJECTED',
        reviewNote: input.reviewNote?.trim() || 'Rejected by Central Store',
        reviewedById: actor.id,
        reviewedAt: new Date(),
      },
      include: { branch: { select: { id: true, name: true } }, items: true },
    });

    await tx.notification.create({
      data: {
        businessId: actor.activeBusinessId,
        branchId: request.branchId,
        userId: request.requestedById ?? request.branch.managerId ?? null,
        type: NotificationType.STOCK_TRANSFER,
        title: `Stock request ${request.requestNumber} rejected`,
        body: rejected.reviewNote || 'Your stock request was rejected by the Central Store.',
        actionUrl: '/central-store',
      },
    });

    await tx.auditLog.create({
      data: {
        businessId: actor.activeBusinessId,
        userId: actor.id,
        action: AuditAction.UPDATE,
        entity: 'STOCK_REQUEST',
        entityId: request.id,
        details: JSON.stringify({ decision: 'REJECT', reviewNote: rejected.reviewNote }),
      },
    });

    return { request: rejected, transfer: null };
  }

  // APPROVE or PARTIALLY_APPROVE
  const overrideMap = new Map((input.items ?? []).map((i) => [i.requestItemId, i.approvedQty]));
  let isPartial = false;
  const transferItemsData = [];

  for (const item of request.items) {
    const requestedQty = new Decimal(item.requestedQty.toString());
    const multiplier = new Decimal(item.unitMultiplier.toString());
    const approvedQty = overrideMap.has(item.id)
      ? parseNonNegativeDecimal(overrideMap.get(item.id), `Approved quantity for ${item.product.name}`)
      : requestedQty;

    if (approvedQty.gt(requestedQty)) {
      throw new CentralStoreError(`Approved quantity for ${item.product.name} cannot exceed requested quantity (${requestedQty.toString()})`);
    }
    if (approvedQty.lt(requestedQty)) isPartial = true;

    const approvedBaseQty = approvedQty.times(multiplier);
    await tx.stockRequestItem.update({
      where: { id: item.id },
      data: { approvedQty, approvedBaseQty },
    });

    if (approvedBaseQty.gt(0)) {
      const inv = await tx.storeInventory.findUnique({
        where: { storeId_productId: { storeId: store.id, productId: item.productId } },
      });
      const available = new Decimal(inv?.quantity?.toString() ?? '0').minus(new Decimal(inv?.reservedQty?.toString() ?? '0'));
      if (available.lt(approvedBaseQty) && !store.allowNegativeStock) {
        throw new CentralStoreError(
          `Insufficient available Central Store stock for ${item.product.name} (available: ${available.toString()} ${item.product.baseUnit}, needed: ${approvedBaseQty.toString()})`,
          400,
        );
      }

      // Reserve stock until dispatch
      if (inv) {
        await tx.storeInventory.update({
          where: { id: inv.id },
          data: { reservedQty: new Decimal(inv.reservedQty.toString()).plus(approvedBaseQty) },
        });
      }

      transferItemsData.push({
        requestItemId: item.id,
        productId: item.productId,
        productUnitId: item.productUnitId,
        unitName: item.unitName,
        unitMultiplier: multiplier,
        approvedQty,
        approvedBaseQty,
        unitCost: inv?.averageCost ?? item.product.costPrice ?? 0,
      });
    }
  }

  if (!transferItemsData.length) {
    throw new CentralStoreError('Approve a quantity greater than zero for at least one item, or reject the request');
  }

  const nextStatus = isPartial ? 'PARTIALLY_APPROVED' : 'APPROVED';
  const updatedRequest = await tx.stockRequest.update({
    where: { id: request.id },
    data: {
      status: nextStatus,
      reviewNote: input.reviewNote?.trim() || null,
      reviewedById: actor.id,
      reviewedAt: new Date(),
    },
    include: { branch: { select: { id: true, name: true } }, items: true },
  });

  const transfer = await tx.centralStoreTransfer.create({
    data: {
      businessId: actor.activeBusinessId,
      storeId: store.id,
      branchId: request.branchId,
      requestId: request.id,
      transferNumber: makeDocNumber('TRF'),
      status: 'PREPARING',
      note: request.note,
      preparedById: actor.id,
      items: { create: transferItemsData },
    },
    include: {
      branch: { select: { id: true, name: true } },
      items: { include: { product: { select: { id: true, name: true, baseUnit: true } } } },
    },
  });

  await tx.auditLog.create({
    data: {
      businessId: actor.activeBusinessId,
      userId: actor.id,
      action: AuditAction.UPDATE,
      entity: 'STOCK_REQUEST',
      entityId: request.id,
      details: JSON.stringify({ decision: nextStatus, transferId: transfer.id, transferNumber: transfer.transferNumber }),
    },
  });

  return { request: updatedRequest, transfer };
}

/**
 * 5. Dispatch a PREPARING Central Store transfer to its destination branch.
 * - Deducts Central Store inventory at dispatch (prevents negative stock unless authorized).
 * - Prevents duplicate deductions via row lock + status check (only PREPARING can dispatch).
 * - Tracks dispatched quantities as IN_TRANSIT.
 * - Notifies the destination branch manager.
 * - NEVER creates a Sale or Expense.
 */
export async function dispatchTransfer(
  tx: Prisma.TransactionClient,
  actor: StoreActor,
  transferId: string,
  input: {
    dispatchNote?: string;
    items?: Array<{ transferItemId: string; dispatchedQty: number | string }>;
  } = {},
) {
  const store = await ensureCentralStore(tx, actor.activeBusinessId);
  const perms = await resolveStoreActorPermissions(tx, store.id, actor);
  if (!perms.canDispatch) {
    throw new CentralStoreError('You do not have permission to dispatch Central Store transfers', 403);
  }

  await tx.$queryRaw`SELECT id FROM "CentralStoreTransfer" WHERE id = ${transferId} FOR UPDATE`;
  const transfer = await tx.centralStoreTransfer.findFirst({
    where: { id: transferId, businessId: actor.activeBusinessId, storeId: store.id },
    include: {
      branch: { select: { id: true, name: true, managerId: true } },
      items: { include: { product: { select: { id: true, name: true, baseUnit: true, costPrice: true } } } },
    },
  });
  if (!transfer) throw new CentralStoreError('Transfer not found', 404);
  if (transfer.status !== 'PREPARING') {
    throw new CentralStoreError(`Transfer ${transfer.transferNumber} has already been ${transfer.status.toLowerCase()}`, 409);
  }

  const overrideMap = new Map((input.items ?? []).map((i) => [i.transferItemId, i.dispatchedQty]));
  let totalDispatchedLines = 0;

  for (const item of transfer.items) {
    const approvedQty = new Decimal(item.approvedQty.toString());
    const multiplier = new Decimal(item.unitMultiplier.toString());
    const dispatchedQty = overrideMap.has(item.id)
      ? parseNonNegativeDecimal(overrideMap.get(item.id), `Dispatch quantity for ${item.product.name}`)
      : approvedQty;

    if (dispatchedQty.gt(approvedQty)) {
      throw new CentralStoreError(`Cannot dispatch more than approved quantity for ${item.product.name}`);
    }

    const dispatchedBaseQty = dispatchedQty.times(multiplier);
    const approvedBaseQty = new Decimal(item.approvedBaseQty.toString());

    const inv = await tx.storeInventory.findUnique({
      where: { storeId_productId: { storeId: store.id, productId: item.productId } },
    });
    const oldStock = new Decimal(inv?.quantity?.toString() ?? '0');
    const newStock = oldStock.minus(dispatchedBaseQty);

    if (newStock.lt(0) && !store.allowNegativeStock) {
      throw new CentralStoreError(
        `Insufficient Central Store stock to dispatch ${item.product.name} (on hand: ${oldStock.toString()} ${item.product.baseUnit}, dispatching: ${dispatchedBaseQty.toString()})`,
        400,
      );
    }

    const oldReserved = new Decimal(inv?.reservedQty?.toString() ?? '0');
    const newReserved = Decimal.max(0, oldReserved.minus(approvedBaseQty));
    const oldInTransit = new Decimal(inv?.inTransitQty?.toString() ?? '0');
    const newInTransit = oldInTransit.plus(dispatchedBaseQty);

    await tx.storeInventory.upsert({
      where: { storeId_productId: { storeId: store.id, productId: item.productId } },
      create: {
        storeId: store.id,
        productId: item.productId,
        quantity: newStock,
        reservedQty: 0,
        inTransitQty: newInTransit,
        averageCost: item.unitCost ?? item.product.costPrice ?? 0,
      },
      update: {
        quantity: newStock,
        reservedQty: newReserved,
        inTransitQty: newInTransit,
      },
    });

    await tx.centralStoreTransferItem.update({
      where: { id: item.id },
      data: { dispatchedQty, dispatchedBaseQty },
    });

    if (item.requestItemId && dispatchedBaseQty.gt(0)) {
      await tx.stockRequestItem.update({
        where: { id: item.requestItemId },
        data: { dispatchedBaseQty: { increment: dispatchedBaseQty } },
      });
    }

    if (dispatchedBaseQty.gt(0)) {
      totalDispatchedLines += 1;
      await tx.storeStockMovement.create({
        data: {
          businessId: actor.activeBusinessId,
          storeId: store.id,
          productId: item.productId,
          type: StoreMovementType.DISPATCH,
          quantity: dispatchedBaseQty.negated(),
          oldStock,
          newStock,
          unitName: item.unitName,
          selectedQuantity: dispatchedQty.negated(),
          unitMultiplier: multiplier,
          unitCost: inv?.averageCost ?? item.unitCost ?? 0,
          reference: transfer.transferNumber,
          note: input.dispatchNote?.trim() || `Dispatched to ${transfer.branch.name}`,
          transferId: transfer.id,
          createdById: actor.id,
        },
      });
    }
  }

  if (totalDispatchedLines === 0) {
    throw new CentralStoreError('Dispatch quantity must be greater than zero for at least one item');
  }

  const dispatched = await tx.centralStoreTransfer.update({
    where: { id: transfer.id },
    data: {
      status: 'IN_TRANSIT',
      dispatchNote: input.dispatchNote?.trim() || null,
      dispatchedById: actor.id,
      dispatchedAt: new Date(),
    },
    include: {
      branch: { select: { id: true, name: true } },
      items: { include: { product: { select: { id: true, name: true, baseUnit: true } } } },
    },
  });

  if (transfer.requestId) {
    await tx.stockRequest.update({
      where: { id: transfer.requestId },
      data: { status: 'DISPATCHED' },
    });
  }

  // Notify the destination branch manager that goods are in transit.
  await tx.notification.create({
    data: {
      businessId: actor.activeBusinessId,
      branchId: transfer.branchId,
      userId: transfer.branch.managerId ?? null,
      type: NotificationType.STOCK_TRANSFER,
      title: `Transfer ${transfer.transferNumber} dispatched`,
      body: `${totalDispatchedLines} product(s) dispatched from ${store.name} to ${transfer.branch.name}. Confirm receipt when goods arrive.`,
      actionUrl: '/central-store',
    },
  });

  await tx.auditLog.create({
    data: {
      businessId: actor.activeBusinessId,
      userId: actor.id,
      action: AuditAction.UPDATE,
      entity: 'CENTRAL_STORE_DISPATCH',
      entityId: transfer.id,
      details: JSON.stringify({
        transferNumber: transfer.transferNumber,
        branchId: transfer.branchId,
        dispatchedLines: totalDispatchedLines,
      }),
    },
  });

  return dispatched;
}

/**
 * 6. Branch Manager confirms actual received quantities (Goods Receiving).
 * - Prevents duplicate receipts via row lock + remaining-quantity check + optional idempotencyKey.
 * - Increases branch inventory ONLY by confirmed receivedBaseQty (never damaged/missing).
 * - Reconciles partial deliveries, damaged products, missing quantities, and discrepancies.
 * - NEVER creates a Sale or Expense.
 */
export async function receiveBranchTransfer(
  tx: Prisma.TransactionClient,
  actor: StoreActor,
  transferId: string,
  input: {
    idempotencyKey?: string;
    note?: string;
    items: Array<{
      transferItemId: string;
      receivedQty: number | string;
      damagedQty?: number | string;
      missingQty?: number | string;
      discrepancyNote?: string;
    }>;
  },
) {
  const store = await ensureCentralStore(tx, actor.activeBusinessId);
  const perms = await resolveStoreActorPermissions(tx, store.id, actor);
  if (!perms.canReceiveBranch) {
    throw new CentralStoreError('You do not have permission to confirm branch goods receiving', 403);
  }

  if (input.idempotencyKey) {
    const existingReceipt = await tx.stockReceipt.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
      include: { items: true },
    });
    if (existingReceipt) return { receipt: existingReceipt, duplicate: true };
  }

  await tx.$queryRaw`SELECT id FROM "CentralStoreTransfer" WHERE id = ${transferId} FOR UPDATE`;
  const transfer = await tx.centralStoreTransfer.findFirst({
    where: { id: transferId, businessId: actor.activeBusinessId, storeId: store.id },
    include: {
      branch: { select: { id: true, name: true } },
      items: { include: { product: { include: { units: true } } } },
    },
  });
  if (!transfer) throw new CentralStoreError('Transfer not found', 404);
  if (perms.assignedBranchId && transfer.branchId !== perms.assignedBranchId) {
    throw new CentralStoreError('You can only confirm goods receiving for your assigned branch', 403);
  }
  if (!['DISPATCHED', 'IN_TRANSIT', 'PARTIALLY_RECEIVED'].includes(transfer.status)) {
    throw new CentralStoreError(`Transfer ${transfer.transferNumber} cannot be received from status ${transfer.status}`, 409);
  }
  if (!Array.isArray(input.items) || !input.items.length) {
    throw new CentralStoreError('Provide received quantities for at least one item');
  }

  const transferItemMap = new Map(transfer.items.map((i) => [i.id, i]));
  const receiptItemsData = [];
  const discrepancies: string[] = [];

  for (const line of input.items) {
    const item = transferItemMap.get(line.transferItemId);
    if (!item) throw new CentralStoreError('Transfer item not found on this transfer', 404);

    const multiplier = new Decimal(item.unitMultiplier.toString());
    const dispatchedBase = new Decimal(item.dispatchedBaseQty.toString());
    const alreadyAccounted = new Decimal(item.receivedBaseQty.toString())
      .plus(new Decimal(item.damagedBaseQty.toString()))
      .plus(new Decimal(item.missingBaseQty.toString()));
    const remainingBase = dispatchedBase.minus(alreadyAccounted);

    if (remainingBase.lte(0)) {
      throw new CentralStoreError(`${item.product.name} has already been fully received/reconciled`, 409);
    }

    const receivedQty = parseNonNegativeDecimal(line.receivedQty, `Received quantity for ${item.product.name}`);
    const damagedQty = parseNonNegativeDecimal(line.damagedQty ?? 0, `Damaged quantity for ${item.product.name}`);
    const missingQty = parseNonNegativeDecimal(line.missingQty ?? 0, `Missing quantity for ${item.product.name}`);

    const receivedBaseQty = receivedQty.times(multiplier);
    const damagedBaseQty = damagedQty.times(multiplier);
    const missingBaseQty = missingQty.times(multiplier);
    const accountedBaseNow = receivedBaseQty.plus(damagedBaseQty).plus(missingBaseQty);

    if (accountedBaseNow.lte(0)) {
      throw new CentralStoreError(`Enter a received, damaged, or missing quantity for ${item.product.name}`);
    }
    if (accountedBaseNow.gt(remainingBase)) {
      throw new CentralStoreError(
        `Total confirmed quantity for ${item.product.name} exceeds remaining in-transit quantity (${remainingBase.toString()} ${item.product.baseUnit})`,
        400,
      );
    }

    // Increase branch inventory ONLY by confirmed receivedBaseQty!
    if (receivedBaseQty.gt(0)) {
      const targetProduct = await findOrCloneBranchProduct(tx, actor.activeBusinessId, transfer.branchId, item.product);
      await applyStockMovement(tx, {
        businessId: actor.activeBusinessId,
        branchId: transfer.branchId,
        productId: targetProduct.id,
        quantity: receivedBaseQty,
        type: 'TRANSFER',
        reference: transfer.transferNumber,
        note: `Received from ${store.name} (${transfer.transferNumber})`,
        selectedQuantity: receivedQty,
        unitMultiplier: multiplier,
        unitName: item.unitName,
        baseUnitName: item.product.baseUnit,
      });
    }

    // Release accounted quantities from Central Store inTransitQty.
    const inv = await tx.storeInventory.findUnique({
      where: { storeId_productId: { storeId: store.id, productId: item.productId } },
    });
    if (inv) {
      const nextInTransit = Decimal.max(0, new Decimal(inv.inTransitQty.toString()).minus(accountedBaseNow));
      await tx.storeInventory.update({
        where: { id: inv.id },
        data: { inTransitQty: nextInTransit },
      });
    }

    await tx.centralStoreTransferItem.update({
      where: { id: item.id },
      data: {
        receivedBaseQty: new Decimal(item.receivedBaseQty.toString()).plus(receivedBaseQty),
        damagedBaseQty: new Decimal(item.damagedBaseQty.toString()).plus(damagedBaseQty),
        missingBaseQty: new Decimal(item.missingBaseQty.toString()).plus(missingBaseQty),
      },
    });

    if (damagedBaseQty.gt(0) || missingBaseQty.gt(0)) {
      discrepancies.push(
        `${item.product.name}: ${damagedQty.gt(0) ? `${damagedQty.toString()} damaged` : ''}${damagedQty.gt(0) && missingQty.gt(0) ? ', ' : ''}${missingQty.gt(0) ? `${missingQty.toString()} missing` : ''}`,
      );
    }

    receiptItemsData.push({
      transferItemId: item.id,
      productId: item.productId,
      unitName: item.unitName,
      unitMultiplier: multiplier,
      expectedBaseQty: remainingBase,
      receivedQty,
      receivedBaseQty,
      damagedQty,
      damagedBaseQty,
      missingQty,
      missingBaseQty,
      discrepancyNote: line.discrepancyNote?.trim() || null,
    });
  }

  const receipt = await tx.stockReceipt.create({
    data: {
      businessId: actor.activeBusinessId,
      storeId: store.id,
      branchId: transfer.branchId,
      transferId: transfer.id,
      receiptNumber: makeDocNumber('GRN'),
      idempotencyKey: input.idempotencyKey || null,
      note: input.note?.trim() || null,
      discrepancySummary: discrepancies.length ? discrepancies.join('; ') : null,
      receivedById: actor.id,
      items: { create: receiptItemsData },
    },
    include: {
      items: { include: { product: { select: { id: true, name: true, baseUnit: true } } } },
    },
  });

  // Recompute transfer status across all items after this receipt.
  const refreshedItems = await tx.centralStoreTransferItem.findMany({ where: { transferId: transfer.id } });
  let allAccounted = true;
  let hasAnyDiscrepancy = false;
  for (const it of refreshedItems) {
    const dispatched = new Decimal(it.dispatchedBaseQty.toString());
    const accounted = new Decimal(it.receivedBaseQty.toString())
      .plus(new Decimal(it.damagedBaseQty.toString()))
      .plus(new Decimal(it.missingBaseQty.toString()));
    if (accounted.lt(dispatched)) allAccounted = false;
    if (new Decimal(it.damagedBaseQty.toString()).gt(0) || new Decimal(it.missingBaseQty.toString()).gt(0)) {
      hasAnyDiscrepancy = true;
    }
  }

  const nextTransferStatus = allAccounted
    ? (hasAnyDiscrepancy ? 'DISCREPANCY' : 'RECEIVED')
    : 'PARTIALLY_RECEIVED';

  const updatedTransfer = await tx.centralStoreTransfer.update({
    where: { id: transfer.id },
    data: {
      status: nextTransferStatus,
      ...(allAccounted ? { completedAt: new Date() } : {}),
    },
    include: { branch: { select: { id: true, name: true } }, items: true },
  });

  if (transfer.requestId) {
    await tx.stockRequest.update({
      where: { id: transfer.requestId },
      data: { status: allAccounted ? 'RECEIVED' : 'PARTIALLY_RECEIVED' },
    });
  }

  // Notify Store Managers if discrepancies were reported.
  if (discrepancies.length) {
    const storeManagers = await tx.centralStoreUser.findMany({
      where: { storeId: store.id, isActive: true, role: 'STORE_MANAGER' },
      select: { userId: true },
    });
    for (const mgr of storeManagers) {
      await tx.notification.create({
        data: {
          businessId: actor.activeBusinessId,
          branchId: transfer.branchId,
          userId: mgr.userId,
          type: NotificationType.STOCK_TRANSFER,
          title: `Discrepancy on ${transfer.transferNumber}`,
          body: `${transfer.branch.name} reported: ${discrepancies.join('; ')}`,
          actionUrl: '/central-store',
        },
      });
    }
  }

  await tx.auditLog.create({
    data: {
      businessId: actor.activeBusinessId,
      userId: actor.id,
      action: AuditAction.CREATE,
      entity: 'STOCK_RECEIPT',
      entityId: receipt.id,
      details: JSON.stringify({
        receiptNumber: receipt.receiptNumber,
        transferNumber: transfer.transferNumber,
        transferStatus: nextTransferStatus,
        discrepancies,
      }),
    },
  });

  return { receipt, transfer: updatedTransfer, duplicate: false };
}
