import { Request, Response } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';
import { BranchScopeError, resolveReadBranchScope, resolveWriteBranchId } from '../services/branchScope';

export const getCustomers = async (req: AuthRequest, res: Response) => {
    try {
        const scope = await resolveReadBranchScope(req, req.query.branchId);
        const where: any = { businessId: scope.businessId };
        if (scope.branchId) where.branchId = scope.branchId;

        const [customers, saleStats] = await Promise.all([
            prisma.customer.findMany({
                where,
                orderBy: { name: 'asc' }
            }),
            prisma.sale.groupBy({
                by: ['customerId'],
                where: { businessId: scope.businessId, customerId: { not: null } },
                _count: { id: true },
                _sum: { totalAmount: true },
            }),
        ]);
        const statsByCustomer = new Map(
            saleStats.map((s) => [s.customerId, { visitCount: s._count.id, totalSpent: Number(s._sum.totalAmount ?? 0) }])
        );
        res.json(customers.map((c) => {
            const st = statsByCustomer.get(c.id);
            return { ...c, visitCount: st?.visitCount ?? 0, totalSpent: st?.totalSpent ?? 0 };
        }));
    } catch (error: any) {
        if (error instanceof BranchScopeError) {
            return res.status(error.status).json({ error: error.message });
        }
        console.error('Get customers error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const getCustomer = async (req: AuthRequest, res: Response) => {
    try {
        const id = req.params.id as string;
        const customer = await prisma.customer.findUnique({
            where: { id }
        });

        if (!customer) {
            return res.status(404).json({ error: 'Customer not found' });
        }

        res.json(customer);
    } catch (error) {
        console.error('Get customer error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const createCustomer = async (req: AuthRequest, res: Response) => {
    try {
        const { name, phone } = req.body;
        const { businessId, branchId } = await resolveWriteBranchId(req, req.body.branchId);

        if (!name) {
            return res.status(400).json({ error: 'Missing required fields' });
        }

        const customer = await prisma.customer.create({
            data: {
                businessId,
                name,
                phone,
                branchId,
            },
        });
        res.status(201).json(customer);
    } catch (error: any) {
        if (error instanceof BranchScopeError) {
            return res.status(error.status).json({ error: error.message });
        }
        console.error('Create customer error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const updateCustomer = async (req: AuthRequest, res: Response) => {
    try {
        const { id } = req.params as { id: string };
        const { name, phone } = req.body;

        const customer = await prisma.customer.update({
            where: { id },
            data: {
                name,
                phone,
            },
        });
        res.json(customer);
    } catch (error) {
        console.error('Update customer error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const deleteCustomer = async (req: AuthRequest, res: Response) => {
    try {
        const { id } = req.params as { id: string };
        const businessId = req.user?.activeBusinessId;
        if (!businessId) {
            return res.status(400).json({ error: 'No active business selected' });
        }

        const customer = await prisma.customer.findFirst({ where: { id, businessId } });
        if (!customer) {
            return res.status(404).json({ error: 'Customer not found' });
        }

        const openLoans = await prisma.loan.findMany({
            where: { customerId: id, businessId },
            select: { totalAmount: true, paidAmount: true, status: true },
        });
        if (openLoans.some((loan) => Number(loan.totalAmount) > Number(loan.paidAmount) || ['PENDING', 'PARTIAL'].includes(loan.status))) {
            return res.status(409).json({
                error: 'This customer still has an open balance, so they cannot be deleted.',
            });
        }

        await prisma.$transaction(async (tx) => {
            await tx.sale.updateMany({ where: { customerId: id, businessId }, data: { customerId: null } });
            await tx.loan.deleteMany({ where: { customerId: id, businessId } });
            await tx.customer.delete({ where: { id } });
        });
        res.status(204).send();
    } catch (error) {
        console.error('Delete customer error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
};
