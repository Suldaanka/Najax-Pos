import { Response } from 'express';
import crypto from 'node:crypto';
import Decimal from 'decimal.js';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';
import { postLoanPayment } from '../services/financialPosting';
import { BranchScopeError, resolveReadBranchScope, resolveWriteBranchId } from '../services/branchScope';

/**
 * Build a Prisma date-range filter from a `range` shortcut or an
 * explicit from/to. Server-side only — the React UI never needs to
 * fetch thousands of rows just to filter by date.
 *
 * Supported `range` shortcuts:
 *   today        — since 00:00 today
 *   yesterday    — 00:00 yesterday → 00:00 today
 *   thisWeek     — since Monday 00:00
 *   thisMonth    — since the 1st of this month
 *   lastMonth    — from the 1st of last month to the 1st of this month
 *   custom       — uses `from` / `to` ISO strings
 */
function buildDateRange(
  range?: string,
  from?: string,
  to?: string,
): { gte?: Date; lte?: Date } | null {
    if (range === "custom") {
        const out: { gte?: Date; lte?: Date } = {};
        if (from) out.gte = new Date(from);
        if (to) {
            const d = new Date(to);
            d.setHours(23, 59, 59, 999);
            out.lte = d;
        }
        return Object.keys(out).length ? out : null;
    }
    const now = new Date();
    if (range === "today") {
        const d = new Date(now);
        d.setHours(0, 0, 0, 0);
        return { gte: d };
    }
    if (range === "yesterday") {
        const start = new Date(now);
        start.setDate(start.getDate() - 1);
        start.setHours(0, 0, 0, 0);
        const end = new Date(now);
        end.setHours(0, 0, 0, 0);
        return { gte: start, lte: end };
    }
    if (range === "thisWeek") {
        const d = new Date(now);
        const day = d.getDay();
        const diff = (day === 0 ? 6 : day - 1); // Monday = 0
        d.setDate(d.getDate() - diff);
        d.setHours(0, 0, 0, 0);
        return { gte: d };
    }
    if (range === "thisMonth") {
        const d = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
        return { gte: d };
    }
    if (range === "lastMonth") {
        const start = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0);
        const end = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
        return { gte: start, lte: end };
    }
    return null;
}

export class LoanController {
    // Create or aggregate a loan
    static async createLoan(req: AuthRequest, res: Response) {
        try {
            const { customerId, totalAmount, dueDate, saleId, note } = req.body;
            const { businessId, branchId: targetBranchId } = await resolveWriteBranchId(req, req.body.branchId);

            // Check if there is an existing active loan for this customer and branch
            const existingLoan = await prisma.loan.findFirst({
                where: {
                    businessId,
                    branchId: targetBranchId,
                    customerId,
                    status: { in: ['PENDING', 'PARTIAL'] }
                }
            });

            if (existingLoan) {
                // Aggregate into existing loan
                const updatedLoan = await prisma.loan.update({
                    where: { id: existingLoan.id },
                    data: {
                        totalAmount: { increment: totalAmount },
                        status: 'PARTIAL',
                        dueDate: dueDate ? new Date(dueDate) : existingLoan.dueDate,
                        items: {
                            create: {
                                amount: totalAmount,
                                type: 'ADJUSTMENT',
                                note: note || `Added credit ${saleId ? `from sale ${saleId}` : ''}`
                            }
                        }
                    },
                    include: { items: true }
                });
                return res.status(200).json(updatedLoan);
            }

            // Create new loan if none exists
            const loan = await prisma.loan.create({
                data: {
                    businessId,
                    branchId: targetBranchId,
                    customerId,
                    totalAmount,
                    paidAmount: 0,
                    status: 'PENDING',
                    dueDate: dueDate ? new Date(dueDate) : null,
                    saleId,
                    items: {
                        create: {
                            amount: totalAmount,
                            type: 'ADJUSTMENT',
                            note: note || 'Initial credit'
                        }
                    }
                },
                include: { items: true }
            });

            return res.status(201).json(loan);
        } catch (error) {
            console.error('Create loan error:', error);
            return res.status(500).json({ error: 'Failed to create loan' });
        }
    }

