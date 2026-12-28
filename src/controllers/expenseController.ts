import { Request, Response } from 'express';
import Decimal from 'decimal.js';
import crypto from 'node:crypto';
import { postJournalEntry } from '../services/financialLedger';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';
import { AuditService } from '../services/auditService';
import { postExpense } from '../services/financialPosting';
import { BranchScopeError, resolveReadBranchScope, resolveWriteBranchId } from '../services/branchScope';
import { AuditAction } from '@prisma/client';

export const getExpenses = async (req: AuthRequest, res: Response) => {
    try {
        const scope = await resolveReadBranchScope(req, req.query.branchId);
        const where: any = { businessId: scope.businessId };
        if (scope.branchId) where.branchId = scope.branchId;

        const expenses = await prisma.expense.findMany({
            where,
            include: {
                user: {
                    select: {
                        name: true
                    }
                },
                branch: {
                    select: {
                        id: true,
                        name: true
                    }
                }
            },
            orderBy: { date: 'desc' }
        });
        res.json(expenses);
    } catch (error: any) {
        if (error instanceof BranchScopeError) {
            return res.status(error.status).json({ error: error.message });
        }
        console.error('Get expenses error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const createExpense = async (req: AuthRequest, res: Response) => {
    try {
        const { amount, description, category, date } = req.body;
        const categoryId = (req.body.categoryId as string) || null;
        // Paid immediately from a financial account, or left unpaid until it is
        // settled. An unpaid expense becomes a liability and moves no balance.
        const accountId = (req.body.accountId as string) || null;
        const currency = String(req.body.currency || 'USD').toUpperCase();
        const userId = req.user?.id;
        const { businessId, branchId } = await resolveWriteBranchId(req, req.body.branchId);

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
        const businessId = req.user?.activeBusinessId;
        const userId = req.user?.id;
        if (!businessId || !userId) return res.status(400).json({ error: 'No active business selected' });

        const updated = await prisma.$transaction(async (tx) => {
            const previous = await tx.expense.findFirst({ where: { id, businessId } });
            if (!previous) throw Object.assign(new Error('Expense not found'), { status: 404 });

            const oldEntry = await tx.journalEntry.findUnique({
                where: { businessId_reference: { businessId, reference: `EXP-${id}` } },
                include: { lines: true },
            });
            const nonce = crypto.randomUUID();
            if (oldEntry) {
                await postJournalEntry(tx, {
                    businessId,
                    branchId: oldEntry.branchId,
                    reference: `EXP-REV-${id.slice(-6)}-${nonce.slice(0, 8)}`,
                    source: 'ADJUSTMENT',
                    description: 'Reverse previous expense before editing',
                    createdById: userId,
                    lines: oldEntry.lines.map((line) => ({
                        ...(line.accountId ? { accountId: line.accountId } : { ledgerAccountId: line.ledgerAccountId! }),
                        direction: line.direction === 'DEBIT' ? 'CREDIT' : 'DEBIT',
                        amount: new Decimal(line.amount.toString()),
                        currency: line.currency,
                        baseAmount: new Decimal(line.baseAmount.toString()),
                        baseCurrency: line.baseCurrency,
                        exchangeRate: line.exchangeRate ? new Decimal(line.exchangeRate.toString()) : undefined,
                        description: 'Expense correction reversal',
                    })),
                });
            }

            const categoryId = typeof req.body.categoryId === 'string' ? req.body.categoryId : previous.categoryId;
            let ledgerCode: string | null = null;
            if (categoryId) {
                const categoryRecord = await tx.expenseCategory.findFirst({
                    where: { id: categoryId, businessId },
                    select: { id: true, ledgerCode: true },
                });
                if (!categoryRecord) throw Object.assign(new Error('Expense category not found'), { status: 404 });
                ledgerCode = categoryRecord.ledgerCode;
            }
            const accountId = typeof req.body.accountId === 'string' ? req.body.accountId : previous.financialAccountId;
            const currency = String(req.body.currency || previous.currency || 'USD').toUpperCase();
            const amount = req.body.amount === undefined ? previous.amount : new Decimal(String(req.body.amount));
            if (!amount.isFinite() || amount.lte(0)) throw Object.assign(new Error('Expense amount must be greater than zero'), { status: 400 });
            const description = typeof req.body.description === 'string' ? req.body.description : previous.description;
            const category = typeof req.body.category === 'string' ? req.body.category : previous.category;
            const date = req.body.date ? new Date(req.body.date) : previous.date;
            const expense = await tx.expense.update({
                where: { id },
                data: { amount, description, category, categoryId, currency, financialAccountId: accountId, date },
            });

            const posting = await postExpense(tx, {
                businessId,
                branchId: expense.branchId,
                expenseId: expense.id,
                reference: oldEntry ? `EXP-EDIT-${id}-${nonce.slice(0, 8)}` : `EXP-${id}`,
                amount: new Decimal(expense.amount.toString()),
                currency: expense.currency,
                financialAccountId: expense.financialAccountId,
                ledgerCode,
                occurredAt: expense.date,
                createdById: userId,
            });
            if (posting.status === 'UNPOSTED') throw Object.assign(new Error(posting.reason), { status: 422 });
            return expense;
        }, { timeout: 30_000, maxWait: 10_000 });

        await AuditService.logAction(
            businessId,
            userId,
            AuditAction.UPDATE,
            'EXPENSE',
            updated.id,
            `Updated expense ${updated.amount} for ${updated.category || 'General'}`
        );
        res.json(updated);
    } catch (error: any) {
        console.error('Update expense error:', error);
        res.status(error?.status || 500).json({ error: error?.message || 'Internal server error' });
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
