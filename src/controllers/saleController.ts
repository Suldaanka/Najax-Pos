import { Response } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';
import Decimal from 'decimal.js';
import { Prisma, AuditAction } from '@prisma/client';
import { AuditService } from '../services/auditService';
import { loadProductsForConversion, findUnit, resolveSaleUnit } from '../services/unitConversion';

import { resolveProductUnit, quantityToBase, toBaseQuantity, saleLine, UnitConfigurationError } from '@najax/shared/unit-policy';
import { assertBranch, assertProductBranch } from '../services/unitScope';
import { postSale } from '../services/financialPosting';
import { BranchScopeError, resolveReadBranchScope } from '../services/branchScope';

export class SaleController {
    static async createSale(req: AuthRequest, res: Response) {
        try {
            const { customerId, totalAmount, paymentMethod, items, discountPercentage, paymentCurrency, exchangeRate, paidAmountShiling, branchId } = req.body;
            console.log('Create sale request received:', { customerId, totalAmount, paymentMethod, items_count: items?.length, branchId });

            const user = await prisma.user.findUnique({
                where: { id: req.user.id }
            });

            // Resolve active business ID with fallbacks
            // The active membership is the only authority for tenant scope.
            // Never allow a caller to select another business with businessId.
            let activeBusinessId = user?.activeBusinessId || req.user?.activeBusinessId;
            if (!activeBusinessId && user?.id) {
                const membership = await prisma.businessMember.findFirst({
                    where: { userId: user.id, status: 'ACTIVE' },
                    orderBy: { createdAt: 'asc' }
                });
                if (membership) {
                    activeBusinessId = membership.businessId;
                    await prisma.user.update({
                        where: { id: user.id },
                        data: { activeBusinessId: membership.businessId }
                    }).catch(() => {});
                }
            }

            if (!activeBusinessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            // Validate and fallback target branch
            const memberBranchId = (req.user as any)?.memberBranchId as string | null | undefined;
            const isBusinessAdmin = ['OWNER', 'MANAGER', 'PLATFORM_ADMIN'].includes(req.user?.role);
            let targetBranchId: string | null = (branchId && branchId !== 'all' && branchId !== 'null' && branchId !== 'undefined') ? branchId : null;
            if (!targetBranchId && !isBusinessAdmin && memberBranchId) {
                targetBranchId = memberBranchId;
            }
            if (targetBranchId) {
                const branchExists = await prisma.branch.findFirst({
                    where: { id: targetBranchId, businessId: activeBusinessId }
                });
                if (!branchExists) {
                    targetBranchId = null;
                }
            }

            if (!targetBranchId) {
                const mainBranch = await prisma.branch.findFirst({
                    where: { businessId: activeBusinessId, isMain: true }
                }) || await prisma.branch.findFirst({
                    where: { businessId: activeBusinessId }
                });
                targetBranchId = mainBranch?.id || null;
            }
            if (!isBusinessAdmin && memberBranchId && targetBranchId !== memberBranchId) {
                return res.status(403).json({ error: 'You can only create sales for your assigned branch' });
            }

            // Validate customer
            let validCustomerId: string | null = (customerId && customerId !== 'cash' && customerId !== 'null' && customerId !== 'undefined') ? customerId : null;
            if (validCustomerId) {
                const cust = await prisma.customer.findFirst({
                    where: { id: validCustomerId, businessId: activeBusinessId }
                });
                if (!cust) {
                    validCustomerId = null;
                }
            }

            // Map and normalize payment method
            const rawMethod = (paymentMethod || 'Cash').toString().trim();
            const normalizedMethod = rawMethod.toUpperCase().replace('-', '');

            let mappedPaymentMethod = 'OTHER';
            if (normalizedMethod === 'CASH') mappedPaymentMethod = 'CASH';
            else if (normalizedMethod === 'ZAAD') mappedPaymentMethod = 'ZAAD';
            else if (normalizedMethod === 'EDAHAB') mappedPaymentMethod = 'EDAHAB';
            else if (normalizedMethod === 'EVC') mappedPaymentMethod = 'EVC';
            else if (normalizedMethod === 'SAHAL') mappedPaymentMethod = 'SAHAL';
            else if (normalizedMethod === 'WAAFI') mappedPaymentMethod = 'WAAFI';
            else if (normalizedMethod === 'PBWALLET') mappedPaymentMethod = 'PBWALLET';
            else if (normalizedMethod === 'CARD' || normalizedMethod === 'CREDITCARD' || normalizedMethod === 'DEBITCARD' || normalizedMethod === 'PAYMENTCARD') mappedPaymentMethod = 'CARD';
            else mappedPaymentMethod = 'OTHER';

            const isLoan = rawMethod.toLowerCase() === 'loan' || normalizedMethod === 'LOAN';

            // If a financial account was explicitly chosen for a non-loan sale
            // and the client sent generic CASH (or omitted method), derive the
            // payment method from the account (e.g. Evc MOBILE_WALLET → EVC).
            const requestedAccountId = typeof req.body.financialAccountId === 'string' && req.body.financialAccountId.trim()
                ? req.body.financialAccountId.trim()
                : null;
            if (!isLoan && requestedAccountId && (!rawMethod || mappedPaymentMethod === 'CASH')) {
                const chosenAcc = await prisma.financialAccount.findFirst({
                    where: { id: requestedAccountId, businessId: activeBusinessId },
                    select: { name: true, type: true },
                });
                if (chosenAcc && chosenAcc.type !== 'CASH') {
                    const accName = chosenAcc.name.toUpperCase().replace(/[^A-Z0-9]/g, '');
                    if (accName.includes('EVC')) mappedPaymentMethod = 'EVC';
                    else if (accName.includes('EDAHAB') || accName.includes('DAHAB')) mappedPaymentMethod = 'EDAHAB';
                    else if (accName.includes('ZAAD')) mappedPaymentMethod = 'ZAAD';
                    else if (accName.includes('SAHAL')) mappedPaymentMethod = 'SAHAL';
                    else if (accName.includes('WAAFI')) mappedPaymentMethod = 'WAAFI';
                    else if (accName.includes('PBWALLET')) mappedPaymentMethod = 'PBWALLET';
                    else if (chosenAcc.type === 'BANK') mappedPaymentMethod = 'BANK_TRANSFER';
                    else mappedPaymentMethod = 'OTHER';
                }
            }
            if (isLoan && !validCustomerId) {
                return res.status(400).json({ error: 'A valid customer must be selected for Loan payments' });
            }

            // Validate items
            if (!items || !Array.isArray(items) || items.length === 0) {
                return res.status(400).json({ error: 'Sale must contain at least one item' });
            }

            for (const item of items) {
                if (!item.productId) {
                    return res.status(400).json({ error: 'Each item must have a valid productId' });
                }
                const qty = Number(item.quantity);
                const price = Number(item.price);
                if (!Number.isFinite(qty) || qty <= 0) {
                    return res.status(400).json({ error: `Invalid quantity for item: ${item.productId}` });
                }
                if (!Number.isFinite(price) || price < 0) {
                    return res.status(400).json({ error: `Invalid price for item: ${item.productId}` });
                }
            }

            // Validate products exist
            const productIds = items.map((i: any) => i.productId);
            const dbProducts = await prisma.product.findMany({
                where: { id: { in: productIds }, businessId: activeBusinessId }
            });
            const productMap = new Map(dbProducts.map(p => [p.id, p]));

            for (const item of items) {
                if (!productMap.has(item.productId)) {
                    return res.status(400).json({ error: `Product not found in inventory: ${item.productId}` });
                }
            }

            const result = await prisma.$transaction(async (tx) => {
                await assertBranch(tx, req.user, targetBranchId!);
                // Lock in a stable order: price/conversion and stock are read in
                // the same transaction so concurrent sales cannot oversell.
                await tx.$queryRaw(Prisma.sql`SELECT id FROM "Product" WHERE id IN (${Prisma.join([...new Set<string>(productIds)].sort())}) ORDER BY id FOR UPDATE`);
                const productsForConversion = await loadProductsForConversion(productIds, tx);
                const normalizedItems = items.map((item: any) => {
                    const product = productsForConversion.get(item.productId);
                    assertProductBranch(product, activeBusinessId, targetBranchId!);
                    const unit = resolveSaleUnit(product, item.productUnitId || item.unitName);
                    const line = saleLine(unit, item.quantity, item.discountPercentage || 0);
                    // A stale/offline client must refresh prices rather than silently
                    // charging a different amount from the one shown to the customer.
                    if (item.price != null && !line.price.eq(item.price)) throw new UnitConfigurationError('Unit price changed or is incorrect. Refresh the product and retry.');
                    // Cost per BASE unit, snapshotted at sale time so a later
                    // price edit cannot rewrite this sale's historical COGS.
                    // A unit-level cost wins when set, else the product's own
                    // per-base-unit cost applies.
                    const unitCost = unit.costPrice === null || unit.costPrice === undefined
                        ? null
                        : unit.isBaseUnit
                            ? new Decimal(String(unit.costPrice))
                            : new Decimal(String(unit.costPrice)).div(new Decimal(unit.baseUnitQty || 1));
                    const costPerBaseUnit = unitCost !== null && unitCost.isFinite()
                        ? unitCost
                        : new Decimal(product.costPrice || 0);
                    return { ...item, price: line.price.toString(), unitSellingPrice: line.listPrice.toString(), discountPercentage: line.discountPercentage.toString(), baseQty: toBaseQuantity(product, unit, item.quantity).toString(), unitMultiplier: String(unit.baseUnitQty), quantityKind: unit.quantityKind, baseUnitName: product.units.find((u: any) => u.isBaseUnit).abbreviation, productUnitId: unit.id, unitName: unit.name, costPerBaseUnit: costPerBaseUnit.toString() };
                });
                const discount = new Decimal(discountPercentage || 0);
                if (!discount.isFinite() || discount.lt(0) || discount.gt(100)) throw new UnitConfigurationError('Discount must be between 0 and 100');
                const computedTotal = normalizedItems.reduce((sum: Decimal, item: any) => sum.plus(new Decimal(item.price).times(item.quantity)), new Decimal(0)).times(new Decimal(1).minus(discount.div(100))).toDecimalPlaces(2);
                if (totalAmount != null && !computedTotal.eq(totalAmount)) throw new UnitConfigurationError('Sale total does not match the configured unit prices. Refresh and retry.');
                const numTotal = computedTotal.toNumber(), numDiscount = discount.toNumber();
                const numExchangeRate = exchangeRate ? Number(exchangeRate) : null;
                const numPaidShiling = numExchangeRate ? computedTotal.times(numExchangeRate).toNumber() : null;
                const requestedPaidAmount = Number(req.body.paidAmount);
                const salePaidAmount = isLoan && Number.isFinite(requestedPaidAmount) ? Math.min(Math.max(requestedPaidAmount,0),numTotal) : isLoan ? 0 : numTotal;
                const loanAmount = computedTotal.minus(salePaidAmount).toNumber();
                // Pre-fetch ALL the rows the rest of the transaction
                // needs in one round trip each (Promise.all). Without
                // this, a 5-item sale fires 15+ sequential queries
                // and blows through Prisma's 5 s default transaction
                // timeout. With this, we do 1 sale.create + 1
                // product.updateMany + 1 stockLog.createMany + N
                // inventoryLevel.upserts + optional loan ops.
                const itemProductIds = items.map((i: any) => i.productId);
                const [
                    existingInventoryLevels,
                    dbProductsInTx,
                ] = await Promise.all([
                    targetBranchId
                        ? tx.inventoryLevel.findMany({
                              where: {
                                  productId: { in: itemProductIds },
                                  branchId: targetBranchId,
                              },
                          })
                        : Promise.resolve([] as any[]),
                    tx.product.findMany({
                        where: { id: { in: itemProductIds } },
                        select: { id: true, stockQuantity: true },
                    }),
                ]);
                const productStockMap = new Map(
                    dbProductsInTx.map((p: any) => [
                        p.id,
                        new Decimal(p.stockQuantity || 0),
                    ]),
                );
                const inventoryLevelMap = new Map(
                    existingInventoryLevels.map((il: any) => [
                        il.productId,
                        new Decimal(il.stockQuantity),
                    ]),
                );

                // 1. Create the sale.
                const sale = await tx.sale.create({
                    data: {
                        businessId: activeBusinessId,
                        branchId: targetBranchId,
                        staffId: user?.id || req.user.id,
                        customerId: validCustomerId,
                        totalAmount: new Decimal(numTotal),
                        paidAmount: new Decimal(salePaidAmount),
                        type: isLoan ? 'LOAN' : 'CASH',
                        paymentMethod: mappedPaymentMethod as any,
                        discountPercentage: new Decimal(numDiscount),
                        paymentCurrency: paymentCurrency || 'USD',
                        exchangeRate: numExchangeRate ? new Decimal(numExchangeRate) : null,
                        paidAmountShiling: numPaidShiling ? new Decimal(numPaidShiling) : null,
                        items: {
                            create: normalizedItems.map((item: any) => ({
                                productId: item.productId,
                                quantity: new Decimal(item.quantity),
                                    baseQty: new Decimal(item.baseQty),
                                    productUnitId: item.productUnitId,
                                    unitName: item.unitName,
                                    price: new Decimal(item.price),
                                    unitMultiplier: item.unitMultiplier, quantityKind: item.quantityKind, baseUnitName: item.baseUnitName, unitSellingPrice: item.unitSellingPrice, discountPercentage: item.discountPercentage, costSnapshot: item.costPerBaseUnit,
                            })),
                        },
                    },
                    include: {
                        items: {
                            include: { product: true },
                        },
                        customer: true,
                        branch: true,
                    },
                });

                // 2. Pre-compute new stock values for every product.
                const baseQtyByProduct = normalizedItems.reduce((map: Map<string, Decimal>, item: any) => {
                    map.set(
                        item.productId,
                        (map.get(item.productId) ?? new Decimal(0)).plus(new Decimal(item.baseQty)),
                    );
                    return map;
                }, new Map<string, Decimal>());
                const productNewStocks = Array.from(baseQtyByProduct.entries()).map(([productId, baseQty]) => {
                    const oldStock = productStockMap.get(productId) ?? new Decimal(0);
                    const newStock = oldStock.minus(baseQty);
                    return { id: productId, oldStock, stockQuantity: newStock };
                });

                // Do not create negative stock because concurrent POS requests
                // observed the same stale quantity. This runs inside the sale
                // transaction and validates the aggregated base-unit demand.
                for (const stock of productNewStocks) {
                    if (stock.stockQuantity.isNegative()) {
                        throw new Error('Insufficient stock for one or more sale items');
                    }
                }

                // 3. Decrement product.stockQuantity for every item in
                //    ONE batch query. Skip the row if the new stock
                //    wouldn't change.
                //    (Prisma has no `updateMany` with per-row values, so
                //    we still do N updates — but they're cheap, no
                //    await per row in JS, and parallelism comes from
                //    the driver pooling.)
                await Promise.all(
                    productNewStocks.map((stock) => {
                        return tx.product.update({
                            where: { id: stock.id },
                            data: { stockQuantity: stock.stockQuantity },
                        });
                    }),
                );

                // 4. Inventory levels — branch-aware. Compute the new
                //    level per item, then drop a single bulk row of
                //    upserts.
                if (targetBranchId) {
                    // Consume dated lots first (FEFO). Undated legacy stock is
                    // still sold normally after all tracked lots are consumed.
                    // Expired lots are never eligible for sale.
                    for (const [productId, requestedQty] of baseQtyByProduct.entries()) {
                        let remaining = new Decimal(requestedQty);
                        const allLots = await tx.inventoryLot.findMany({
                            where: { productId, branchId: targetBranchId, remainingQuantity: { gt: 0 } },
                            orderBy: [{ expirationDate: 'asc' }, { receivedAt: 'asc' }],
                        });
                        const lots = allLots.filter((lot) =>
                            !lot.expirationDate || lot.expirationDate > new Date(),
                        );
                        // Product stock includes expired lots. Only the portion
                        // not represented by any lot is legacy/undated stock.
                        const totalLotQty = allLots.reduce(
                            (sum, lot) => sum.plus(lot.remainingQuantity), new Decimal(0),
                        );
                        const branchStock = inventoryLevelMap.get(productId) ?? new Decimal(0);
                        const untrackedStock = Decimal.max(0, branchStock.minus(totalLotQty));
                        const saleableLotQty = lots.reduce(
                            (sum, lot) => sum.plus(lot.remainingQuantity), new Decimal(0),
                        );
                        if (saleableLotQty.plus(untrackedStock).lt(requestedQty)) {
                            throw new Error('Insufficient non-expired stock for one or more sale items');
                        }
                        for (const lot of lots) {
                            if (remaining.lte(0)) break;
                            const available = new Decimal(lot.remainingQuantity);
                            const consumed = Decimal.min(available, remaining);
                            await tx.inventoryLot.update({
                                where: { id: lot.id },
                                data: { remainingQuantity: available.minus(consumed) },
                            });
                            remaining = remaining.minus(consumed);
                        }
                    }
                    const invPayloads = Array.from(baseQtyByProduct.entries()).map(([productId, qty]) => {
                        const prev =
                            inventoryLevelMap.get(productId) ?? new Decimal(0);
                        const next = prev.minus(qty);
                        inventoryLevelMap.set(productId, next);
                        return {
                            productId,
                            branchId: targetBranchId,
                            stockQuantity: next.toString(),
                            oldStock: prev,
                            quantity: qty,
                        };
                    });
                    // Prisma doesn't have a bulk upsert; do them in
                    // parallel inside the tx.
                    await Promise.all(
                        invPayloads.map((p) =>
                            tx.inventoryLevel.upsert({
                                where: {
                                    productId_branchId: {
                                        productId: p.productId,
                                        branchId: p.branchId,
                                    },
                                },
                                create: {
                                    productId: p.productId,
                                    branchId: p.branchId,
                                    stockQuantity: p.stockQuantity,
                                },
                                update: { stockQuantity: p.stockQuantity },
                            }),
                        ),
                    );

                    // 5. Bulk stock-log insert — one query for the
                    //    whole sale, not N.
                    await tx.stockLog.createMany({
                        data: invPayloads.map((p) => ({
                            businessId: activeBusinessId,
                            branchId: targetBranchId,
                            productId: p.productId,
                            type: 'SALE' as const,
                            quantity: p.quantity.negated(),
                            oldStock: p.oldStock,
                            // `newStock` was just assigned above; pass
                            // the post-decrement value for the log.
                            newStock: p.stockQuantity,
                            reference: sale.id,
                            note: `Sale #${sale.id.slice(-5).toUpperCase()}`,
                        })),
                    });
                }

                // 6. Loyalty points (1 per dollar).
                if (validCustomerId) {
                    await tx.customer.update({
                        where: { id: validCustomerId },
                        data: {
                            loyaltyPoints: { increment: Math.floor(numTotal) },
                        },
                    });
                }

                // 7. Loan — same logic as before, kept verbatim
                //    because loan shape is unique.
                if (isLoan && validCustomerId && loanAmount > 0) {
                    const existingLoan = await tx.loan.findFirst({
                        where: {
                            businessId: activeBusinessId,
                            customerId: validCustomerId,
                            status: { in: ['PENDING', 'PARTIAL'] },
                        },
                    });
                    if (existingLoan) {
                        await tx.loan.update({
                            where: { id: existingLoan.id },
                            data: {
                                branchId: targetBranchId,   // ensure the loan is scoped to the branch the sale happened at
                                totalAmount: { increment: new Decimal(loanAmount) },
                                status: 'PARTIAL',
                                items: {
                                    create: {
                                        amount: new Decimal(loanAmount),
                                        type: 'ADJUSTMENT',
                                        note: `Credit from sale: ${sale.id}`,
                                    },
                                },
                            },
                        });
                    } else {
                        await tx.loan.create({
                            data: {
                                businessId: activeBusinessId,
                                branchId: targetBranchId,   // branch that originated the loan
                                customerId: validCustomerId,
                                saleId: sale.id,
                                totalAmount: new Decimal(loanAmount),
                                paidAmount: 0,
                                status: 'PENDING',
                                dueDate: new Date(
                                    Date.now() + 30 * 24 * 60 * 60 * 1000,
                                ),
                                items: {
                                    create: {
                                        amount: new Decimal(loanAmount),
                                        type: 'ADJUSTMENT',
                                        note: `Initial credit from sale: ${sale.id}`,
                                    },
                                },
                            },
                        });
                    }
                }

                // 8. Financial ledger — revenue, COGS relief and any down
                //    payment. Posted inside the same transaction as the sale,
                //    so stock and books can never disagree. A sale whose
                //    financial account cannot be resolved is queued rather
                //    than rejected: the till must keep working either way.
                const posting = await postSale(tx, {
                    businessId: activeBusinessId,
                    branchId: targetBranchId,
                    saleId: sale.id,
                    totalAmount: new Decimal(numTotal),
                    currency: paymentCurrency || 'USD',
                    exchangeRate: numExchangeRate ? new Decimal(numExchangeRate) : undefined,
                    isCredit: isLoan && loanAmount > 0,
                    paymentMethod: mappedPaymentMethod,
                    financialAccountId: (req.body.financialAccountId as string) || null,
                    downPayment: new Decimal(salePaidAmount),
                    costLines: normalizedItems.map((item: any) => ({
                        costPerBaseUnit: item.costPerBaseUnit === null || item.costPerBaseUnit === undefined
                            ? null
                            : new Decimal(item.costPerBaseUnit),
                        baseQty: new Decimal(item.baseQty),
                    })),
                    occurredAt: sale.createdAt,
                    createdById: req.user.id,
                });

                if (posting.status === 'UNPOSTED') {
                    console.warn(`Sale ${sale.id} not posted to the ledger: ${posting.reason}`);
                }

                return sale;
            }, {
                timeout: 30_000,   // was 5 s; raise for multi-item carts
                maxWait: 5_000,
            });

            console.log('Sale created successfully:', result.id);

            await AuditService.logAction(
                activeBusinessId,
                req.user.id,
                AuditAction.CREATE,
                'SALE',
                result.id,
                `Created sale for ${result.totalAmount} via ${rawMethod}`
            );

            return res.status(201).json(result);
        } catch (error) {
            console.error('Create sale error details:', error);
            return res.status(error instanceof UnitConfigurationError ? 400 : 500).json({
                error: error instanceof UnitConfigurationError ? error.message : 'Failed to create sale',
                details: error instanceof Error ? error.message : String(error)
            });
        }
    }

    static async getSales(req: AuthRequest, res: Response) {
        try {
            const scope = await resolveReadBranchScope(req, req.query.branchId);
            const role = String(req.user?.role || '').toUpperCase();
            const isStaffOnly = !scope.isAdmin && !['BRANCH_MANAGER', 'INVENTORY_MANAGER', 'ACCOUNTANT'].includes(role);

            const where: any = { businessId: scope.businessId };
            if (scope.branchId) {
                where.branchId = scope.branchId;
            }
            if (isStaffOnly && req.user?.id) {
                where.staffId = req.user.id;
            }

            const sales = await prisma.sale.findMany({
                where,
                include: {
                    customer: true,
                    branch: { select: { id: true, name: true } },
                    items: {
                        include: {
                            product: true
                        }
                    },
                    staff: {
                        select: {
                            name: true,
                            email: true
                        }
                    }
                },
                orderBy: { createdAt: 'desc' }
            });

            return res.json(sales);
        } catch (error: any) {
            if (error instanceof BranchScopeError) {
                return res.status(error.status).json({ error: error.message });
            }
            console.error('Get sales error:', error);
            return res.status(500).json({ error: 'Failed to fetch sales' });
        }
    }

    static async deleteSale(req: AuthRequest, res: Response) {
        try {
            const id = req.params.id as string;
            const activeBusinessId = req.user?.activeBusinessId;

            if (!activeBusinessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const sale = await prisma.sale.findUnique({
                where: { id },
                include: { items: true }
            });

            if (!sale) return res.status(404).json({ error: 'Sale not found' });
            if (sale.businessId !== activeBusinessId) {
                return res.status(403).json({ error: 'Forbidden: Access denied to this sale' });
            }

            // A sale that reached the ledger is a financial fact. Deleting it
            // would leave the books holding revenue for goods that no longer
            // exist, so it must be reversed instead (spec §9).
            const posted = await prisma.journalEntry.findUnique({
                where: {
                    businessId_reference: {
                        businessId: activeBusinessId,
                        reference: `SALE-${sale.id}`,
                    },
                },
                select: { id: true },
            });
            if (posted) {
                return res.status(409).json({
                    error: 'This sale is posted to the ledger and cannot be deleted. Refund it instead so revenue, stock and payments are reversed together.',
                });
            }

            await prisma.$transaction(async (tx) => {
                // Restock inventory for each sale item
                for (const item of sale.items) {
                    if (sale.branchId) {
                        const inventory = await tx.inventoryLevel.findUnique({
                            where: { productId_branchId: { productId: item.productId, branchId: sale.branchId } }
                        });
                        const oldStock = inventory ? inventory.stockQuantity : new Decimal(0);
                        const restockQty = item.baseQty ?? item.quantity;
                        const newStock = oldStock.plus(restockQty);

                        await tx.inventoryLevel.upsert({
                            where: { productId_branchId: { productId: item.productId, branchId: sale.branchId } },
                            create: { productId: item.productId, branchId: sale.branchId, stockQuantity: newStock },
                            update: { stockQuantity: newStock }
                        });

                        await tx.stockLog.create({
                            data: {
                                businessId: activeBusinessId,
                                branchId: sale.branchId,
                                productId: item.productId,
                                type: 'RETURN',
                                quantity: restockQty,
                                oldStock,
                                newStock,
                                reference: sale.id,
                                note: `Restocked stock from deleted sale #${sale.id.slice(-5).toUpperCase()}`
                            }
                        });
                    } else {
                        const product = await tx.product.findUnique({ where: { id: item.productId } });
                        if (product) {
                            const oldStock = new Decimal(product.stockQuantity);
                            const restockQty = item.baseQty ?? item.quantity;
                            const newStock = oldStock.plus(restockQty);
                            await tx.product.update({
                                where: { id: item.productId },
                                data: { stockQuantity: newStock }
                            });

                            await tx.stockLog.create({
                                data: {
                                    businessId: activeBusinessId,
                                    productId: item.productId,
                                    type: 'RETURN',
                                    quantity: restockQty,
                                    oldStock,
                                    newStock,
                                    reference: sale.id,
                                    note: `Restocked stock from deleted sale #${sale.id.slice(-5).toUpperCase()}`
                                }
                            });
                        }
                    }
                }

                // Delete associated sale items first, then sale
                await tx.saleItem.deleteMany({
                    where: { saleId: id }
                });

                await tx.sale.delete({
                    where: { id }
                });
            });

            await AuditService.logAction(
                sale.businessId,
                req.user.id,
                AuditAction.DELETE,
                'SALE',
                sale.id,
                `Deleted sale of $${sale.totalAmount} and restocked inventory`
            );

            return res.status(204).send();
        } catch (error) {
            console.error('Delete sale error details:', error);
            return res.status(500).json({
                error: 'Failed to delete sale',
                details: error instanceof Error ? error.message : String(error)
            });
        }
    }

    static async getSaleById(req: AuthRequest, res: Response) {
        try {
            let id = req.params.id as string;
            // Strip leading '#' if present
            if (id.startsWith('#')) {
                id = id.substring(1);
            }
            const businessId = req.user?.activeBusinessId;

            if (!businessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const includeOptions = {
                customer: true,
                items: {
                    include: {
                        product: true
                    }
                },
                staff: {
                    select: {
                        name: true,
                        email: true
                    }
                }
            };

            // 1. Try exact match first (CUID)
            let sale = await prisma.sale.findUnique({
                where: { id },
                include: includeOptions
            });

            // 2. If not found, try suffix match (e.g. last 6 characters)
            if (!sale) {
                sale = await prisma.sale.findFirst({
                    where: {
                        businessId,
                        id: { endsWith: id.toLowerCase() } // Handle case-insensitivity if needed, though CUIDs are lower
                    },
                    include: includeOptions
                });
            }

            if (!sale || sale.businessId !== businessId) {
                return res.status(404).json({ error: 'Sale not found' });
            }

            return res.json(sale);
        } catch (error) {
            console.error('Get sale by ID error:', error);
            return res.status(500).json({ error: 'Failed to fetch sale' });
        }
    }
}
