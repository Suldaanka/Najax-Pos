import { Router } from 'express';
import { checkAuth } from '../middlewares/authMiddleware';
import { prisma } from '../lib/prisma';
import { SubscriptionService } from '../services/subscriptionService';
import { InvitationService } from '../services/invitationService';
import { can, seesAllBranches } from '@najax/shared/permissions';
const router=Router();
router.get('/bootstrap',checkAuth,async(req:any,res)=>{
    try {
        const user=req.user;
        let businessId=user.activeBusinessId;
        let role=user.role;
        let memberBranchId=user.memberBranchId;

        if(!businessId){
            // 1) Fall back to an existing ACTIVE membership if activeBusinessId was not set yet.
            const membership=await prisma.businessMember.findFirst({where:{userId:user.id,status:'ACTIVE'},orderBy:{createdAt:'asc'}});
            if(membership){
                businessId=membership.businessId;
                role=membership.role;
                memberBranchId=membership.branchId;
                await prisma.user.update({where:{id:user.id},data:{activeBusinessId:businessId}}).catch(()=>undefined);
            } else if(user.email){
                // 2) Auto-accept a pending staff invitation for this user's email.
                const invite=await InvitationService.handlePendingInvitation(user.id,user.email);
                if(invite){
                    const joined=await prisma.businessMember.findUnique({where:{userId_businessId:{userId:user.id,businessId:invite.businessId}}});
                    businessId=invite.businessId;
                    role=joined?.role ?? invite.role;
                    memberBranchId=joined?.branchId ?? null;
                }
            }
        }

        if(!businessId)return res.status(400).json({error:'Select a business first'});
        // The roles that work across every branch. Everyone else gets the
        // records of their own branch, falling back to the main branch if unassigned.
        const admin=seesAllBranches(role);
        if(!admin && !memberBranchId){
            const mainBranch=await prisma.branch.findFirst({where:{businessId,isMain:true}})
                || await prisma.branch.findFirst({where:{businessId}});
            memberBranchId=mainBranch?.id ?? null;
        }
        // Strictly isolate branch-scoped operational records for non-admin roles
        // (no fallback to Main Branch or unassigned records). Organization-level
        // shared records (customers, suppliers, categories, units, exchange rates)
        // are always scoped by businessId so every branch can access them.
        const scope=!admin&&memberBranchId
            ? {businessId,branchId:memberBranchId}
            : {businessId};
        const memberBranchRecord=!admin&&memberBranchId
            ? await prisma.branch.findFirst({where:{id:memberBranchId,businessId},select:{isMain:true}})
            : null;
        const legacyMainScope=!admin&&memberBranchId&&memberBranchRecord?.isMain
            ? {businessId,OR:[{branchId:memberBranchId},{branchId:null}]}
            : scope;
        const accountScope=!admin&&memberBranchId
            ? {businessId,isActive:true,OR:[{branchId:memberBranchId},{branchId:null}]}
            : {businessId};
        const canReadFinancials=can(role,'financials.read');
        const isStaffOnly=!admin&&!['BRANCH_MANAGER','INVENTORY_MANAGER','ACCOUNTANT'].includes(String(role||'').toUpperCase());
        const salesScope=isStaffOnly?{...scope,staffId:user.id}:scope;
        const [usage,branches,products,units,categories,rawCustomers,customerSaleStats,suppliers,expenses,sales,purchases,refunds,loans,stockLogs,heldCarts,expenseCategories,recurringExpenses,business,transfers,exchangeRates,accounts]=await Promise.all([
            SubscriptionService.getUsage(businessId),prisma.branch.findMany({where:{businessId,...(!admin&&memberBranchId?{id:memberBranchId}:{})}}),
            prisma.product.findMany({where:scope,include:{units:true,images:true,category:true}}),prisma.unit.findMany({where:{businessId}}),prisma.category.findMany({where:{businessId}}),
            prisma.customer.findMany({where:legacyMainScope}),
            prisma.sale.groupBy({by:['customerId'],where:{businessId,customerId:{not:null}},_count:{id:true},_sum:{totalAmount:true}}),
            prisma.supplier.findMany({where:{businessId}}),prisma.expense.findMany({where:legacyMainScope}),
            prisma.sale.findMany({where:salesScope,include:{items:{include:{product:{select:{id:true,name:true}}}},customer:true,loan:{select:{id:true,status:true,paidAmount:true,totalAmount:true}}}}),prisma.purchase.findMany({where:scope,include:{items:{include:{product:{select:{id:true,name:true}}}},supplier:true}}),prisma.refund.findMany({where:scope,include:{items:{include:{product:{select:{id:true,name:true}}}}}}),
            prisma.loan.findMany({where:scope,include:{items:true,customer:true}}),prisma.stockLog.findMany({where:scope}),prisma.heldCart.findMany({where:scope,include:{items:{include:{product:{select:{id:true,name:true}}}}}}),
            prisma.expenseCategory.findMany({where:{businessId}}),prisma.recurringExpense.findMany({where:{businessId}}),prisma.business.findUnique({where:{id:businessId}}),
            prisma.stockTransfer.findMany({where:{businessId,...(!admin&&memberBranchId?{OR:[{fromBranchId:memberBranchId},{toBranchId:memberBranchId}]}:{})},include:{items:{include:{product:{select:{id:true,name:true}}}},fromBranch:true,toBranch:true}}),
            prisma.exchangeRate.findMany({where:{businessId}}),
            canReadFinancials
                ? prisma.financialAccount.findMany({where:accountScope,orderBy:[{isActive:'desc'},{name:'asc'}]})
                : prisma.financialAccount.findMany({where:{...accountScope,isActive:true},select:{id:true,businessId:true,branchId:true,name:true,type:true,currency:true,isActive:true},orderBy:[{name:'asc'}]}),
        ]);
        const customerStatsMap=new Map(customerSaleStats.map((s)=>[s.customerId,{visitCount:s._count.id,totalSpent:Number(s._sum.totalAmount??0)}]));
        const customers=rawCustomers.map((c)=>{const st=customerStatsMap.get(c.id);return {...c,visitCount:st?.visitCount??0,totalSpent:st?.totalSpent??0};});
        return res.json({scope:{userId:user.id,businessId,role,memberBranchId,activeBranchId:user.activeBranchId||branches.find(b=>b.isMain)?.id||memberBranchId},usage,business,
            records:{branches,products,units:units.map(u=>({...u,measurementType:u.category==='Weight'?'WEIGHT':u.category==='Volume'?'VOLUME':'COUNT'})),categories,customers,suppliers,expenses,sales,purchases,refunds,loans,'stock-logs':stockLogs,'held-carts':heldCarts,'expense-categories':expenseCategories,'recurring-expenses':recurringExpenses,'stock-transfers':transfers,'exchange-rates':exchangeRates,accounts}});
    }catch(e:any){return res.status(500).json({error:'Offline setup failed',details:e.message});}
});
export default router;
