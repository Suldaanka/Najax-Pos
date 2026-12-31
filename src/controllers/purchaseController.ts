import { assertBranch, assertProductBranch } from '../services/unitScope';
import { Response } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';
import Decimal from 'decimal.js';
import { Prisma } from '@prisma/client';
import { applyStockMovement } from '../services/stockMovement';
import { buildCostChangeSummary, computeWeightedAverageCost, type CostChangeSummary } from '../services/costing';
import { convertPurchaseLine, loadProductsForConversion, findReceivingUnit } from '../services/unitConversion';
import { postPurchase } from '../services/financialPosting';
import { BranchScopeError, resolveReadBranchScope, resolveWriteBranchId } from '../services/branchScope';

export class PurchaseController {
    static async getPurchases(req: AuthRequest, res: Response) {
        try {
            const scope = await resolveReadBranchScope(req, req.query.branchId);
            const purchases = await prisma.purchase.findMany({
                where: { businessId: scope.businessId, ...(scope.branchId ? { branchId: scope.branchId } : {}) },
                include: {
                    supplier: true,
                    branch: { select: { id: true, name: true } },
                    items: {
                        include: {
                            product: true
                        }
                    }
                },
                orderBy: { date: 'desc' }
            });

            return res.json(purchases);
        } catch (error: any) {
            if (error instanceof BranchScopeError) {
                return res.status(error.status).json({ error: error.message });
            }
            console.error('Get purchases error:', error);
            return res.status(500).json({ error: 'Failed to fetch purchases' });
        }
    }

