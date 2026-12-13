import { Router } from 'express';
import { checkAuth } from '../middlewares/authMiddleware';
import { prisma } from '../lib/prisma';
import { SubscriptionService } from '../services/subscriptionService';
import { seesAllBranches } from '@najax/shared/permissions';
const router=Router();
router.get('/bootstrap',checkAuth,async(req:any,res)=>{
    try {
        const user=req.user,businessId=user.activeBusinessId;
        if(!businessId)return res.status(400).json({error:'Select a business first'});
        // The roles that work across every branch. Everyone else gets the
        // records of their own branch, on the device and in the database.
        const admin=seesAllBranches(user.role);
        const scope={businessId,...(!admin?{branchId:user.memberBranchId||'__none__'}:{})};
        const [usage,branches,products,units,categories,customers,suppliers,expenses,sales,purchases,refunds,loans,stockLogs,heldCarts,expenseCategories,recurringExpenses,business,transfers,exchangeRates]=await Promise.all([
            SubscriptionService.getUsage(businessId),prisma.branch.findMany({where:{businessId,...(!admin?{id:user.memberBranchId||'__none__'}:{})}}),
            prisma.product.findMany({where:scope,include:{units:true,images:true,category:true}}),prisma.unit.findMany({where:{businessId}}),prisma.category.findMany({where:{businessId}}),
            prisma.customer.findMany({where:scope}),prisma.supplier.findMany({where:{businessId}}),prisma.expense.findMany({where:scope}),
            prisma.sale.findMany({where:scope,include:{items:true,customer:true}}),prisma.purchase.findMany({where:scope,include:{items:true,supplier:true}}),prisma.refund.findMany({where:scope,include:{items:true}}),
            prisma.loan.findMany({where:scope,include:{items:true}}),prisma.stockLog.findMany({where:scope}),prisma.heldCart.findMany({where:scope}),
            prisma.expenseCategory.findMany({where:{businessId}}),prisma.recurringExpense.findMany({where:scope}),prisma.business.findUnique({where:{id:businessId}}),
            prisma.stockTransfer.findMany({where:{businessId,...(!admin?{OR:[{fromBranchId:user.memberBranchId||'__none__'},{toBranchId:user.memberBranchId||'__none__'}]}:{})},include:{items:true,fromBranch:true,toBranch:true}}),
            prisma.exchangeRate.findMany({where:{businessId}}),
        ]);
        return res.json({scope:{userId:user.id,businessId,role:user.role,memberBranchId:user.memberBranchId,activeBranchId:user.activeBranchId||branches.find(b=>b.isMain)?.id||user.memberBranchId},usage,business,
            records:{branches,products,units:units.map(u=>({...u,measurementType:u.category==='Weight'?'WEIGHT':u.category==='Volume'?'VOLUME':'COUNT'})),categories,customers,suppliers,expenses,sales,purchases,refunds,loans,'stock-logs':stockLogs,'held-carts':heldCarts,'expense-categories':expenseCategories,'recurring-expenses':recurringExpenses,'stock-transfers':transfers,'exchange-rates':exchangeRates}});
    }catch(e:any){return res.status(500).json({error:'Offline setup failed',details:e.message});}
});
export default router;
