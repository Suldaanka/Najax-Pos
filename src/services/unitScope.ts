import { Prisma } from '@prisma/client';
import { UnitConfigurationError } from '@najax/shared/unit-policy';
export async function assertBranch(tx: Prisma.TransactionClient, user: any, branchId: string) {
    const businessId = user?.activeBusinessId;
    if (!businessId || !branchId || !await tx.branch.findFirst({ where: { id: branchId, businessId } })) throw new UnitConfigurationError('Branch does not belong to the active business');
    if (!['OWNER', 'MANAGER', 'PLATFORM_ADMIN'].includes(user.role) && user.memberBranchId !== branchId) throw new UnitConfigurationError('You can only access your assigned branch');
}
export function assertProductBranch(product: any, businessId: string, branchId: string) {
    if (!product || product.businessId !== businessId || product.branchId !== branchId) throw new UnitConfigurationError('Product does not belong to this business and branch');
}
