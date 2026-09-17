// ExpenseCategory controller — spec §17, §18.
//
// Every expense must reference a real ExpenseCategory record. A static
// catalogue of system-default categories (Rent, Salary, Electricity,
// etc.) is seeded per business on first read so the UI can present
// sensible defaults without forcing the owner to create them.

import { Request, Response } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';

const SYSTEM_DEFAULTS = [
    'Rent',
    'Salary',
    'Electricity',
    'Water',
    'Internet',
    'Transport',
    'Supplies',
    'Maintenance',
    'Marketing',
    'Taxes',
    'Bank/Payment Fees',
    'Other',
];

export class ExpenseCategoryController {
    static async list(req: AuthRequest, res: Response) {
        try {
            const user = await prisma.user.findUnique({
                where: { id: req.user.id },
            });
            if (!user?.activeBusinessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            // Idempotent seed of the system defaults.
            await prisma.expenseCategory.createMany({
                data: SYSTEM_DEFAULTS.map((name) => ({
                    businessId: user.activeBusinessId!,
                    name,
                    isSystem: true,
                })),
                skipDuplicates: true,
            });

            const categories = await prisma.expenseCategory.findMany({
                where: { businessId: user.activeBusinessId },
                orderBy: [{ isSystem: 'desc' }, { name: 'asc' }],
            });
            return res.json(categories);
        } catch (error) {
            console.error('List expense categories error:', error);
            return res.status(500).json({ error: 'Failed to list categories' });
        }
    }

    static async create(req: AuthRequest, res: Response) {
        try {
            const { name } = req.body as { name?: string };
            if (!name || typeof name !== 'string') {
                return res.status(400).json({ error: 'Name is required' });
            }
            const user = await prisma.user.findUnique({
                where: { id: req.user.id },
            });
            if (!user?.activeBusinessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const cat = await prisma.expenseCategory.create({
                data: {
                    businessId: user.activeBusinessId,
                    name: name.trim(),
                    isSystem: false,
                },
            });
            return res.status(201).json(cat);
        } catch (error: any) {
            if (error?.code === 'P2002') {
                return res.status(409).json({ error: 'A category with that name already exists' });
            }
            console.error('Create expense category error:', error);
            return res.status(500).json({ error: 'Failed to create category' });
        }
    }

    static async remove(req: AuthRequest, res: Response) {
        try {
            const { id } = req.params as { id: string };
            const user = await prisma.user.findUnique({
                where: { id: req.user.id },
            });
            if (!user?.activeBusinessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }
            const cat = await prisma.expenseCategory.findFirst({
                where: { id, businessId: user.activeBusinessId },
            });
            if (!cat) return res.status(404).json({ error: 'Not found' });
            // System defaults are kept but renamed so the user can still
            // re-create a custom one with the same label later.
            if (cat.isSystem) {
                return res
                    .status(400)
                    .json({ error: 'System categories cannot be deleted' });
            }
            await prisma.expenseCategory.delete({ where: { id } });
            return res.json({ ok: true });
        } catch (error) {
            console.error('Delete expense category error:', error);
            return res.status(500).json({ error: 'Failed to delete category' });
        }
    }
}