    // Get all loans for the active business
    static async getLoans(req: AuthRequest, res: Response) {
        try {
            const { branchId } = req.query as { branchId?: string };
            const businessId = (req.query.businessId as string) || req.user?.activeBusinessId;

            if (!businessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            // Pagination + date range + status filter — server-side
            const { range, from, to, status, customerId } = req.query as {
                range?: string;
                from?: string;
                to?: string;
                status?: string;
                customerId?: string;
            };
            const page = Math.max(parseInt((req.query.page as string) || '1', 10) || 1, 1);
            const pageSize = Math.min(
                Math.max(parseInt((req.query.pageSize as string) || '20', 10) || 20, 1),
                200,
            );

            const scope = await resolveReadBranchScope(req, branchId);
            const where: any = { businessId: scope.businessId };
            if (scope.branchId) where.branchId = scope.branchId;
            if (status && status !== 'all') where.status = String(status).toUpperCase();
            if (customerId) where.customerId = customerId;

            // Date range filter — built once, applied to createdAt
            const dateRange = buildDateRange(range, from, to);
            if (dateRange) where.createdAt = dateRange;

            // Count first for pagination metadata
            const total = await prisma.loan.count({ where });

            const loans = await prisma.loan.findMany({
                where,
                include: {
                    customer: true,
                    items: true,
                    sale: {
                        include: {
                            items: {
                                include: {
                                    product: true
                                }
                            }
                        }
                    }
                },
                orderBy: { createdAt: 'desc' },
                skip: (page - 1) * pageSize,
                take: pageSize,
            });

            return res.json({
                data: loans,
                meta: {
                    total,
                    page,
                    pageSize,
                    totalPages: Math.max(Math.ceil(total / pageSize), 1),
                },
            });
        } catch (error) {
            console.error('Get loans error:', error);
            return res.status(500).json({ error: 'Failed to fetch loans' });
        }
    }

    // Record a payment for a loan
    static async recordPayment(req: AuthRequest, res: Response) {
        try {
            const id = req.params.id as string;
            const { amount, note, nextPaymentDate, accountId, paymentMethod, currency } = req.body;
            const businessId = (req.query.businessId as string) || req.user?.activeBusinessId;

            if (!businessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const loan = await prisma.loan.findUnique({
                where: { id }
            });

            if (!loan) {
                return res.status(404).json({ error: 'Loan not found' });
            }

            if (loan.businessId !== businessId) {
                return res.status(403).json({ error: 'Forbidden: Access denied to this loan' });
            }

            const paymentAmount = new Decimal(amount || 0);
            if (!paymentAmount.isFinite() || paymentAmount.lte(0)) {
                return res.status(400).json({ error: 'Payment amount must be greater than zero' });
            }
            const outstanding = new Decimal(loan.totalAmount).minus(new Decimal(loan.paidAmount));
            if (paymentAmount.gt(outstanding)) {
                return res.status(400).json({
                    error: 'Payment exceeds the outstanding loan balance',
                });
            }

            const paymentCurrency = String(currency || 'USD').toUpperCase();
            const paymentKey = `${loan.id}-${crypto.randomUUID()}`;

            // Loan collection and sale creation share one transaction: money in
            // and the receivable reduction must both happen or neither does.
            const updatedLoan = await prisma.$transaction(async (tx) => {
                const newPaidAmount = new Decimal(loan.paidAmount).plus(paymentAmount);
                const status = newPaidAmount.gte(new Decimal(loan.totalAmount)) ? 'PAID' : 'PARTIAL';

                const updated = await tx.loan.update({
                    where: { id },
                    data: {
                        paidAmount: newPaidAmount,
                        status,
                        nextPaymentDate: nextPaymentDate ? new Date(nextPaymentDate) : (loan as any).nextPaymentDate,
                        items: {
                            create: {
                                amount: paymentAmount,
                                type: 'PAYMENT',
                                note
                            }
                        }
                    },
                    include: {
                        items: true
                    }
                });

                // Keep the originating sale's paidAmount in sync with loan
                // collections so settled loan sales report Paid instead of Loan.
                if (loan.saleId) {
                    await tx.sale.update({
                        where: { id: loan.saleId },
                        data: { paidAmount: newPaidAmount },
                    });
                }

                // Records which account received the cash. Settling a
                // receivable is collection, not revenue — no income is
                // recognised here.
                const posting = await postLoanPayment(tx, {
                    businessId,
                    branchId: loan.branchId,
                    loanId: loan.id,
                    paymentKey,
                    amount: paymentAmount,
                    currency: paymentCurrency,
                    financialAccountId: accountId || null,
                    paymentMethod: paymentMethod || 'CASH',
                    createdById: req.user.id,
                });
                if (posting.status === 'UNPOSTED') {
                    console.warn(`Loan payment ${paymentKey} not posted: ${posting.reason}`);
                }

                return updated;
            });

            return res.json(updatedLoan);
        } catch (error) {
            console.error('Record payment error:', error);
            return res.status(500).json({ error: 'Failed to record payment' });
        }
    }

    // Update loan status (e.g., mark as PAID directly)
    static async updateStatus(req: AuthRequest, res: Response) {
        try {
            const id = req.params.id as string;
            const { status } = req.body;
            const businessId = (req.query.businessId as string) || req.user?.activeBusinessId;

            if (!businessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const loan = await prisma.loan.findUnique({ where: { id } });
            if (!loan) return res.status(404).json({ error: 'Loan not found' });
            if (loan.businessId !== businessId) return res.status(403).json({ error: 'Forbidden' });

            const updatedLoan = await prisma.loan.update({
                where: { id },
                data: { status }
            });

            return res.json(updatedLoan);
        } catch (error) {
            console.error('Update status error:', error);
            return res.status(500).json({ error: 'Failed to update status' });
        }
    }

    // Delete a loan
    static async deleteLoan(req: AuthRequest, res: Response) {
        try {
            const id = req.params.id as string;
            const businessId = (req.query.businessId as string) || req.user?.activeBusinessId;

            if (!businessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const loan = await prisma.loan.findUnique({ where: { id }, include: { items: true } });
            if (!loan) return res.status(404).json({ error: 'Loan not found' });
            if (loan.businessId !== businessId) return res.status(403).json({ error: 'Forbidden' });

            const hasPayments = Number(loan.paidAmount) > 0 || loan.items.some((item) => String(item.type).toUpperCase() === 'PAYMENT');
            if (hasPayments) {
                return res.status(409).json({
                    error: 'This credit has payments recorded against it, so it cannot be deleted.',
                });
            }

            await prisma.$transaction(async (tx) => {
                await tx.loanItem.deleteMany({ where: { loanId: id } });
                await tx.loan.delete({ where: { id } });
            });
            return res.status(204).send();
        } catch (error) {
            console.error('Delete loan error:', error);
            return res.status(500).json({ error: 'Failed to delete loan' });
        }
    }
}
