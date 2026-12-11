import { Response } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';
import { assertBranch } from '../services/unitScope';
import { withProductImageAlias } from '../helpers/productImage';
import { dashboardRange, buildDashboard } from '@najax/shared/dashboard';

export class DashboardController {
    static async getDashboardStats(req: AuthRequest, res: Response) {
        try {
            const businessId = req.user?.activeBusinessId;
            if (!businessId) return res.status(400).json({ error: 'No active business selected' });
            const admin = ['OWNER','MANAGER','PLATFORM_ADMIN'].includes(req.user.role);
            const requested = String(req.query.branchId || '');
            const branchId = admin ? (requested === 'all' ? undefined : requested || undefined) : req.user.memberBranchId;
            if (!admin && (!branchId || (requested && requested !== branchId))) return res.status(403).json({ error: 'Select your assigned branch' });
            if (branchId) await assertBranch(prisma, req.user, branchId);
            const range = dashboardRange(req.query.from as string, req.query.to as string);
            const scope = { businessId, ...(branchId ? { branchId } : {}) };
            const date = { gte: range.start, lte: range.end };
            const [sales,expenses,refunds,products,loans,customers,purchases] = await Promise.all([
                prisma.sale.findMany({where:{...scope,createdAt:date},include:{items:true,customer:true}}),
                prisma.expense.findMany({where:{...scope,date}}),
                prisma.refund.findMany({where:{...scope,createdAt:date}}),
                prisma.product.findMany({where:scope,include:{images:true,units:true}}),
                prisma.loan.findMany({where:{...scope,status:{in:['PENDING','PARTIAL']}}}),
                prisma.customer.findMany({where:scope,select:{id:true}}),
                // What the shop paid for the stock it is holding. Kept apart
                // from expenses: this is money that became inventory, not
                // money that was spent on running the business.
                prisma.purchase.findMany({where:{...scope,date}}),
            ]);
            return res.json(buildDashboard({sales,expenses,refunds,products:products.map(withProductImageAlias),loans,customers,purchases},range));
        } catch(error:any) {
            return res.status(400).json({error:'Could not load dashboard',details:error.message});
        }
    }
}
