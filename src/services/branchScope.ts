import { seesAllBranches } from '@najax/shared/permissions';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';

export class BranchScopeError extends Error {
    status: number;
    constructor(message: string, status = 403) {
        super(message);
        this.name = 'BranchScopeError';
        this.status = status;
    }
}

export function isAllBranchesParam(value: unknown): boolean {
    if (value == null) return true;
    const raw = String(value).trim().toUpperCase();
    return raw === '' || raw === 'ALL';
}

export type ReadBranchScope = {
    businessId: string;
    branchId: string | null;
    isAllBranches: boolean;
    isMainBranch: boolean;
    isAdmin: boolean;
};

/**
 * Builds a Prisma `where` fragment for branch-scoped records.
 * When reading the business's Main Branch, legacy rows created with
 * `branchId: null` are included alongside Main Branch rows so historical
 * expenses/customers never vanish. Secondary branches stay strictly isolated.
 */
export function branchWhereClause(scope: ReadBranchScope): Record<string, unknown> {
    if (!scope.branchId) return {};
    if (scope.isMainBranch) {
        return { OR: [{ branchId: scope.branchId }, { branchId: null }] };
    }
    return { branchId: scope.branchId };
}

/**
 * Resolves the read scope for branch-isolated operational data (sales,
 * expenses, loans, purchases, refunds, stock, financial transactions).
 *
 * - Branch Staff / Cashiers / Branch Managers are ALWAYS locked to their
 *   assigned `memberBranchId`, even if they pass `branchId=ALL` or another
 *   branch's ID in query params.
 * - Owners / HQ Admins (`seesAllBranches`) may pass `branchId=ALL` (or omit it)
 *   for a consolidated organization-wide view, or a specific `branchId` to view
 *   only that branch without ever falling back to Main Branch records.
 */
export async function resolveReadBranchScope(
    req: AuthRequest,
    requestedBranchId?: unknown,
): Promise<ReadBranchScope> {
    const businessId = req.user?.activeBusinessId as string | undefined;
    if (!businessId) {
        throw new BranchScopeError('No active business selected', 400);
    }

    const isAdmin = seesAllBranches(req.user?.role);
    const requested = typeof requestedBranchId === 'string' ? requestedBranchId.trim() : '';

    if (!isAdmin) {
        const memberBranchId = (req.user as any)?.memberBranchId as string | null | undefined;
        if (!memberBranchId) {
            throw new BranchScopeError('No branch is assigned to your account', 403);
        }
        if (requested && !isAllBranchesParam(requested) && requested !== memberBranchId) {
            throw new BranchScopeError('You can only access data for your assigned branch', 403);
        }
        const memberBranch = await prisma.branch.findFirst({
            where: { id: memberBranchId, businessId },
            select: { id: true, isMain: true },
        });
        return {
            businessId,
            branchId: memberBranchId,
            isAllBranches: false,
            isMainBranch: Boolean(memberBranch?.isMain),
            isAdmin: false,
        };
    }

    if (isAllBranchesParam(requested)) {
        return {
            businessId,
            branchId: null,
            isAllBranches: true,
            isMainBranch: false,
            isAdmin: true,
        };
    }

    const branch = await prisma.branch.findFirst({
        where: { id: requested, businessId },
        select: { id: true, isMain: true },
    });
    if (!branch) {
        throw new BranchScopeError('Branch does not belong to the active business', 404);
    }

    return {
        businessId,
        branchId: branch.id,
        isAllBranches: false,
        isMainBranch: Boolean(branch.isMain),
        isAdmin: true,
    };
}

/**
 * Resolves and validates the target branchId for operational writes (creating
 * a sale, expense, loan, purchase, etc.).
 *
 * - Non-admins are ALWAYS forced to their assigned `memberBranchId` and
 *   rejected with 403 if they attempt to target another branch.
 * - Owners / HQ Admins must provide a valid `branchId` belonging to this
 *   organization (falling back to their own `memberBranchId` only if omitted,
 *   never silently falling back to another branch when an invalid ID is given).
 */
export async function resolveWriteBranchId(
    req: AuthRequest,
    requestedBranchId?: unknown,
): Promise<{ businessId: string; branchId: string }> {
    const businessId = req.user?.activeBusinessId as string | undefined;
    if (!businessId) {
        throw new BranchScopeError('No active business selected', 400);
    }

    const isAdmin = seesAllBranches(req.user?.role);
    const raw = typeof requestedBranchId === 'string' ? requestedBranchId.trim() : '';
    const requested = raw && !['all', 'null', 'undefined'].includes(raw.toLowerCase()) ? raw : '';

    if (!isAdmin) {
        const memberBranchId = (req.user as any)?.memberBranchId as string | null | undefined;
        if (!memberBranchId) {
            throw new BranchScopeError('No branch is assigned to your account', 403);
        }
        if (requested && requested !== memberBranchId) {
            throw new BranchScopeError('You can only create records for your assigned branch', 403);
        }
        return { businessId, branchId: memberBranchId };
    }

    const targetId = requested || ((req.user as any)?.memberBranchId as string | undefined) || '';
    if (!targetId) {
        const firstBranch = await prisma.branch.findFirst({
            where: { businessId, isMain: true },
            select: { id: true },
        }) || await prisma.branch.findFirst({
            where: { businessId },
            orderBy: { createdAt: 'asc' },
            select: { id: true },
        });
        if (!firstBranch) {
            throw new BranchScopeError('Create a branch before recording transactions', 400);
        }
        return { businessId, branchId: firstBranch.id };
    }

    const branch = await prisma.branch.findFirst({
        where: { id: targetId, businessId },
        select: { id: true },
    });
    if (!branch) {
        throw new BranchScopeError('Selected branch does not belong to the active business', 400);
    }

    return { businessId, branchId: branch.id };
}
