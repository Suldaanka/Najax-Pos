import { Role } from '@prisma/client';
import { prisma } from '../lib/prisma';

/** Roles an owner may hand out through an invitation. PLATFORM_ADMIN is never invitable. */
export const INVITABLE_ROLES: Role[] = [
    'OWNER',
    'MANAGER',
    'BRANCH_MANAGER',
    'SELLER',
    'INVENTORY_MANAGER',
    'ACCOUNTANT',
    'STAFF',
] as Role[];

type InvitationLike = {
    id: string;
    businessId: string;
    branchId: string | null;
    role: Role;
};

export class InvitationService {
    /**
     * The branch an invited member works in: the one chosen on the invitation,
     * otherwise the business's main branch, otherwise any branch it has.
     */
    static async resolveBranchId(businessId: string, branchId?: string | null): Promise<string | null> {
        if (branchId) {
            const branch = await prisma.branch.findFirst({ where: { id: branchId, businessId } });
            if (branch) return branch.id;
        }
        const main = await prisma.branch.findFirst({ where: { businessId, isMain: true } })
            || await prisma.branch.findFirst({ where: { businessId }, orderBy: { createdAt: 'asc' } });
        return main?.id ?? null;
    }

    /**
     * Links a user to the business of an invitation in one transaction:
     * membership (created or re-activated), invitation marked ACCEPTED and the
     * invited business made the user's active business so its data loads
     * straight away.
     */
    static async linkUserToInvitation(userId: string, invitation: InvitationLike) {
        const branchId = await this.resolveBranchId(invitation.businessId, invitation.branchId);

        return prisma.$transaction(async (tx) => {
            const membership = await tx.businessMember.upsert({
                where: { userId_businessId: { userId, businessId: invitation.businessId } },
                create: {
                    userId,
                    businessId: invitation.businessId,
                    role: invitation.role,
                    branchId,
                    status: 'ACTIVE',
                },
                update: {
                    // Never downgrade someone who already owns the business.
                    status: 'ACTIVE',
                    branchId,
                },
            });

            if (membership.role !== 'OWNER' && membership.role !== invitation.role) {
                await tx.businessMember.update({
                    where: { id: membership.id },
                    data: { role: invitation.role },
                });
            }

            await tx.invitation.update({
                where: { id: invitation.id },
                data: { status: 'ACCEPTED' },
            });

            await tx.user.update({
                where: { id: userId },
                data: { activeBusinessId: invitation.businessId },
            });

            return { membershipId: membership.id, branchId };
        });
    }

    /**
     * Checks for a pending invitation for the given email and links the user to the business.
     * This logic is idempotent and can be safely called during signup or after social login.
     * It never throws: a failure here must not break account creation.
     */
    static async handlePendingInvitation(userId: string, email: string) {
        try {
            if (!email) return null;

            const invitation = await prisma.invitation.findFirst({
                where: {
                    email: { equals: email.trim(), mode: 'insensitive' },
                    status: 'PENDING',
                    expiresAt: { gt: new Date() },
                },
                orderBy: { createdAt: 'desc' },
            });

            if (!invitation) return null;

            await this.linkUserToInvitation(userId, invitation);
            console.log(`[Invitation] Linked user ${userId} to business ${invitation.businessId} as ${invitation.role}`);
            return invitation;
        } catch (error) {
            console.error('[Invitation] Failed to apply pending invitation:', error);
            return null;
        }
    }
}
