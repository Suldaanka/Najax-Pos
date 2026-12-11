// stockMovement.ts — SINGLE inventory funnel.
//
// Every increment/decrement of stock in the system MUST route through this
// service. The previous architecture had seven bespoke queries scattered
// across purchase, refund, transfer, branch-transfer, held-cart, and
// adjust-stock controllers — they drifted from each other and from the
// Product.stockQuantity global cache, which silently corrupted balances.
//
// Behaviour:
//  1. If `branchId` is supplied: upsert `InventoryLevel` for that branch.
//  2. Recompute the global `Product.stockQuantity` cache as the SUM of
//     every `InventoryLevel` for the product (matches the legacy
//     `adjustStock` behaviour).
//  4. If `branchId` is null: fall back to direct `Product.stockQuantity`
//     update (legacy single-branch products).
//  5. Write a single `StockLog` row in the same transaction so the
//     ledger stays consistent with the level.
//  6. Return the resulting `StockLog`.

import type { Prisma, PrismaClient, StockLogType } from '@prisma/client';
import Decimal from 'decimal.js';

export interface StockMovementInput {
  businessId: string;
  branchId: string | null;
  productId: string;
  /** Signed, in base units. Negative values are allowed only when `allowNegative` is true. */
  quantity: number | string | Decimal;
  type: StockLogType;
  note?: string;
  reference?: string;
  productUnitId?: string | null;
  unitName?: string | null;
  /** Allow the resulting branch-level stock to go below 0. Default false. */
  allowNegative?: boolean;
  selectedQuantity?: number | string | Decimal;
  unitMultiplier?: number | string | Decimal;
  quantityKind?: string;
  baseUnitName?: string;
}

type Tx = Prisma.TransactionClient | PrismaClient;

export async function applyStockMovement(
  tx: Tx,
  input: StockMovementInput,
) {
  const {
    businessId,
    branchId,
    productId,
    quantity,
    type,
    note,
    reference,
    productUnitId,
    unitName,
    allowNegative = false,
  } = input;

  const delta = new Decimal(quantity);
  if (!delta.isFinite()) {
    throw new Error('applyStockMovement: quantity must be a finite number');
  }

  await tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${productId} FOR UPDATE`;
  const product = await tx.product.findUnique({
    where: { id: productId },
    select: { id: true, businessId: true, stockQuantity: true, branchId: true },
  });
  if (!product) {
    throw new Error(`applyStockMovement: product ${productId} not found`);
  }
  if (businessId && product.businessId !== businessId) {
    throw new Error('applyStockMovement: product does not belong to the active business');
  }

  if (branchId && product.branchId !== branchId) throw new Error('Stock movement branch does not own this product');

  let oldStock: Decimal;
  let newStock: Decimal;
  let resolvedBranchId: string | null = branchId ?? null;

  if (resolvedBranchId) {
    const level = await tx.inventoryLevel.findUnique({
      where: { productId_branchId: { productId, branchId: resolvedBranchId } },
    });
    oldStock = new Decimal(level?.stockQuantity ?? 0);
    newStock = oldStock.plus(delta);
    if (newStock.lt(0) && !allowNegative) {
      throw new Error(
        `applyStockMovement: would drive stock negative (${oldStock.toString()} + ${delta.toString()} = ${newStock.toString()})`,
      );
    }
    await tx.inventoryLevel.upsert({
      where: { productId_branchId: { productId, branchId: resolvedBranchId } },
      create: {
        productId,
        branchId: resolvedBranchId,
        stockQuantity: newStock,
      },
      update: { stockQuantity: newStock },
    });
  } else {
    oldStock = new Decimal(product.stockQuantity ?? 0);
    newStock = oldStock.plus(delta);
    if (newStock.lt(0) && !allowNegative) {
      throw new Error(
        `applyStockMovement: would drive stock negative (${oldStock.toString()} + ${delta.toString()} = ${newStock.toString()})`,
      );
    }
    await tx.product.update({
      where: { id: productId },
      data: { stockQuantity: newStock },
    });
  }

  // Recompute the global cache as the SUM of all InventoryLevels when the
  // product has any. If none exist, the cache is left unchanged (legacy mode).
  const allLevels = await tx.inventoryLevel.findMany({
    where: { productId },
    select: { stockQuantity: true },
  });
  if (allLevels.length > 0) {
    const total = allLevels.reduce(
      (sum, l) => sum.plus(new Decimal(l.stockQuantity ?? 0)),
      new Decimal(0),
    );
    if (!total.equals(new Decimal(product.stockQuantity ?? 0))) {
      await tx.product.update({
        where: { id: productId },
        data: { stockQuantity: total },
      });
    }
  }

  if (delta.lt(0) && branchId) {
    let remaining = delta.abs();
    const lots = await tx.inventoryLot.findMany({ where: { productId, branchId, remainingQuantity: { gt: 0 } }, orderBy: [{ expirationDate: 'asc' }, { receivedAt: 'asc' }] });
    for (const lot of lots) {
      const consumed = Decimal.min(remaining, lot.remainingQuantity);
      await tx.inventoryLot.update({ where: { id: lot.id }, data: { remainingQuantity: new Decimal(lot.remainingQuantity).minus(consumed) } });
      remaining = remaining.minus(consumed);
      if (remaining.lte(0)) break;
    }
  }
  const fullNote = unitName && !note?.includes(unitName)
    ? `${unitName} · ${note ?? ''}`.trim().replace(/·\s*$/, '')
    : note;

  const log = await tx.stockLog.create({
    data: {
      businessId,
      branchId: resolvedBranchId,
      productId,
      type,
      selectedQuantity: input.selectedQuantity, unitMultiplier: input.unitMultiplier, unitName, quantityKind: input.quantityKind, baseUnitName: input.baseUnitName,
      quantity: delta,
      oldStock,
      newStock,
      note: fullNote ?? null,
      reference: reference ?? null,
    },
  });

  return log;
}