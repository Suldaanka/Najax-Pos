import {resolveProductUnit,validateQuantity} from '@najax/shared/unit-policy';
import {assertBranch} from '../services/unitScope';
import { createTransfer, completeTransfer } from '../services/productTransfer';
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

    static async updateBranch(req: AuthRequest, res: Response) {
        try {
            const { id } = req.params as { id: string };
            const businessId = req.user?.activeBusinessId;
            if (!businessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const branch = await prisma.branch.findFirst({ where: { id, businessId } });
            if (!branch) {
                return res.status(404).json({ error: 'Branch not found' });
            }

            const { name, address, phone } = req.body ?? {};
            const data: { name?: string; address?: string | null; phone?: string | null } = {};
            if (name !== undefined) {
                if (typeof name !== 'string' || !name.trim()) {
                    return res.status(400).json({ error: 'Branch name is required' });
                }
                data.name = name.trim();
            }
            if (address !== undefined) data.address = typeof address === 'string' && address.trim() ? address.trim() : null;
            if (phone !== undefined) data.phone = typeof phone === 'string' && phone.trim() ? phone.trim() : null;

            const updated = await prisma.branch.update({ where: { id }, data });

            await AuditService.logAction(
                businessId,
                req.user.id,
                AuditAction.UPDATE,
                'BRANCH',
                id,
                `Updated branch: ${branch.name}${data.name && data.name !== branch.name ? ` → ${data.name}` : ''}`
            );

            return res.json(updated);
        } catch (error) {
            console.error('Update branch error:', error);
            return res.status(500).json({ error: 'Failed to update branch' });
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
            const transfer = await prisma.$transaction(async tx => {
                const draft = await createTransfer(tx, req.user, { ...req.body, items: [{ productId: req.body.productId, quantity: req.body.quantity, productUnitId: req.body.productUnitId, unitName: req.body.unitName }] });
                return completeTransfer(tx, req.user, draft.id);
            }, { timeout: 30000, maxWait: 10000 });
            return res.json(transfer);
        } catch (error: any) { return res.status(400).json({ error: error.message }); }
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
                await assertBranch(tx,req.user,branchId);
                const out: typeof accepted = [];
                for (const { source, openingStock } of accepted) {
                    const current = await tx.product.findUniqueOrThrow({where:{id:source.id},include:{units:true}});
                    validateQuantity(openingStock,resolveProductUnit(current),{allowZero:true});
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
                            measurementKind: source.measurementKind,
                            baseUnit: source.baseUnit,
                            purchaseUnitName: source.purchaseUnitName,
                            purchaseUnitQuantity: source.purchaseUnitQuantity,
                            unitId: source.unitId,
                            units:{create:current.units.map(({id,productId,...u})=>({...u,barcode:null}))},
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

    static async deleteBranch(req: AuthRequest, res: Response) {
        try {
            const { id } = req.params as { id: string };
            const businessId = req.user?.activeBusinessId;
            if (!businessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const branch = await prisma.branch.findFirst({ where: { id, businessId } });
            if (!branch) {
                return res.status(404).json({ error: 'Branch not found' });
            }
            if (branch.isMain) {
                return res.status(409).json({ error: 'The main branch cannot be deleted.' });
            }

            const [products, sales, purchases, expenses, loans, members] = await Promise.all([
                prisma.product.count({ where: { branchId: id, businessId } }),
                prisma.sale.count({ where: { branchId: id, businessId } }),
                prisma.purchase.count({ where: { branchId: id, businessId } }),
                prisma.expense.count({ where: { branchId: id, businessId } }),
                prisma.loan.count({ where: { branchId: id, businessId } }),
                prisma.businessMember.count({ where: { branchId: id, businessId } }),
            ]);
            if (products + sales + purchases + expenses + loans + members > 0) {
                return res.status(409).json({
                    error: 'This branch still has products, transactions, or assigned staff, so it cannot be deleted.',
                });
            }

            await prisma.$transaction(async (tx) => {
                await tx.inventoryLevel.deleteMany({ where: { branchId: id } });
                await tx.inventoryLot.deleteMany({ where: { branchId: id } });
                await tx.branch.delete({ where: { id } });
            });

            await AuditService.logAction(
                businessId,
                req.user.id,
                AuditAction.DELETE,
                'BRANCH',
                branch.id,
                `Deleted branch: ${branch.name}`
            );

            return res.status(204).send();
        } catch (error) {
            console.error('Delete branch error:', error);
            return res.status(500).json({ error: 'Failed to delete branch' });
        }
    }
}
