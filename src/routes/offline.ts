import { Router } from 'express';
import { checkAuth } from '../middlewares/authMiddleware';
import { prisma } from '../lib/prisma';
import { SubscriptionService } from '../services/subscriptionService';
import { seesAllBranches } from '@najax/shared/permissions';
const router=Router();
router.get('/bootstrap',checkAuth,async(req:any,res)=>{
    try {
        const user=req.user;
        let businessId=user.activeBusinessId;
        let role=user.role;
        let memberBranchId=user.memberBranchId;

        if(!businessId){
            // 1) Fall back to an existing membership if activeBusinessId was not set yet.
            const membership=await prisma.businessMember.findFirst({where:{userId:user.id},orderBy:{createdAt:'asc'}});
            if(membership){
                businessId=membership.businessId;
                role=membership.role;
                memberBranchId=membership.branchId;
                await prisma.user.update({where:{id:user.id},data:{activeBusinessId:businessId}}).catch(()=>undefined);
            } else if(user.email){
                // 2) Auto-accept a pending staff invitation for this user's email.
                const invite=await prisma.invitation.findFirst({
                    where:{email:{equals:user.email,mode:'insensitive'},status:'PENDING',expiresAt:{gt:new Date()}},
                    orderBy:{createdAt:'desc'},
                });
                if(invite){
                    const fallbackBranch=invite.branchId
                        ? invite.branchId
                        : (await prisma.branch.findFirst({where:{businessId:invite.businessId,isMain:true}}))?.id ?? null;
                    await prisma.$transaction(async(tx)=>{
                        await tx.businessMember.upsert({
                            where:{userId_businessId:{userId:user.id,businessId:invite.businessId}},
                            create:{userId:user.id,businessId:invite.businessId,role:invite.role,branchId:fallbackBranch},
                            update:{role:invite.role,branchId:fallbackBranch},
                        });
                        await tx.invitation.update({where:{id:invite.id},data:{status:'ACCEPTED'}});
                        await tx.user.update({where:{id:user.id},data:{activeBusinessId:invite.businessId}});
                    });
                    businessId=invite.businessId;
                    role=invite.role;
                    memberBranchId=fallbackBranch;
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
        const scope={businessId,...(!admin&&memberBranchId?{branchId:memberBranchId}:{})};
        const [usage,branches,products,units,categories,customers,suppliers,expenses,sales,purchases,refunds,loans,stockLogs,heldCarts,expenseCategories,recurringExpenses,business,transfers,exchangeRates]=await Promise.all([
            SubscriptionService.getUsage(businessId),prisma.branch.findMany({where:{businessId,...(!admin&&memberBranchId?{id:memberBranchId}:{})}}),
            prisma.product.findMany({where:scope,include:{units:true,images:true,category:true}}),prisma.unit.findMany({where:{businessId}}),prisma.category.findMany({where:{businessId}}),
            prisma.customer.findMany({where:scope}),prisma.supplier.findMany({where:{businessId}}),prisma.expense.findMany({where:scope}),
            prisma.sale.findMany({where:scope,include:{items:{include:{product:{select:{id:true,name:true}}}},customer:true}}),prisma.purchase.findMany({where:scope,include:{items:{include:{product:{select:{id:true,name:true}}}},supplier:true}}),prisma.refund.findMany({where:scope,include:{items:{include:{product:{select:{id:true,name:true}}}}}}),
            prisma.loan.findMany({where:scope,include:{items:true}}),prisma.stockLog.findMany({where:scope}),prisma.heldCart.findMany({where:scope,include:{items:{include:{product:{select:{id:true,name:true}}}}}}),
            prisma.expenseCategory.findMany({where:{businessId}}),prisma.recurringExpense.findMany({where:scope}),prisma.business.findUnique({where:{id:businessId}}),
            prisma.stockTransfer.findMany({where:{businessId,...(!admin&&memberBranchId?{OR:[{fromBranchId:memberBranchId},{toBranchId:memberBranchId}]}:{})},include:{items:{include:{product:{select:{id:true,name:true}}}},fromBranch:true,toBranch:true}}),
            prisma.exchangeRate.findMany({where:{businessId}}),
        ]);
        return res.json({scope:{userId:user.id,businessId,role,memberBranchId,activeBranchId:user.activeBranchId||branches.find(b=>b.isMain)?.id||memberBranchId},usage,business,
            records:{branches,products,units:units.map(u=>({...u,measurementType:u.category==='Weight'?'WEIGHT':u.category==='Volume'?'VOLUME':'COUNT'})),categories,customers,suppliers,expenses,sales,purchases,refunds,loans,'stock-logs':stockLogs,'held-carts':heldCarts,'expense-categories':expenseCategories,'recurring-expenses':recurringExpenses,'stock-transfers':transfers,'exchange-rates':exchangeRates}});
    }catch(e:any){return res.status(500).json({error:'Offline setup failed',details:e.message});}
});
export default router;
