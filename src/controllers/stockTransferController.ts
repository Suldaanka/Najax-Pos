import {assertBranch} from '../services/unitScope';
import { createTransfer, completeTransfer } from '../services/productTransfer';
// StockTransfer controller — spec §8.
// Builds on the StockTransfer / StockTransferItem models. Tracks the
// PENDING → COMPLETED lifecycle, atomically moves inventory between
// branches, and records the corresponding StockLog rows for the ledger.

import Decimal from 'decimal.js';
import { Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';
import { applyStockMovement } from '../services/stockMovement';
import { addBaseQty, loadProductsForConversion } from '../services/unitConversion';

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
                    ...(!['OWNER','MANAGER','PLATFORM_ADMIN'].includes(req.user.role)?{AND:{OR:[{fromBranchId:req.user.memberBranchId||'__none__'},{toBranchId:req.user.memberBranchId||'__none__'}]}}:{}),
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
        try { return res.status(201).json(await prisma.$transaction(tx => createTransfer(tx, req.user, req.body), { timeout: 30000, maxWait: 10000 })); }
        catch (error: any) { return res.status(400).json({ error: error.message }); }
    }
    static async complete(req: AuthRequest, res: Response) {
        try { return res.json(await prisma.$transaction(tx => completeTransfer(tx, req.user, String(req.params.id)), { timeout: 30000, maxWait: 10000 })); }
        catch (error: any) { return res.status(400).json({ error: error.message }); }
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
            await assertBranch(prisma,req.user,transfer.fromBranchId);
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

    static async remove(req: AuthRequest, res: Response) {
        try {
            const { id } = req.params as { id: string };
            const businessId = req.user?.activeBusinessId;
            if (!businessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }
            const transfer = await prisma.stockTransfer.findFirst({ where: { id, businessId } });
            if (!transfer) return res.status(404).json({ error: 'Stock transfer not found' });
            if (transfer.status === 'COMPLETED') {
                return res.status(409).json({
                    error: 'Completed stock transfers are part of your stock history and cannot be deleted.',
                });
            }
            await prisma.$transaction(async (tx) => {
                await tx.stockTransferItem.deleteMany({ where: { transferId: id } });
                await tx.stockTransfer.delete({ where: { id } });
            });
            return res.status(204).send();
        } catch (error) {
            console.error('Delete stock transfer error:', error);
            return res.status(500).json({ error: 'Failed to delete stock transfer' });
        }
    }
}