    static async createPurchase(req: AuthRequest, res: Response) {
        try {
            const { supplierId, totalAmount, date, items } = req.body;
            const { businessId, branchId: effectiveBranchId } = await resolveWriteBranchId(req, req.body.branchId);
            // Optional: paying the supplier from a financial account at the
            // time of purchase. Without it the purchase is on credit and raises
            // a payable instead of moving any balance.
            const accountId = (req.body.accountId as string) || null;
            const currency = String(req.body.currency || 'USD').toUpperCase();
            if (!supplierId || !Array.isArray(items) || items.length === 0) {
                return res.status(400).json({ error: 'A supplier and at least one purchase item are required' });
            }
            const supplier = await prisma.supplier.findFirst({ where: { id: supplierId, businessId } });
            if (!supplier) return res.status(404).json({ error: 'Supplier not found' });
            if (items.some((item: any) =>
                !Number.isFinite(Number(item.quantity)) || Number(item.quantity) <= 0 ||
                !Number.isFinite(Number(item.costPrice)) || Number(item.costPrice) < 0
            )) {
                return res.status(400).json({ error: 'Purchase quantities must be positive and costs must be valid' });
            }

            const result = await prisma.$transaction(async (tx) => {
                await assertBranch(tx, req.user, effectiveBranchId);
                if (items.some((i: any) => !i.productId)) throw new Error('Every purchase line must select a configured product');
                const lockIds = [...new Set<string>(items.map((i: any) => String(i.productId)))].sort();
                await tx.$queryRaw(Prisma.sql`SELECT id FROM "Product" WHERE id IN (${Prisma.join(lockIds)}) ORDER BY id FOR UPDATE`);
                // 1. Load every product that participates in the purchase so we
                //    can convert unit quantities to base units in one shot.
                const productIds = items
                    .map((it: any) => it.productId)
                    .filter(Boolean) as string[];
                const productMap = await loadProductsForConversion(productIds, tx);

                // 2. Build the per-item conversion metadata.
                type Converted = {
                    raw: any;
                    baseQty: Decimal;
                    unitMultiplier: Decimal;
                    costPricePerBaseUnit: Decimal;
                };
                const converted: Converted[] = items.map((raw: any) => {
                    if (!raw.productId) {
                        return {
                            raw,
                            baseQty: new Decimal(0),
                            unitMultiplier: new Decimal(0),
                            costPricePerBaseUnit: new Decimal(0),
                        };
                    }
                    const product = productMap.get(raw.productId);
                    if (!product || product.businessId !== businessId) {
                        throw new Error(`One or more purchase products do not belong to the active business`);
                    }
                    assertProductBranch(product, businessId, effectiveBranchId);
                    const chosen = findReceivingUnit(product, raw.productUnitId || raw.unitName || raw.unit);
                    const requested = String(raw.unitName || raw.unit || '').toLowerCase();
                    const isBase = !requested || requested === product.baseUnit?.toLowerCase() || requested === product.units.find((u: any) => u.isBaseUnit)?.name.toLowerCase();
                    if ((raw.productUnitId && !chosen) || (!chosen && !isBase)) throw new Error('Unknown receiving unit for this product');
                    if (effectiveBranchId && product.branchId && effectiveBranchId !== product.branchId) throw new Error('Purchase product belongs to another branch');
                    raw = { ...raw, productUnitId: chosen?.id || null, unitName: chosen?.name || product.baseUnit, quantityKind: chosen?.quantityKind, baseUnitName: product.units.find((u: any) => u.isBaseUnit)?.abbreviation };
                    const { baseQty, unitPricePerBaseUnit } = convertPurchaseLine({
                        product,
                        quantity: raw.quantity,
                        unit: chosen,
                        unitName: raw.unitName ?? raw.unit,
                        costPerUnit: raw.costPrice,
                    });
                    return {
                        raw,
                        baseQty: new Decimal(baseQty),
                        unitMultiplier: new Decimal(baseQty).div(new Decimal(raw.quantity || 1)),
                        costPricePerBaseUnit: new Decimal(unitPricePerBaseUnit),
                    };
                });

                // Resolve catalogue Unit IDs by code/name so PurchaseItem.unitId
                // always holds the catalogue Unit.id (never ProductUnit.id).
                const businessUnits = await tx.unit.findMany({
                    where: { businessId },
                    select: { id: true, code: true, name: true },
                });
                const findCatalogueUnitId = (code?: string | null, name?: string | null, fallback?: string | null) => {
                    const c = String(code || '').trim().toLowerCase();
                    const n = String(name || '').trim().toLowerCase();
                    const hit = businessUnits.find((u) =>
                        (c && u.code.toLowerCase() === c) || (n && u.name.toLowerCase() === n),
                    );
                    return hit?.id ?? fallback ?? null;
                };

                // 3. Create the purchase record with all derived fields.
                const purchase = await tx.purchase.create({
                    data: {
                        businessId,
                        branchId: effectiveBranchId || null,
                        supplierId,
                        totalAmount: items.reduce((sum: Decimal, item: any) => sum.plus(new Decimal(item.quantity).times(item.costPrice)), new Decimal(0)).toDecimalPlaces(2),
                        currency,
                        financialAccountId: accountId,
                        date: date ? new Date(date) : new Date(),
                        items: {
                            create: items.map((_: any, i: number) => {
                                const c = converted[i];
                                const prod = productMap.get(c.raw.productId);
                                const chosenUnit = (prod?.units || []).find((u: any) => u.id === c.raw.productUnitId);
                                const resolvedUnitId = c.raw.unitId && businessUnits.some((u) => u.id === c.raw.unitId)
                                    ? c.raw.unitId
                                    : findCatalogueUnitId(
                                        chosenUnit?.unitCode ?? chosenUnit?.abbreviation,
                                        c.raw.unitName ?? c.raw.unit,
                                        chosenUnit?.isBaseUnit ? prod?.unitId : null,
                                    );
                                return {
                                    productId: c.raw.productId || null,
                                    itemName: c.raw.itemName || null,
                                    quantity: new Decimal(c.raw.quantity || 0),
                                    costPrice: c.costPricePerBaseUnit,
                                    unitId: resolvedUnitId,
                                    unitName: c.raw.unitName ?? c.raw.unit ?? null,
                                    productUnitId: c.raw.productUnitId || null,
                                    baseQty: c.baseQty,
                                    unitMultiplier: c.unitMultiplier,
                                    unitCostPrice: c.raw.costPrice, quantityKind: c.raw.quantityKind, baseUnitName: c.raw.baseUnitName,
                                };
                            }),
                        },
                    },
                    include: { items: true },
                });

                // 4. Apply stock movement + weighted-average cost update for each product line.
                const costChanges: CostChangeSummary[] = [];
                for (const [index, c] of converted.entries()) {
                    if (!c.raw.productId) continue;
                    const product = productMap.get(c.raw.productId);
                    if (!product) continue;

                    const inventoryBranchId = effectiveBranchId || product.branchId || null;

                    // Capture pre-purchase stock & cost before applying the movement.
                    const previousQty = new Decimal(product.stockQuantity || 0);
                    const previousCost = new Decimal(product.costPrice || 0);
                    const receivedQty = new Decimal(c.baseQty || 0);

                    await applyStockMovement(tx, {
                        businessId,
                        branchId: inventoryBranchId,
                        productId: c.raw.productId,
                        quantity: c.baseQty,
                        selectedQuantity: c.raw.quantity, unitMultiplier: c.unitMultiplier, quantityKind: c.raw.quantityKind, baseUnitName: c.raw.baseUnitName,
                        type: 'PURCHASE',
                        note: `Purchase from ${purchase.supplierId.slice(-5).toUpperCase()}`,
                        reference: purchase.id,
                        productUnitId: c.raw.productUnitId || null,
                        unitName: c.raw.unitName ?? c.raw.unit ?? null,
                    });

                    // Recalculate weighted-average cost per base unit.
                    // Never changes sellingPrice automatically.
                    const newCost = computeWeightedAverageCost(
                        previousQty,
                        previousCost,
                        receivedQty,
                        c.costPricePerBaseUnit,
                    );
                    await tx.product.update({ where: { id: c.raw.productId }, data: { costPrice: newCost } });
                    await tx.productUnit.updateMany({ where: { productId: c.raw.productId, isBaseUnit: true }, data: { costPrice: newCost } });
                    for (const unit of product.units || []) {
                        if (unit.isBaseUnit) continue;
                        const unitCost = newCost.times(new Decimal(unit.baseUnitQty || 1)).toDecimalPlaces(6);
                        await tx.productUnit.update({ where: { id: unit.id }, data: { costPrice: unitCost } });
                    }

                    // Keep in-memory product snapshot current in case the same
                    // product appears on multiple lines in one purchase.
                    product.stockQuantity = previousQty.plus(receivedQty);
                    product.costPrice = newCost;

                    const matchedUnit = (product.units || []).find((u: any) =>
                        (c.raw.productUnitId && u.id === c.raw.productUnitId)
                        || (c.raw.unitName && String(u.name).toLowerCase() === String(c.raw.unitName).toLowerCase())
                    );
                    const currentUnitSellingPrice = matchedUnit?.sellingPrice != null
                        ? new Decimal(matchedUnit.sellingPrice)
                        : new Decimal(product.sellingPrice || 0).times(c.unitMultiplier);
                    const change = buildCostChangeSummary({
                        productId: product.id,
                        productName: product.name,
                        unitName: c.raw.unitName ?? product.baseUnit ?? 'pcs',
                        unitMultiplier: c.unitMultiplier,
                        previousCostPerBase: previousCost,
                        newCostPerBase: newCost,
                        currentUnitSellingPrice,
                    });
                    if (change) costChanges.push(change);

                    // Optionally create a lot for expiry tracking.
                    if (inventoryBranchId) {
                        const expirationDate = c.raw.expirationDate ? new Date(c.raw.expirationDate) : null;
                        if (expirationDate && Number.isNaN(expirationDate.getTime())) {
                            throw new Error('An expiration date is invalid');
                        }
                        if (expirationDate && expirationDate <= new Date()) {
                            throw new Error('Expiration date must be in the future');
                        }
                        await tx.inventoryLot.create({
                            data: {
                                productId: c.raw.productId,
                                branchId: inventoryBranchId,
                                purchaseItemId: purchase.items[index]?.id,
                                lotNumber: typeof c.raw.lotNumber === 'string' ? c.raw.lotNumber.trim() || null : null,
                                expirationDate,
                                initialQuantity: c.baseQty,
                                remainingQuantity: c.baseQty,
                            },
                        });
                    }


                }

                // 5. Financial ledger — inventory is an ASSET here. It reaches
                //    the P&L only later, through COGS when the goods are sold.
                const posting = await postPurchase(tx, {
                    businessId,
                    branchId: purchase.branchId,
                    purchaseId: purchase.id,
                    totalAmount: new Decimal(purchase.totalAmount.toString()),
                    currency,
                    financialAccountId: accountId,
                    occurredAt: purchase.date,
                    createdById: req.user.id,
                });
                if (posting.status === 'UNPOSTED') {
                    console.warn(`Purchase ${purchase.id} not posted: ${posting.reason}`);
                }

                return { ...purchase, costChanges };
            }, { timeout: 30000, maxWait: 10000 });

            return res.status(201).json(result);
        } catch (error) {
            console.error('Create purchase error:', error);
            return res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to create purchase' });
        }
    }

