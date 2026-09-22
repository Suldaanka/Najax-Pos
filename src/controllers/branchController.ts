import { Response } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';
import Decimal from 'decimal.js';
import { AuditAction, Prisma } from '@prisma/client';
import { AuditService } from '../services/auditService';
import { SubscriptionService } from '../services/subscriptionService';

export class BranchController {
    static async createBranch(req: AuthRequest, res: Response) {
        try {
            const { name, address, phone, isMain } = req.body;
            const user = await prisma.user.findUnique({
                where: { id: req.user.id }
            });

            if (!user?.activeBusinessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            // Enforce branch limits
            const branchCheck = await SubscriptionService.canCreateBranch(user.activeBusinessId);
            if (!branchCheck.allowed) {
                return res.status(403).json({ error: branchCheck.message || 'Branch limit reached for your plan.' });
            }

            const branch = await prisma.branch.create({
                data: {
                    businessId: user.activeBusinessId,
                    name,
                    address,
                    phone,
                    isMain: isMain || false,
                }
            });

            await AuditService.logAction(
                user.activeBusinessId,
                user.id,
                AuditAction.CREATE,
                'BRANCH',
                branch.id,
                `Created branch: ${name}`
            );

            return res.status(201).json(branch);
        } catch (error) {
            console.error('Create branch error:', error);
            return res.status(500).json({ error: 'Failed to create branch' });
        }
    }

    static async getBranches(req: AuthRequest, res: Response) {
        try {
            const user = await prisma.user.findUnique({
                where: { id: req.user.id }
            });

            if (!user?.activeBusinessId) {
                return res.json([]);
            }

            const branches = await prisma.branch.findMany({
                where: { businessId: user.activeBusinessId },
                include: {
                    manager: { select: { id: true, name: true } },
                    _count: {
                        select: {
                            staff: true,
                            inventoryLevels: true,
                            products: true,
                        },
                    },
                },
            });

            return res.json(branches);
        } catch (error) {
            console.error('Get branches error:', error);
            return res.status(500).json({ error: 'Failed to fetch branches' });
        }
    }

    static async transferStock(req: AuthRequest, res: Response) {
        try {
            const { productId, fromBranchId, toBranchId, quantity, note } = req.body;
            const user = await prisma.user.findUnique({
                where: { id: req.user.id }
            });

            if (!user?.activeBusinessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const qty = new Decimal(quantity);

            // Reuse the bulk pre-fetch + auto-clone + balanced
            // transactions pattern from StockTransferController so the
            // old `/api/branches/transfer` endpoint used by the
            // products page behaves identically to the dedicated
            // stock-transfers flow (Phase 2 — products are
            // branch-scoped; transfer auto-clones the destination).
            const result = await prisma.$transaction(async (tx) => {
                const [sourceProduct, sourceInventory, targetClone] = await Promise.all([
                    tx.product.findUnique({ where: { id: productId } }),
                    tx.inventoryLevel.findUnique({
                        where: {
                            productId_branchId: { productId, branchId: fromBranchId },
                        },
                    }),
                    tx.product.findFirst({
                        where: {
                            businessId: user.activeBusinessId!,
                            branchId: toBranchId,
                            sourceProductId: productId,
                        },
                    }),
                ]);
                if (!sourceProduct) throw new Error('Source product not found');
                if (
                    !sourceInventory ||
                    new Decimal(sourceInventory.stockQuantity).lt(qty)
                ) {
                    throw new Error('Insufficient stock in source branch');
                }

                // Auto-clone the destination product if missing.
                let targetProductId: string;
                if (targetClone) {
                    targetProductId = targetClone.id;
                } else {
                    const clone = await tx.product.create({
                        data: {
                            businessId: user.activeBusinessId!,
                            branchId: toBranchId,
                            sourceBranchId: fromBranchId,
                            sourceProductId: sourceProduct.id,
                            name: sourceProduct.name,
                            categoryId: sourceProduct.categoryId,
                            brandId: sourceProduct.brandId,
                            description: sourceProduct.description,
                            piecesPerCarton: sourceProduct.piecesPerCarton,
                            piecesPerBag: sourceProduct.piecesPerBag,
                            costPrice: sourceProduct.costPrice,
                            sellingPrice: sourceProduct.sellingPrice,
                            wholesalePrice: sourceProduct.wholesalePrice,
                            minWholesaleQty: sourceProduct.minWholesaleQty,
                            lowStockThreshold: sourceProduct.lowStockThreshold,
                            unit: sourceProduct.unit,
                            barcode: null,
                            stockQuantity: new Prisma.Decimal(0),
                        },
                    });
                    targetProductId = clone.id;
                }

                // Decrement source inventory + product.stockQuantity
                // + log it.
                const newSourceStock = sourceInventory.stockQuantity.minus(qty);
                await Promise.all([
                    tx.inventoryLevel.update({
                        where: { id: sourceInventory.id },
                        data: { stockQuantity: newSourceStock },
                    }),
                    tx.product.update({
                        where: { id: productId },
                        data: { stockQuantity: newSourceStock },
                    }),
                ]);
                await tx.stockLog.create({
                    data: {
                        businessId: user.activeBusinessId!,
                        branchId: fromBranchId,
                        productId,
                        type: 'TRANSFER',
                        quantity: new Prisma.Decimal(qty.negated().toString()),
                        oldStock: sourceInventory.stockQuantity,
                        newStock: newSourceStock,
                        note: `Transfer out to branch ${toBranchId}. ${note ?? ''}`,
                    },
                });

                // Increment destination inventory + product.stockQuantity
                // + log it.
                const dest = await tx.inventoryLevel.upsert({
                    where: {
                        productId_branchId: {
                            productId: targetProductId,
                            branchId: toBranchId,
                        },
                    },
                    create: {
                        productId: targetProductId,
                        branchId: toBranchId,
                        stockQuantity: qty,
                    },
                    update: { stockQuantity: { increment: qty } },
                });
                await tx.product.update({
                    where: { id: targetProductId },
                    data: { stockQuantity: dest.stockQuantity },
                });
                await tx.stockLog.create({
                    data: {
                        businessId: user.activeBusinessId!,
                        branchId: toBranchId,
                        productId: targetProductId,
                        type: 'TRANSFER',
                        quantity: qty,
                        oldStock: dest.stockQuantity.minus(qty),
                        newStock: dest.stockQuantity,
                        note: `Transfer in from branch ${fromBranchId}. ${note ?? ''}`,
                    },
                });

                return {
                    fromBranchId,
                    toBranchId,
                    quantity: qty.toString(),
                    targetProductId,
                    autoCloned: !targetClone,
                };
            }, { timeout: 30_000, maxWait: 5_000 });

            return res.json(result);
        } catch (error: any) {
            console.error('Transfer stock error:', error);
            return res.status(400).json({ error: error.message || 'Failed to transfer stock' });
        }
    }

    static async setMainBranch(req: AuthRequest, res: Response) {
        try {
            const { id } = req.params as { id: string };
            const user = await prisma.user.findUnique({
                where: { id: req.user.id }
            });

            if (!user?.activeBusinessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            await prisma.$transaction([
                prisma.branch.updateMany({
                    where: { businessId: user.activeBusinessId, isMain: true },
                    data: { isMain: false }
                }),
                prisma.branch.update({
                    where: { id },
                    data: { isMain: true }
                })
            ]);

            return res.json({ message: 'Main branch updated successfully' });
        } catch (error) {
            console.error('Set main branch error:', error);
            return res.status(500).json({ error: 'Failed to set main branch' });
        }
    }

    /**
     * Import a curated list of products into a branch.
     *
     * Product IMPORT does NOT move stock from another branch — it only
     * makes the product AVAILABLE in the target branch by creating a
     * zero-quantity InventoryLevel row. The cashier can then sell from
     * it; opening stock may be entered via the optional `openingStock`
     * field on each item (spec §1.3, §4, §5).
     */
    static async importProducts(req: AuthRequest, res: Response) {
        try {
            const { id: branchId } = req.params as { id: string };
            const user = await prisma.user.findUnique({
                where: { id: req.user.id }
            });
            if (!user?.activeBusinessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const { items } = req.body as {
                items: Array<{ productId: string; openingStock?: number }>;
            };
            if (!Array.isArray(items) || items.length === 0) {
                return res.status(400).json({ error: 'items array is required' });
            }

            const branch = await prisma.branch.findFirst({
                where: { id: branchId, businessId: user.activeBusinessId },
            });
            if (!branch) return res.status(404).json({ error: 'Branch not found' });

            // Phase 2: products are branch-scoped. Importing a product
            // CLONES the source product's definition into a NEW product
            // record owned by the target branch. The source branch's
            // stock is not touched.
            const sourceBranch = await prisma.branch.findFirst({
                where: {
                    businessId: user.activeBusinessId,
                    ...(branchId === req.user?.activeBranchId
                        ? {}
                        : { id: branchId }),
                },
            });
            const productIds = items.map((i) => i.productId);
            const sourceProducts = await prisma.product.findMany({
                where: {
                    id: { in: productIds },
                    businessId: user.activeBusinessId,
                },
            });
            // Source must come from a single branch — we let the caller
            // explicitly pick it via query param `?sourceBranchId=…`,
            // otherwise we read from the active branch.
            const callerSource =
                (req.query.sourceBranchId as string) ||
                (req.body?.sourceBranchId as string) ||
                req.user?.activeBranchId;
            const validIds = new Set(
                sourceProducts
                    .filter((p) => !callerSource || p.branchId === callerSource)
                    .map((p) => p.id),
            );
            const skipped: string[] = [];
            const accepted: Array<{
                source: typeof sourceProducts[number];
                openingStock: number;
            }> = [];

            for (const item of items) {
                const source = sourceProducts.find((p) => p.id === item.productId);
                if (!source || !validIds.has(item.productId)) {
                    skipped.push(item.productId);
                    continue;
                }
                const openingStock = Number(item.openingStock ?? 0);
                if (!Number.isFinite(openingStock) || openingStock < 0) {
                    skipped.push(item.productId);
                    continue;
                }
                accepted.push({ source, openingStock });
            }

            // Each accepted item becomes a new Product record owned by
            // the target branch, with a fresh InventoryLevel row.
            // Done inside a single transaction so partial imports don't
            // leave half-cloned catalogs.
            const cloned = await prisma.$transaction(async (tx) => {
                const out: typeof accepted = [];
                for (const { source, openingStock } of accepted) {
                    const newProduct = await tx.product.create({
                        data: {
                            businessId: user.activeBusinessId!,
                            branchId,
                            sourceBranchId: source.branchId,
                            sourceProductId: source.id,
                            name: source.name,
                            categoryId: source.categoryId,
                            brandId: source.brandId,
                            barcode: null,
                            description: source.description,
                            piecesPerCarton: source.piecesPerCarton,
                            piecesPerBag: source.piecesPerBag,
                            costPrice: source.costPrice,
                            sellingPrice: source.sellingPrice,
                            wholesalePrice: source.wholesalePrice,
                            minWholesaleQty: source.minWholesaleQty,
                            lowStockThreshold: source.lowStockThreshold,
                            unit: source.unit,
                            stockQuantity: new Prisma.Decimal(openingStock),
                        },
                    });
                    await tx.inventoryLevel.create({
                        data: {
                            productId: newProduct.id,
                            branchId,
                            stockQuantity: new Prisma.Decimal(openingStock),
                        },
                    });
                    if (openingStock > 0) {
                        await tx.stockLog.create({
                            data: {
                                businessId: user.activeBusinessId!,
                                branchId,
                                productId: newProduct.id,
                                type: 'ADJUSTMENT',
                                quantity: new Prisma.Decimal(openingStock),
                                oldStock: new Prisma.Decimal(0),
                                newStock: new Prisma.Decimal(openingStock),
                                note: `Import opening stock (cloned from ${source.name})`,
                            },
                        });
                    }
                    out.push({ source, openingStock });
                }
                return out;
            });
            const ops = cloned;

            await AuditService.logAction(
                user.activeBusinessId,
                user.id,
                AuditAction.CREATE,
                'BRANCH_PRODUCT',
                branchId,
                `Imported ${accepted.length} product(s) into branch ${branch.name} (${skipped.length} skipped)`
            );

            return res.json({
                imported: accepted.length,
                skipped,
                inventoryLevels: ops,
            });
        } catch (error: any) {
            console.error('Import products error:', error);
            return res.status(400).json({ error: error.message || 'Failed to import products' });
        }
    }

    /**
     * List products from OTHER branches that the given branch could
     * import (clone) into its own catalog. Phase 2: products are
     * branch-scoped, so "available" means "exists in another branch
     * of the same business and not yet cloned into this one".
     *
     * Query params:
     *   sourceBranchId? — limit to a specific source branch (defaults
     *                     to the user's active branch).
     */
    static async availableProducts(req: AuthRequest, res: Response) {
        try {
            const { id: branchId } = req.params as { id: string };
            const user = await prisma.user.findUnique({
                where: { id: req.user.id }
            });
            if (!user?.activeBusinessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const callerSource = (req.query.sourceBranchId as string) ||
                req.user?.activeBranchId;

            const products = await prisma.product.findMany({
                where: {
                    businessId: user.activeBusinessId,
                    branchId: callerSource,
                },
                select: {
                    id: true,
                    name: true,
                    barcode: true,
                    sellingPrice: true,
                    costPrice: true,
                    stockQuantity: true,
                    category: { select: { id: true, name: true } },
                },
                orderBy: { name: 'asc' },
            });

            return res.json({ sourceBranchId: callerSource, products });
        } catch (error) {
            console.error('Available products error:', error);
            return res.status(500).json({ error: 'Failed to fetch available products' });
        }
    }
}
