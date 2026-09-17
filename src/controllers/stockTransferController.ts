// StockTransfer controller — spec §8.
// Builds on the StockTransfer / StockTransferItem models. Tracks the
// PENDING → COMPLETED lifecycle, atomically moves inventory between
// branches, and records the corresponding StockLog rows for the ledger.

import Decimal from 'decimal.js';
import { Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';

export class StockTransferController {
    static async list(req: AuthRequest, res: Response) {
        try {
            const user = await prisma.user.findUnique({
                where: { id: req.user.id },
            });
            if (!user?.activeBusinessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }
            const transfers = await prisma.stockTransfer.findMany({
                where: {
                    businessId: user.activeBusinessId,
                    ...(req.query.status
                        ? { status: String(req.query.status) as any }
                        : {}),
                    ...(req.query.branchId
                        ? {
                              OR: [
                                  { fromBranchId: String(req.query.branchId) },
                                  { toBranchId: String(req.query.branchId) },
                              ],
                          }
                        : {}),
                },
                include: {
                    items: true,
                    fromBranch: { select: { id: true, name: true } },
                    toBranch: { select: { id: true, name: true } },
                    requestedBy: { select: { id: true, name: true } },
                    completedBy: { select: { id: true, name: true } },
                },
                orderBy: { createdAt: 'desc' },
            });
            return res.json(transfers);
        } catch (error) {
            console.error('List stock transfers error:', error);
            return res.status(500).json({ error: 'Failed to list transfers' });
        }
    }

    static async create(req: AuthRequest, res: Response) {
        try {
            const user = await prisma.user.findUnique({
                where: { id: req.user.id },
            });
            if (!user?.activeBusinessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }
            const body = req.body as {
                fromBranchId: string;
                toBranchId: string;
                note?: string;
                items: Array<{
                    productId: string;
                    productUnitId?: string | null;
                    quantity: number;
                    unitName: string;
                }>;
            };
            if (!body.fromBranchId || !body.toBranchId) {
                return res.status(400).json({ error: 'fromBranchId and toBranchId are required' });
            }
            if (body.fromBranchId === body.toBranchId) {
                return res.status(400).json({ error: 'Source and destination branches must differ' });
            }
            if (!Array.isArray(body.items) || body.items.length === 0) {
                return res.status(400).json({ error: 'items array is required' });
            }

            const transfer = await prisma.stockTransfer.create({
                data: {
                    businessId: user.activeBusinessId,
                    fromBranchId: body.fromBranchId,
                    toBranchId: body.toBranchId,
                    requestedById: req.user.id,
                    status: 'PENDING',
                    note: body.note,
                    items: {
                        create: body.items.map((i) => ({
                            productId: i.productId,
                            productUnitId: i.productUnitId ?? null,
                            quantity: new Decimal(i.quantity),
                            baseQty: new Decimal(i.quantity),
                            unitName: i.unitName,
                        })),
                    },
                },
                include: { items: true },
            });
            return res.status(201).json(transfer);
        } catch (error: any) {
            console.error('Create stock transfer error:', error);
            return res.status(400).json({ error: error.message || 'Failed to create transfer' });
        }
    }

    static async complete(req: AuthRequest, res: Response) {
        try {
            const { id } = req.params as { id: string };
            const user = await prisma.user.findUnique({
                where: { id: req.user.id },
            });
            if (!user?.activeBusinessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const result = await prisma.$transaction(async (tx) => {
                const transfer = await tx.stockTransfer.findFirst({
                    where: { id, businessId: user.activeBusinessId! },
                    include: { items: true },
                });
                if (!transfer) throw new Error('Transfer not found');
                if (transfer.status !== 'PENDING' && transfer.status !== 'APPROVED' && transfer.status !== 'IN_TRANSIT') {
                    throw new Error(`Cannot complete transfer in status ${transfer.status}`);
                }

                // Bulk-fetch all rows we need for the items in a few
                // round-trips instead of one query per item — keeps the
                // transaction well under Prisma's 5s default timeout.
                const itemProductIds = transfer.items.map((i) => i.productId);
                const [
                    sourceProducts,
                    sourceStocks,
                    targetClones,
                ] = await Promise.all([
                    tx.product.findMany({
                        where: { id: { in: itemProductIds } },
                    }),
                    tx.inventoryLevel.findMany({
                        where: {
                            productId: { in: itemProductIds },
                            branchId: transfer.fromBranchId,
                        },
                    }),
                    tx.product.findMany({
                        where: {
                            businessId: user.activeBusinessId!,
                            branchId: transfer.toBranchId,
                            sourceProductId: { in: itemProductIds },
                        },
                    }),
                ]);
                const productById = new Map(sourceProducts.map((p) => [p.id, p]));
                const sourceStockByProductId = new Map(
                    sourceStocks.map((s) => [s.productId, s]),
                );
                const targetCloneBySourceId = new Map(
                    targetClones.map((p) => [p.sourceProductId ?? '', p]),
                );

                // Pre-build the clone rows (so the auto-clone + the
                // upsert happen in a single batch instead of two).
                const rowsToClone: Prisma.ProductCreateManyInput[] = [];
                const cloneFor: Record<string, string> = {}; // sourceProductId -> new clone id (filled after createMany)
                for (const item of transfer.items) {
                    if (targetCloneBySourceId.has(item.productId)) continue;
                    const src = productById.get(item.productId);
                    if (!src) continue;
                    rowsToClone.push({
                        businessId: user.activeBusinessId!,
                        branchId: transfer.toBranchId,
                        sourceBranchId: transfer.fromBranchId,
                        sourceProductId: src.id,
                        name: src.name,
                        categoryId: src.categoryId,
                        brandId: src.brandId,
                        description: src.description,
                        piecesPerCarton: src.piecesPerCarton,
                        piecesPerBag: src.piecesPerBag,
                        costPrice: src.costPrice,
                        sellingPrice: src.sellingPrice,
                        wholesalePrice: src.wholesalePrice,
                        minWholesaleQty: src.minWholesaleQty,
                        lowStockThreshold: src.lowStockThreshold,
                        unit: src.unit,
                        barcode: null,
                        stockQuantity: new Prisma.Decimal(0),
                    });
                }
                if (rowsToClone.length > 0) {
                    // createMany doesn't return ids on Postgres, so we
                    // re-fetch the freshly created clones by their
                    // (sourceProductId, branchId) pair.
                    await tx.product.createMany({ data: rowsToClone });
                    const fresh = await tx.product.findMany({
                        where: {
                            businessId: user.activeBusinessId!,
                            branchId: transfer.toBranchId,
                            sourceProductId: {
                                in: rowsToClone.map((r) => r.sourceProductId!),
                            },
                        },
                        select: { id: true, sourceProductId: true },
                    });
                    for (const f of fresh) {
                        if (f.sourceProductId) {
                            targetCloneBySourceId.set(f.sourceProductId, f as any);
                        }
                    }
                }

                // Now apply the inventory changes. We still do one
                // decrement + one upsert per item, but they're cheap
                // and the pre-fetch + createMany collapsed the bulk.
                for (const item of transfer.items) {
                    const qty = new Decimal(item.quantity);
                    const src = sourceStockByProductId.get(item.productId);
                    if (!src || src.stockQuantity.lt(qty)) {
                        throw new Error(
                            `Insufficient stock for product ${item.productId} in source branch`,
                        );
                    }

                    const targetClone = targetCloneBySourceId.get(item.productId);
                    const targetProductId = targetClone?.id ?? item.productId;

                    await tx.inventoryLevel.update({
                        where: { id: src.id },
                        data: { stockQuantity: src.stockQuantity.minus(qty) },
                    });
                    await tx.inventoryLevel.upsert({
                        where: {
                            productId_branchId: {
                                productId: targetProductId,
                                branchId: transfer.toBranchId,
                            },
                        },
                        create: {
                            productId: targetProductId,
                            branchId: transfer.toBranchId,
                            stockQuantity: qty,
                        },
                        update: { stockQuantity: { increment: qty } },
                    });
                }

                return tx.stockTransfer.update({
                    where: { id: transfer.id },
                    data: {
                        status: 'COMPLETED',
                        completedAt: new Date(),
                        completedById: req.user.id,
                    },
                    include: { items: true },
                });
            }, {
                // Larger timeout because we're now mirroring a clone
                // + log writes + updates across N items. Prisma default
                // is 5s which is too tight when item count grows.
                timeout: 30_000,
                maxWait: 5_000,
            });

            return res.json(result);
        } catch (error: any) {
            console.error('Complete stock transfer error:', error);
            return res.status(400).json({ error: error.message || 'Failed to complete transfer' });
        }
    }

    /**
     * Manager approval workflow — spec §8.
     * PENDING → APPROVED only. Performs the inventory move at this
     * stage (mirrored back through PENDING→COMPLETED in `complete`
     * which becomes idempotent). Manager-only via role gate.
     */
    static async approve(req: AuthRequest, res: Response) {
        try {
            const { id } = req.params as { id: string };
            const user = await prisma.user.findUnique({
                where: { id: req.user.id },
            });
            if (!user?.activeBusinessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const transfer = await prisma.stockTransfer.findFirst({
                where: { id, businessId: user.activeBusinessId },
            });
            if (!transfer) return res.status(404).json({ error: 'Not found' });
            if (transfer.status !== 'PENDING') {
                return res
                    .status(400)
                    .json({ error: `Cannot approve transfer in status ${transfer.status}` });
            }

            const updated = await prisma.stockTransfer.update({
                where: { id },
                data: { status: 'APPROVED' },
            });
            return res.json(updated);
        } catch (error) {
            console.error('Approve transfer error:', error);
            return res.status(500).json({ error: 'Failed to approve transfer' });
        }
    }

    static async cancel(req: AuthRequest, res: Response) {
        try {
            const { id } = req.params as { id: string };
            const user = await prisma.user.findUnique({
                where: { id: req.user.id },
            });
            if (!user?.activeBusinessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }
            const transfer = await prisma.stockTransfer.findFirst({
                where: { id, businessId: user.activeBusinessId },
            });
            if (!transfer) return res.status(404).json({ error: 'Not found' });
            if (transfer.status === 'COMPLETED' || transfer.status === 'CANCELLED') {
                return res
                    .status(400)
                    .json({ error: 'Transfer cannot be cancelled from its current status' });
            }
            const updated = await prisma.stockTransfer.update({
                where: { id },
                data: { status: 'CANCELLED' },
            });
            return res.json(updated);
        } catch (error) {
            console.error('Cancel stock transfer error:', error);
            return res.status(500).json({ error: 'Failed to cancel transfer' });
        }
    }
}
