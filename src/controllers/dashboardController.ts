import { Response } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';
import { BranchScopeError, resolveReadBranchScope } from '../services/branchScope';
import { withProductImageAlias } from '../helpers/productImage';
import { dashboardRange, buildDashboard } from '@najax/shared/dashboard';

export class DashboardController {
    static async getDashboardStats(req: AuthRequest, res: Response) {
        try {
            const readScope = await resolveReadBranchScope(req, req.query.branchId);
            const { businessId, branchId, isAllBranches } = readScope;
            const range = dashboardRange(req.query.from as string, req.query.to as string);
            const scope = { businessId, ...(branchId ? { branchId } : {}) };
            const date = { gte: range.start, lte: range.end };
            const [sales, expenses, refunds, products, loans, customers, branches] = await Promise.all([
                prisma.sale.findMany({ where: { ...scope, createdAt: date }, include: { items: true, customer: true } }),
                prisma.expense.findMany({ where: { ...scope, date } }),
                prisma.refund.findMany({ where: { ...scope, createdAt: date } }),
                prisma.product.findMany({ where: scope, include: { images: true, units: true } }),
                prisma.loan.findMany({ where: { ...scope, status: { in: ['PENDING', 'PARTIAL'] } } }),
                prisma.customer.findMany({ where: { businessId }, select: { id: true } }),
                isAllBranches
                    ? prisma.branch.findMany({ where: { businessId }, select: { id: true, name: true, isMain: true }, orderBy: [{ isMain: 'desc' }, { name: 'asc' }] })
                    : Promise.resolve([]),
            ]);
            const dashboard = buildDashboard({ sales, expenses, refunds, products: products.map(withProductImageAlias), loans, customers }, range);
            const byBranch = isAllBranches
                ? branches.map((b) => {
                    const bSales = sales.filter((s) => s.branchId === b.id);
                    const bExpenses = expenses.filter((e) => e.branchId === b.id);
                    const bRefunds = refunds.filter((r) => r.branchId === b.id);
                    const bProducts = products.filter((p) => p.branchId === b.id);
                    const gross = bSales.reduce((sum, s) => sum + Number(s.totalAmount ?? 0), 0);
                    const refunded = bRefunds.reduce((sum, r) => sum + Number(r.totalAmount ?? 0), 0);
                    const spent = bExpenses.reduce((sum, e) => sum + Number(e.amount ?? 0), 0);
                    return {
                        branchId: b.id,
                        branchName: b.name,
                        isMain: b.isMain,
                        revenue: Number((gross - refunded).toFixed(2)),
                        salesCount: bSales.length,
                        expenses: Number(spent.toFixed(2)),
                        netRevenue: Number((gross - refunded - spent).toFixed(2)),
                        productCount: bProducts.length,
                    };
                })
                : [];
            return res.json({ ...dashboard, isAllBranches, branchId, byBranch });
        } catch (error: any) {
            if (error instanceof BranchScopeError) {
                return res.status(error.status).json({ error: error.message });
            }
            return res.status(400).json({ error: 'Could not load dashboard', details: error.message });
        }
    }
}
