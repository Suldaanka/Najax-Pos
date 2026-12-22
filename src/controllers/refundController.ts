import { Response } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';
import Decimal from 'decimal.js';
import { AuditAction, Prisma } from '@prisma/client';
import { AuditService } from '../services/auditService';
import { validateQuantity } from '@najax/shared/unit-policy';
import { assertBranch } from '../services/unitScope';
import { applyStockMovement } from '../services/stockMovement';
import { postRefund } from '../services/financialPosting';

export class RefundController {
    static async processRefund(req: AuthRequest, res: Response) {
        try {
            const businessId = req.user?.activeBusinessId;
            if (!businessId || !Array.isArray(req.body.items) || !req.body.items.length) return res.status(400).json({ error: 'Select a sale and items to refund' });
            const result = await prisma.$transaction(async tx => {
                const saleId = String(req.body.saleId);
                await tx.$queryRaw`SELECT id FROM "Sale" WHERE id = ${saleId} FOR UPDATE`;
                const sale = await tx.sale.findFirst({ where: { id: saleId, businessId }, include: { items: true, refunds: { include: { items: true } } } });
                if (!sale || !sale.branchId) throw new Error('Sale not found in this branch');
                await assertBranch(tx, req.user, sale.branchId);
                const returned = sale.refunds.flatMap(r => r.items);
                const lines: any[] = [];
                let refundCogs = new Decimal(0);
                for (const item of req.body.items) {
                    const matches = sale.items.filter(si => item.saleItemId ? si.id === item.saleItemId : si.productId === item.productId);
                    if (matches.length !== 1) throw new Error('Select the exact original sale line to refund');
                    const line = matches[0];
                    const duplicates = sale.items.filter(si => si.productId === line.productId).length > 1;
                    if (duplicates && returned.some(r => !r.saleItemId && r.productId === line.productId)) throw new Error('Legacy refunds for this multi-unit product need manual review');
                    const previous = [...returned, ...lines].filter(r => r.saleItemId === line.id || (!r.saleItemId && r.productId === line.productId));
                    const alreadyReturned = previous.reduce((sum, r) => sum.plus(r.quantity), new Decimal(0));
                    const quantity = validateQuantity(item.quantity, { name: line.unitName || 'Original unit', quantityKind: line.quantityKind || 'COUNT' });
                    if (quantity.plus(alreadyReturned).gt(line.quantity)) throw new Error('Refund exceeds the unreturned quantity of the original sale line');
                    if (!line.baseUnitName || !line.quantityKind || (line.baseQty == null && line.unitMultiplier == null)) throw new Error('Original conversion was not recorded; review this legacy sale before refunding');
                    const factor = new Decimal(line.unitMultiplier ?? new Decimal(line.baseQty!).div(line.quantity));
                    const unitPrice = new Decimal(line.price).times(new Decimal(1).minus(new Decimal(sale.discountPercentage).div(100)));
                    const previousAmount = previous.reduce((sum,r) => sum.plus(r.amount), new Decimal(0));
                    const amountLeft = unitPrice.times(line.quantity).toDecimalPlaces(2).minus(previousAmount);
                    const amount = Decimal.min(amountLeft, unitPrice.times(quantity).toDecimalPlaces(2));
                    const baseQty = quantity.times(factor);
                    lines.push({ saleItemId: line.id, productId: line.productId, quantity, amount, unitId: line.productUnitId, unitName: line.unitName, baseQty, unitMultiplier: factor, unitPrice, quantityKind: line.quantityKind, baseUnitName: line.baseUnitName });
                    await applyStockMovement(tx, { businessId, branchId: sale.branchId, productId: line.productId, quantity: baseQty, type: 'RETURN', reference: sale.id, note: String(req.body.reason || 'Customer return'), unitName: line.unitName, selectedQuantity: quantity, unitMultiplier: factor, quantityKind: line.quantityKind || 'COUNT', baseUnitName: line.baseUnitName || '' });
                    // Carry the original cost snapshot so the refund reverses
                    // exactly the COGS the sale recognised — never today's cost.
                    if (line.costSnapshot != null) {
                        refundCogs = refundCogs.plus(new Decimal(line.costSnapshot.toString()).times(baseQty).toDecimalPlaces(2));
                    }
                }
                const refund = await tx.refund.create({ data: { businessId, branchId: sale.branchId, saleId: sale.id, staffId: req.user.id, reason: req.body.reason, totalAmount: lines.reduce((sum, item) => sum.plus(item.amount), new Decimal(0)), items: { create: lines } }, include: { items: true } });

                // Reverse revenue and COGS in the same transaction as the
                // stock return, so inventory and books always agree.
                const posting = await postRefund(tx, {
                    businessId,
                    branchId: sale.branchId,
                    refundId: refund.id,
                    saleId: sale.id,
                    totalAmount: new Decimal(refund.totalAmount.toString()),
                    cogsAmount: refundCogs,
                    currency: sale.paymentCurrency || 'USD',
                    exchangeRate: sale.exchangeRate ? new Decimal(sale.exchangeRate.toString()) : undefined,
                    occurredAt: refund.createdAt,
                    createdById: req.user.id,
                });
                if (posting.status === 'UNPOSTED') {
                    console.warn(`Refund ${refund.id} not posted: ${posting.reason}`);
                }

                return refund;
            }, { timeout: 30000, maxWait: 10000 });
            return res.status(201).json(result);
        } catch (error: any) { return res.status(400).json({ error: error.message || 'Refund failed' }); }
    }

    static async getRefunds(req: AuthRequest, res: Response) {
        try {
            // Tenant scope: accept query-string override BUT verify it matches the
            // active business (prevent cross-tenant data leak).
            const requestedBiz = req.query.businessId as string | undefined;
            const businessId = (requestedBiz && requestedBiz === req.user?.activeBusinessId)
                ? requestedBiz
                : req.user?.activeBusinessId;

            if (!businessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const refunds = await prisma.refund.findMany({
                where: { businessId, ...(!['OWNER','MANAGER','PLATFORM_ADMIN'].includes(req.user?.role)?{branchId:req.user?.memberBranchId||'__none__'}:{}) },
                include: {
                    sale: true,
                    items: { include: { product: true } },
                    staff: { select: { name: true } }
                },
                orderBy: { createdAt: 'desc' }
            });

            return res.json(refunds);
        } catch (error) {
            console.error('Get refunds error:', error);
            return res.status(500).json({ error: 'Failed to fetch refunds' });
        }
    }

    static async deleteRefund(req: AuthRequest, res: Response) {
        try {
            const { id } = req.params as { id: string };
            const businessId = req.user?.activeBusinessId;
            if (!businessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }
            const refund = await prisma.refund.findFirst({ where: { id, businessId } });
            if (!refund) {
                return res.status(404).json({ error: 'Refund not found' });
            }
            const posted = await prisma.journalEntry.findUnique({
                where: { businessId_reference: { businessId, reference: `REFUND-${refund.id}` } },
                select: { id: true },
            });
            if (posted) {
                return res.status(409).json({
                    error: 'This refund is posted to the ledger and cannot be deleted. Record a correcting entry instead.',
                });
            }
            await prisma.$transaction(async (tx) => {
                await tx.refundItem.deleteMany({ where: { refundId: id } });
                await tx.refund.delete({ where: { id } });
            });
            return res.status(204).send();
        } catch (error) {
            console.error('Delete refund error:', error);
            return res.status(500).json({ error: 'Failed to delete refund' });
        }
    }
}
