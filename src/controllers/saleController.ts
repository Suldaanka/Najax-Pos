import { Response } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';
import Decimal from 'decimal.js';
import { Prisma, AuditAction } from '@prisma/client';
import { AuditService } from '../services/auditService';
import { loadProductsForConversion, toBaseUnit, findUnit } from '../services/unitConversion';

export class SaleController {
    static async createSale(req: AuthRequest, res: Response) {
        try {
            const { customerId, totalAmount, paymentMethod, items, discountPercentage, paymentCurrency, exchangeRate, paidAmountShiling, branchId } = req.body;
            console.log('Create sale request received:', { customerId, totalAmount, paymentMethod, items_count: items?.length, branchId });

            const user = await prisma.user.findUnique({
                where: { id: req.user.id }
            });

            // Resolve active business ID with fallbacks
            let activeBusinessId = req.body.businessId || user?.activeBusinessId || req.user?.activeBusinessId;
            if (!activeBusinessId && user?.id) {
                const membership = await prisma.businessMember.findFirst({
                    where: { userId: user.id },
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
            let targetBranchId: string | null = (branchId && branchId !== 'all' && branchId !== 'null' && branchId !== 'undefined') ? branchId : null;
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
            else mappedPaymentMethod = 'OTHER';

            const isLoan = rawMethod.toLowerCase() === 'loan' || normalizedMethod === 'LOAN';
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
                if (isNaN(qty) || qty <= 0) {
                    return res.status(400).json({ error: `Invalid quantity for item: ${item.productId}` });
                }
                if (isNaN(price) || price < 0) {
                    return res.status(400).json({ error: `Invalid price for item: ${item.productId}` });
                }
            }

            // Validate products exist
            const productIds = items.map((i: any) => i.productId);
            const dbProducts = await prisma.product.findMany({
                where: { id: { in: productIds } }
            });
            const productMap = new Map(dbProducts.map(p => [p.id, p]));

            for (const item of items) {
                if (!productMap.has(item.productId)) {
                    return res.status(400).json({ error: `Product not found in inventory: ${item.productId}` });
                }
            }

            const [productsForConversion, businessUnits] = await Promise.all([
                loadProductsForConversion(productIds),
                prisma.unit.findMany({ where: { businessId: activeBusinessId } }),
            ]);

            const normalizedItems = items.map((item: any) => {
                const product = productsForConversion.get(item.productId);
                const unit = product
                    ? product.units.find((candidate: any) => candidate.id === item.productUnitId)
                        ?? findUnit(product, item.unitName)
                    : null;

                let unitMultiplier = 1;
                if (item.baseUnitQty && Number(item.baseUnitQty) > 0) {
                    unitMultiplier = Number(item.baseUnitQty);
                } else if (unit && unit.baseUnitQty) {
                    unitMultiplier = Number(unit.baseUnitQty);
                } else if (item.unitName) {
                    const norm = String(item.unitName).toLowerCase();
                    const busUnit = businessUnits.find(
                        (u) =>
                            u.id === item.productUnitId ||
                            u.name.toLowerCase() === norm ||
                            u.code.toLowerCase() === norm
                    );
                    if (busUnit && busUnit.unitCount) {
                        unitMultiplier = Number(busUnit.unitCount);
                    } else if ((norm === 'carton' || norm === 'ctn') && product?.piecesPerCarton) {
                        unitMultiplier = Number(product.piecesPerCarton);
                    } else if ((norm === 'bag' || norm === 'pk') && product?.piecesPerBag) {
                        unitMultiplier = Number(product.piecesPerBag);
                    } else if (product) {
                        const converted = toBaseUnit(product, 1, item.unitName);
                        if (converted > 0) unitMultiplier = converted;
                    }
                }

                const baseQty = Number(item.quantity) * unitMultiplier;

                return {
                    ...item,
                    baseQty,
                    productUnitId: unit?.id ?? item.productUnitId ?? null,
                    unitName: unit?.name ?? item.unitName ?? product?.unit ?? null,
                };
            });

            const numTotal = Number(totalAmount);
            if (isNaN(numTotal) || numTotal < 0) {
                return res.status(400).json({ error: 'Invalid total amount' });
            }
            const numDiscount = Number(discountPercentage) || 0;
            const numExchangeRate = exchangeRate ? Number(exchangeRate) : null;
            const numPaidShiling = paidAmountShiling ? Number(paidAmountShiling) : null;
            const requestedPaidAmount = Number(req.body.paidAmount);
            const salePaidAmount = isLoan && Number.isFinite(requestedPaidAmount)
                ? Math.min(Math.max(requestedPaidAmount, 0), numTotal)
                : isLoan ? 0 : numTotal;
            const loanAmount = Math.max(0, numTotal - salePaidAmount);

            const result = await prisma.$transaction(async (tx) => {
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
                                quantity: new Decimal(Number(item.quantity)),
                                    baseQty: new Decimal(Number(item.baseQty)),
                                    productUnitId: item.productUnitId,
                                    unitName: item.unitName,
                                    price: new Decimal(Number(item.price)),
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
                        (map.get(item.productId) ?? new Decimal(0)).plus(new Decimal(Number(item.baseQty))),
                    );
                    return map;
                }, new Map<string, Decimal>());
                const productNewStocks = Array.from(baseQtyByProduct.entries()).map(([productId, baseQty]) => {
                    const oldStock = productStockMap.get(productId) ?? new Decimal(0);
                    const newStock = oldStock.minus(baseQty);
                    return { id: productId, oldStock, stockQuantity: newStock };
                });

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
                            quantity: p.quantity,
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
                `Created sale for $${numTotal} via ${rawMethod}`
            );

            return res.status(201).json(result);
        } catch (error) {
            console.error('Create sale error details:', error);
            return res.status(500).json({
                error: 'Failed to create sale',
                details: error instanceof Error ? error.message : String(error)
            });
        }
    }

    static async getSales(req: AuthRequest, res: Response) {
        try {
            const { branchId } = req.query as { branchId?: string };
            const businessId = (req.query.businessId as string) || req.user?.activeBusinessId;

            if (!businessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const where: any = { businessId };
            if (branchId) {
                where.branchId = branchId;
            }

            const sales = await prisma.sale.findMany({
                where,
                include: {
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
                },
                orderBy: { createdAt: 'desc' }
            });

            return res.json(sales);
        } catch (error) {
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

            await prisma.$transaction(async (tx) => {
                // Restock inventory for each sale item
                for (const item of sale.items) {
                    if (sale.branchId) {
                        const inventory = await tx.inventoryLevel.findUnique({
                            where: { productId_branchId: { productId: item.productId, branchId: sale.branchId } }
                        });
                        const oldStock = inventory ? inventory.stockQuantity : new Decimal(0);
                        const newStock = oldStock.plus(item.quantity);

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
                                quantity: item.quantity,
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
                            const newStock = oldStock.plus(item.quantity);
                            await tx.product.update({
                                where: { id: item.productId },
                                data: { stockQuantity: newStock }
                            });

                            await tx.stockLog.create({
                                data: {
                                    businessId: activeBusinessId,
                                    productId: item.productId,
                                    type: 'RETURN',
                                    quantity: item.quantity,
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
            const businessId = (req.query.businessId as string) || req.user?.activeBusinessId;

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