    static async deletePurchase(req: AuthRequest, res: Response) {
        try {
            const { id } = req.params as { id: string };
            const businessId = req.user?.activeBusinessId;
            if (!businessId) return res.status(400).json({ error: 'No active business selected' });
            const purchase = await prisma.purchase.findFirst({
                where: { id, businessId },
                include: { items: true },
            });
            if (!purchase) return res.status(404).json({ error: 'Purchase not found' });
            if (purchase.branchId) await assertBranch(prisma, req.user, purchase.branchId);

            const posted = await prisma.journalEntry.findUnique({
                where: { businessId_reference: { businessId, reference: `PURCHASE-${purchase.id}` } },
                select: { id: true },
            });
            if (posted) {
                return res.status(409).json({
                    error: 'This purchase is posted to the ledger and cannot be deleted. Record a correcting entry instead.',
                });
            }

            await prisma.$transaction(async (tx) => {
                for (const item of purchase.items) {
                    if (!item.productId) continue;
                    const revertQty = new Decimal(item.baseQty ?? item.quantity).negated();
                    if (!revertQty.isZero()) {
                        await applyStockMovement(tx, {
                            businessId,
                            branchId: purchase.branchId || null,
                            productId: item.productId,
                            quantity: revertQty,
                            type: 'ADJUSTMENT',
                            note: `Reverted stock from deleted purchase #${purchase.id.slice(-5).toUpperCase()}`,
                            reference: purchase.id,
                            productUnitId: item.productUnitId || null,
                            unitName: item.unitName || null,
                        });
                    }
                }
                const itemIds = purchase.items.map((item) => item.id);
                if (itemIds.length) {
                    await tx.inventoryLot.deleteMany({ where: { purchaseItemId: { in: itemIds } } });
                }
                await tx.purchaseItem.deleteMany({ where: { purchaseId: purchase.id } });
                await tx.purchase.delete({ where: { id: purchase.id } });
            });

            return res.status(204).send();
        } catch (error) {
            console.error('Delete purchase error:', error);
            return res.status(500).json({ error: 'Failed to delete purchase' });
        }
    }
}
