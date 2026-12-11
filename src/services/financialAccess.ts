import { AuthRequest } from "../middlewares/authMiddleware";
import { prisma } from "../lib/prisma";
import { FinancialError } from "./financialLedger";

const READ_ROLES = new Set(["OWNER", "MANAGER", "BRANCH_MANAGER", "ACCOUNTANT"]);

export async function getFinancialScope(req: AuthRequest, requestedBranchId?: string) {
  const businessId = req.user?.activeBusinessId as string | undefined;
  if (!businessId) throw new FinancialError("No active business selected", 401);

  const role = String(req.user?.role ?? "");
  if (!READ_ROLES.has(role)) {
    throw new FinancialError("You do not have permission to access financial records", 403);
  }

  if (role === "OWNER") {
    if (requestedBranchId) {
      const branch = await prisma.branch.findFirst({
        where: { id: requestedBranchId, businessId },
        select: { id: true },
      });
      if (!branch) throw new FinancialError("Branch not found in this business", 404);
    }
    return { businessId, branchIds: null as string[] | null, requestedBranchId };
  }

  const assigned = await prisma.branch.findMany({
    where: {
      businessId,
      OR: [
        { managerId: req.user.id },
        ...(req.user.memberBranchId ? [{ id: req.user.memberBranchId }] : []),
      ],
    },
    select: { id: true },
  });
  const branchIds = [...new Set(assigned.map((branch) => branch.id))];
  if (!branchIds.length) {
    throw new FinancialError("No authorized branch is assigned to this account", 403);
  }
  if (requestedBranchId && !branchIds.includes(requestedBranchId)) {
    throw new FinancialError("You do not have access to this branch's financial records", 403);
  }

  return { businessId, branchIds, requestedBranchId };
}

export async function assertCanCreateAccount(
  req: AuthRequest,
  branchId: string | null,
  businessId: string,
) {
  const scope = await getFinancialScope(req, branchId ?? undefined);
  if (scope.businessId !== businessId) {
    throw new FinancialError("Business does not match the active business", 403);
  }
  if (scope.branchIds && !branchId) {
    throw new FinancialError("Branch-scoped users must assign the account to an authorized branch", 403);
  }
}
