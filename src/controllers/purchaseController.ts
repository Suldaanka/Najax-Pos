import { Response } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';
import Decimal from 'decimal.js';
import { Prisma } from '@prisma/client';

export class PurchaseController {
    static async getPurchases(req: AuthRequest, res: Response) {
        try {
            const businessId = (req.query.businessId as string) || req.user?.activeBusinessId;
            const branchId = req.query.branchId as string | undefined;

            if (!businessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const purchases = await prisma.purchase.findMany({
                where: { businessId, ...(branchId ? { branchId } : {}) },
                include: {
                    supplier: true,
                    items: {
                        include: {
                            product: true
                        }
                    }
                },
                orderBy: { date: 'desc' }
            });

            return res.json(purchases);
        } catch (error) {
            console.error('Get purchases error:', error);
            return res.status(500).json({ error: 'Failed to fetch purchases' });
        }
    }

    static async createPurchase(req: AuthRequest, res: Response) {
        try {
            const { supplierId, totalAmount, date, items } = req.body;
            const businessId = req.body.businessId || req.user?.activeBusinessId;
            const effectiveBranchId = req.body.branchId || req.user?.activeBranchId;

            if (!businessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }
            if (!supplierId || !Array.isArray(items) || items.length === 0) {
                return res.status(400).json({ error: 'A supplier and at least one purchase item are required' });
            }
            if (items.some((item: any) =>
                !Number.isFinite(Number(item.quantity)) || Number(item.quantity) <= 0 ||
                !Number.isFinite(Number(item.costPrice)) || Number(item.costPrice) < 0
            )) {
                return res.status(400).json({ error: 'Purchase quantities must be positive and costs must be valid' });
            }

            const result = await prisma.$transaction(async (tx) => {
                // 1. Create the purchase
                const purchase = await tx.purchase.create({
                    data: {
                        businessId,
                        branchId: effectiveBranchId || null,
                        supplierId,
                        totalAmount,
                        date: date ? new Date(date) : new Date(),
                        items: {
                            create: items.map((item: any) => ({
                                productId: item.productId || null,
                                itemName: item.itemName || null,
                                quantity: item.quantity,
                                costPrice: item.costPrice
                            }))
                        }
                    }
                });

                // 2. Update product stock and cost price (only for items with a productId)
                for (const item of items) {
                    if (item.productId) {
                        // Never allow an item id from another business to mutate
                        // its stock during a purchase.
                        const product = await tx.product.findFirst({
                            where: {
                                id: item.productId,
                                businessId,
                                ...(effectiveBranchId ? { branchId: effectiveBranchId } : {}),
                            },
                        });

                        if (!product) {
                            throw new Error('One or more purchase products do not belong to the active business or branch');
                        }

                        const oldStock = new Decimal(product.stockQuantity);
                        const inventoryBranchId = effectiveBranchId || product.branchId;
                        let newStock = oldStock.plus(item.quantity);

                        // Branch-aware screens read InventoryLevel. Update that
                        // ledger first, then derive the legacy product total from
                        // all branch levels so the two representations cannot
                        // drift after a purchase.
                        if (inventoryBranchId) {
                            const currentLevel = await tx.inventoryLevel.findUnique({
                                where: {
                                    productId_branchId: {
                                        productId: item.productId,
                                        branchId: inventoryBranchId,
                                    },
                                },
                            });
                            const oldBranchStock = new Decimal(currentLevel?.stockQuantity ?? 0);
                            const newBranchStock = oldBranchStock.plus(item.quantity);

                            await tx.inventoryLevel.upsert({
                                where: {
                                    productId_branchId: {
                                        productId: item.productId,
                                        branchId: inventoryBranchId,
                                    },
                                },
                                create: {
                                    productId: item.productId,
                                    branchId: inventoryBranchId,
                                    stockQuantity: newBranchStock,
                                },
                                update: {
                                    stockQuantity: newBranchStock,
                                },
                            });

                            const levels = await tx.inventoryLevel.findMany({
                                where: { productId: item.productId },
                                select: { stockQuantity: true },
                            });
                            newStock = levels.reduce(
                                (sum, level) => sum.plus(level.stockQuantity),
                                new Decimal(0),
                            );
                        }

                        await tx.product.update({
                            where: { id: item.productId },
                            data: {
                                stockQuantity: newStock,
                                costPrice: item.costPrice,
                            },
                        });

                        await tx.stockLog.create({
                            data: {
                                businessId,
                                branchId: inventoryBranchId || null,
                                productId: item.productId,
                                type: 'PURCHASE',
                                quantity: item.quantity,
                                oldStock,
                                newStock,
                                reference: purchase.id,
                                note: `Purchase from ${purchase.supplierId.slice(-5).toUpperCase()}`,
                            },
                        });
                    }
                }

                return purchase;
            });

            return res.status(201).json(result);
        } catch (error) {
            console.error('Create purchase error:', error);
            return res.status(500).json({ error: 'Failed to create purchase' });
        }
    }

    static async deletePurchase(req: AuthRequest, res: Response) {
        try {
            const { id } = req.params;

            // In a real system, you might want to decide if deleting a purchase should revert stock
            // For now, mirroring common patterns of just deleting the record
            await prisma.$transaction([
                prisma.purchaseItem.deleteMany({ where: { purchaseId: id as string } }),
                prisma.purchase.delete({ where: { id: id as string } })
            ]);

            return res.status(204).send();
        } catch (error) {
            console.error('Delete purchase error:', error);
            return res.status(500).json({ error: 'Failed to delete purchase' });
        }
    }
}
