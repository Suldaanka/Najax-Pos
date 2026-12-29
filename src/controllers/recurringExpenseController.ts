import { Response } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';

export class RecurringExpenseController {
    static async getRecurringExpenses(req: AuthRequest, res: Response) {
        try {
            const businessId = req.user?.activeBusinessId;

            if (!businessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const recurringExpenses = await prisma.recurringExpense.findMany({
                where: { businessId },
                orderBy: { name: 'asc' }
            });

            res.json(recurringExpenses);
        } catch (error) {
            console.error('Get recurring expenses error:', error);
            res.status(500).json({ error: 'Failed to fetch recurring expenses' });
        }
    }

    static async createRecurringExpense(req: AuthRequest, res: Response) {
        try {
            const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
            const amount = Number(req.body?.amount);
            const businessId = req.user?.activeBusinessId;

            if (!businessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }
            if (!name || !Number.isFinite(amount) || amount <= 0) {
                return res.status(400).json({ error: 'Name and a positive amount are required' });
            }

            const recurringExpense = await prisma.recurringExpense.create({
                data: {
                    name,
                    amount,
                    businessId
                }
            });

            res.status(201).json(recurringExpense);
        } catch (error) {
            console.error('Create recurring expense error:', error);
            res.status(500).json({ error: 'Failed to create recurring expense' });
        }
    }

    static async updateRecurringExpense(req: AuthRequest, res: Response) {
        try {
            const id = req.params.id as string;
            const businessId = req.user?.activeBusinessId;
            if (!businessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }
            const existing = await prisma.recurringExpense.findFirst({ where: { id, businessId } });
            if (!existing) {
                return res.status(404).json({ error: 'Recurring expense not found' });
            }
            const name = typeof req.body?.name === 'string' && req.body.name.trim() ? req.body.name.trim() : existing.name;
            const amount = req.body?.amount !== undefined ? Number(req.body.amount) : Number(existing.amount);
            if (!Number.isFinite(amount) || amount <= 0) {
                return res.status(400).json({ error: 'Amount must be positive' });
            }

            const recurringExpense = await prisma.recurringExpense.update({
                where: { id },
                data: { name, amount }
            });

            res.json(recurringExpense);
        } catch (error) {
            console.error('Update recurring expense error:', error);
            res.status(500).json({ error: 'Failed to update recurring expense' });
        }
    }

    static async deleteRecurringExpense(req: AuthRequest, res: Response) {
        try {
            const id = req.params.id as string;
            const businessId = req.user?.activeBusinessId;
            if (!businessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }
            const existing = await prisma.recurringExpense.findFirst({ where: { id, businessId } });
            if (!existing) {
                return res.status(404).json({ error: 'Recurring expense not found' });
            }

            await prisma.recurringExpense.delete({
                where: { id }
            });

            res.status(204).send();
        } catch (error) {
            console.error('Delete recurring expense error:', error);
            res.status(500).json({ error: 'Failed to delete recurring expense' });
        }
    }
}
