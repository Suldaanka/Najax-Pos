import { Request, Response } from 'express';
import Decimal from 'decimal.js';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';
import { AuditService } from '../services/auditService';
import { postExpense } from '../services/financialPosting';
import { AuditAction } from '@prisma/client';

export const getExpenses = async (req: AuthRequest, res: Response) => {
    try {
        const { branchId } = req.query as { branchId?: string };
        const businessId = (req.query.businessId as string) || req.user?.activeBusinessId;

        if (!businessId) {
            return res.status(400).json({ error: 'businessId is required' });
        }

        const where: any = { businessId };
        if (branchId) where.branchId = branchId;

        const expenses = await prisma.expense.findMany({
            where,
            include: {
                user: {
                    select: {
                        name: true
                    }
                }
            },
            orderBy: { date: 'desc' }
        });
        res.json(expenses);
    } catch (error) {
        console.error('Get expenses error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const createExpense = async (req: AuthRequest, res: Response) => {
    try {
        const { amount, description, category, date, branchId } = req.body;
        const categoryId = (req.body.categoryId as string) || null;
        // Paid immediately from a financial account, or left unpaid until it is
        // settled. An unpaid expense becomes a liability and moves no balance.
        const accountId = (req.body.accountId as string) || null;
        const currency = String(req.body.currency || 'USD').toUpperCase();
        const businessId = req.user?.activeBusinessId;
        const userId = req.user?.id;

        if (!businessId) {
            return res.status(400).json({ error: 'No active business selected' });
        }
        if (!userId || amount === undefined || !description) {
            return res.status(400).json({ error: 'Missing required fields' });
        }

        const expense = await prisma.$transaction(async (tx) => {
            // Only an expense category belonging to this business may be used.
            let ledgerCode: string | null = null;
            if (categoryId) {
                const category = await tx.expenseCategory.findFirst({
                    where: { id: categoryId, businessId },
                    select: { id: true, ledgerCode: true },
                });
                if (!category) {
                    throw Object.assign(new Error('Expense category not found'), { status: 404 });
                }
                ledgerCode = category.ledgerCode;
            }

            const created = await tx.expense.create({
                data: {
                    businessId,
                    userId,
                    amount,
                    description,
                    category,
                    categoryId,
                    currency,
                    financialAccountId: accountId,
                    date: date ? new Date(date) : new Date(),
                    branchId,
                },
            });

            const posting = await postExpense(tx, {
                businessId,
                branchId: branchId || null,
                expenseId: created.id,
                amount: new Decimal(String(amount)),
                currency,
                financialAccountId: accountId,
                ledgerCode,
                occurredAt: created.date,
                createdById: userId,
            });
            if (posting.status === 'UNPOSTED') {
                console.warn(`Expense ${created.id} not posted: ${posting.reason}`);
            }

            return created;
        });

        await AuditService.logAction(
            businessId,
            (req as any).user.id,
            AuditAction.CREATE,
            'EXPENSE',
            expense.id,
            `Created expense of $${amount} for ${category || 'General'}`
        );

        res.status(201).json(expense);
    } catch (error: any) {
        console.error('Create expense error:', error);
        res.status(error?.status || 500).json({ error: error?.message || 'Internal server error' });
    }
};

export const updateExpense = async (req: AuthRequest, res: Response) => {
    try {
        const { id } = req.params as { id: string };
        const { amount, description, category, date } = req.body;
        const businessId = req.user?.activeBusinessId;
        if (!businessId) {
            return res.status(400).json({ error: 'No active business selected' });
        }

        // Scoped by business so one tenant can never edit another's expense
        // by guessing an id.
        const expense = await prisma.expense.update({
            where: { id, businessId },
            data: {
                amount,
                description,
                category,
                date: date ? new Date(date) : undefined,
            },
        });

        await AuditService.logAction(
            expense.businessId,
            (req as any).user.id,
            AuditAction.UPDATE,
            'EXPENSE',
            expense.id,
            `Updated expense $${amount} for ${category || 'General'}`
        );

        res.json(expense);
    } catch (error) {
        console.error('Update expense error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const deleteExpense = async (req: AuthRequest, res: Response) => {
    try {
        const { id } = req.params as { id: string };
        const businessId = req.user?.activeBusinessId;
        if (!businessId) {
            return res.status(400).json({ error: 'No active business selected' });
        }

        const expense = await prisma.expense.findFirst({ where: { id, businessId } });

        if (!expense) return res.status(404).json({ error: 'Expense not found' });

        // A posted expense is a ledger fact — it cannot be silently removed.
        // Reversal entries are required instead (spec §9).
        const posted = await prisma.journalEntry.findUnique({
            where: { businessId_reference: { businessId, reference: `EXP-${expense.id}` } },
            select: { id: true },
        });
        if (posted) {
            return res.status(409).json({
                error: 'This expense has been posted to the ledger and cannot be deleted. Record a correcting entry instead.',
            });
        }

        await prisma.expense.delete({
            where: { id },
        });

        await AuditService.logAction(
            expense.businessId,
            (req as any).user.id,
            AuditAction.DELETE,
            'EXPENSE',
            expense.id,
            `Deleted expense of $${expense.amount}`
        );

        res.status(204).send();
    } catch (error) {
        console.error('Delete expense error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
};
