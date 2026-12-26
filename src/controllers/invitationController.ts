import { Response } from 'express';
import { AuthRequest } from '../middlewares/authMiddleware';
import { prisma } from '../lib/prisma';
import { emailService } from '../services/emailService';
import { SubscriptionService } from '../services/subscriptionService';
import { INVITABLE_ROLES, InvitationService } from '../services/invitationService';
import crypto from 'crypto';

export class InvitationController {
    // Invite staff member (Owner only)
    static async inviteStaff(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;
            if (!userId) {
                return res.status(401).json({ error: 'Not authenticated', details: 'No active session' });
            }

            const { email, branchId } = req.body;
            const normalizedEmail = typeof email === 'string' ? email.toLowerCase().trim() : '';
            const role = (typeof req.body.role === 'string' && req.body.role.trim()
                ? req.body.role.trim().toUpperCase()
                : 'STAFF') as (typeof INVITABLE_ROLES)[number];

            if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
                return res.status(400).json({ error: 'A valid email is required' });
            }

            // Validate role (every business role except platform admin)
            if (!INVITABLE_ROLES.includes(role)) {
                return res.status(400).json({ error: 'Invalid role', details: `Role ${role} is not valid` });
            }

            // Get user's active business
            const user = await prisma.user.findUnique({
                where: { id: userId }
            });

            if (!user?.activeBusinessId) {
                return res.status(400).json({
                    error: 'You must have an active business to invite staff',
                    details: 'User record missing activeBusinessId'
                });
            }

            const business = await prisma.business.findUnique({
                where: { id: user.activeBusinessId }
            });

            if (!business) {
                return res.status(400).json({ error: 'Active business not found' });
            }

            if (normalizedEmail === user.email.toLowerCase().trim()) {
                return res.status(400).json({ error: 'You cannot invite yourself' });
            }

            // Check if user is owner of this business
            const membership = await prisma.businessMember.findFirst({
                where: {
                    userId: user.id,
                    businessId: business.id
                }
            });

            if (!membership || membership.role !== 'OWNER') {
                return res.status(403).json({ error: 'Only business owners can invite staff' });
            }

            // A chosen branch must belong to this business.
            if (branchId) {
                const branch = await prisma.branch.findFirst({ where: { id: branchId, businessId: business.id } });
                if (!branch) {
                    return res.status(400).json({ error: 'Selected branch does not belong to this business' });
                }
            }

            // Enforce staff limits
            const staffCheck = await SubscriptionService.canAddStaff(business.id);
            if (!staffCheck.allowed) {
                return res.status(403).json({ error: staffCheck.message || 'Staff limit reached for your plan.' });
            }

            // Check if user already exists in the business
            const existingMember = await prisma.businessMember.findFirst({
                where: {
                    businessId: business.id,
                    status: 'ACTIVE',
                    user: { email: { equals: normalizedEmail, mode: 'insensitive' } }
                }
            });

            if (existingMember) {
                return res.status(400).json({ error: 'User is already part of this business' });
            }

            // Check for pending invitation
            const existingInvitation = await prisma.invitation.findFirst({
                where: {
                    email: { equals: normalizedEmail, mode: 'insensitive' },
                    businessId: business.id,
                    status: 'PENDING',
                    expiresAt: {
                        gt: new Date()
                    }
                }
            });

            if (existingInvitation) {
                return res.status(400).json({ error: 'An active invitation already exists for this email' });
            }

            // Generate invitation token
            const invitationToken = crypto.randomBytes(32).toString('hex');
            const hashedToken = crypto.createHash('sha256').update(invitationToken).digest('hex');
            const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days

            const resolvedBranchId = await InvitationService.resolveBranchId(business.id, branchId);

            // Create invitation
            const invitation = await prisma.invitation.create({
                data: {
                    email: normalizedEmail,
                    businessId: business.id,
                    role,
                    branchId: resolvedBranchId,
                    token: hashedToken,
                    invitedBy: user.id,
                    expiresAt
                }
            });

            // --- AUTO-LINKING LOGIC ---
            // If the user already has an account, link them immediately. The
            // membership, the ACCEPTED status and the user's active business are
            // written in one transaction so an invitation can never show as
            // accepted while the member still has no access to the business.
            const targetUser = await prisma.user.findFirst({
                where: { email: { equals: normalizedEmail, mode: 'insensitive' } }
            });

            if (targetUser) {
                try {
                    await InvitationService.linkUserToInvitation(targetUser.id, invitation);

                    return res.status(200).json({
                        message: 'User has been added to your business immediately.',
                        invitation: {
                            id: invitation.id,
                            email: invitation.email,
                            role: invitation.role,
                            status: 'ACCEPTED'
                        }
                    });
                } catch (linkError) {
                    console.error('[Auto-Link] Failed, falling back to email invitation:', linkError);
                    // The invitation stays PENDING; the user can still accept it from the app.
                }
            }

            // Send invitation email. A mail failure must not hide the fact that
            // the invitation exists — the invitee can still join from the app.
            let emailSent = true;
            try {
                await emailService.sendInvitationEmail(
                    normalizedEmail,
                    business.name,
                    user.name || user.email,
                    invitationToken,
                    role
                );
            } catch (mailError) {
                emailSent = false;
                console.error('Invitation email failed:', mailError);
            }

            return res.status(201).json({
                message: emailSent
                    ? 'Invitation sent successfully'
                    : 'Invitation created. The email could not be sent, but the user will see it when they sign up or sign in with this email.',
                emailSent,
                invitation: {
                    id: invitation.id,
                    email: invitation.email,
                    role: invitation.role,
                    status: invitation.status,
                    expiresAt: invitation.expiresAt
                }
            });
        } catch (error) {
            console.error('Invite staff error:', error);
            return res.status(500).json({ error: 'Failed to send invitation' });
        }
    }

    // Accept invitation
    static async acceptInvitation(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;

            if (!userId) {
                return res.status(401).json({ error: 'Not authenticated' });
            }

            const { id, token } = req.body;

            if (!id && !token) {
                return res.status(400).json({ error: 'Invitation ID or Token is required' });
            }

            let invitation;

            if (id) {
                // If ID is provided, use it directly (dashboard/UI acceptance)
                invitation = await prisma.invitation.findFirst({
                    where: {
                        id,
                        status: 'PENDING',
                        expiresAt: {
                            gt: new Date()
                        }
                    },
                    include: {
                        business: true
                    }
                });
            } else {
                // If token is provided, hash it (email link acceptance)
                const hashedToken = crypto.createHash('sha256').update(token).digest('hex');
                invitation = await prisma.invitation.findFirst({
                    where: {
                        token: hashedToken,
                        status: 'PENDING',
                        expiresAt: {
                            gt: new Date()
                        }
                    },
                    include: {
                        business: true
                    }
                });
            }

            if (!invitation) {
                return res.status(400).json({ error: 'Invalid, expired, or already accepted invitation' });
            }

            // Get current user
            const user = await prisma.user.findUnique({
                where: { id: userId }
            });

            if (!user) {
                return res.status(404).json({ error: 'User not found' });
            }

            // Verify email matches
            if (user.email.toLowerCase().trim() !== invitation.email.toLowerCase().trim()) {
                return res.status(400).json({ error: 'This invitation is for a different email address' });
            }

            // Membership (created or re-activated), ACCEPTED status and the
            // active-business switch happen together. Accepting twice is harmless.
            await InvitationService.linkUserToInvitation(user.id, invitation);

            return res.json({
                message: 'Invitation accepted successfully',
                business: {
                    id: invitation.business.id,
                    name: invitation.business.name
                },
                role: invitation.role
            });
        } catch (error) {
            console.error('Accept invitation error:', error);
            return res.status(500).json({ error: 'Failed to accept invitation' });
        }
    }

    static async listInvitations(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;

            if (!userId) {
                return res.status(401).json({ error: 'Not authenticated' });
            }

            const { businessId, branchId } = req.query as { businessId?: string, branchId?: string };
            const activeBusinessId = businessId || req.user?.activeBusinessId;

            if (!activeBusinessId) {
                return res.status(400).json({ error: 'No active business found' });
            }

            const membership = await prisma.businessMember.findFirst({
                where: {
                    userId,
                    businessId: activeBusinessId
                }
            });

            if (!membership || membership.role !== 'OWNER') {
                return res.status(403).json({ error: 'Only business owners can view invitations' });
            }

            const where: any = {
                businessId: activeBusinessId,
                status: { not: 'REVOKED' }
            };
            if (branchId) {
                where.branchId = branchId;
            }

            const invitations = await prisma.invitation.findMany({
                where,
                orderBy: {
                    createdAt: 'desc'
                },
                select: {
                    id: true,
                    email: true,
                    role: true,
                    status: true,
                    expiresAt: true,
                    createdAt: true
                }
            });

            return res.json({ invitations });
        } catch (error) {
            console.error('List invitations error:', error);
            return res.status(500).json({ error: 'Failed to list invitations' });
        }
    }
    
    // List invitations for the current user
    static async listMyInvitations(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;

            if (!userId) {
                return res.status(401).json({ error: 'Not authenticated' });
            }

            const user = await prisma.user.findUnique({
                where: { id: userId }
            });

            if (!user) {
                return res.status(404).json({ error: 'User not found' });
            }

            const invitations = await prisma.invitation.findMany({
                where: {
                    email: { equals: user.email, mode: 'insensitive' },
                    status: 'PENDING',
                    expiresAt: {
                        gt: new Date()
                    }
                },
                include: {
                    business: {
                        select: {
                            id: true,
                            name: true
                        }
                    }
                }
            });

            return res.json({ invitations });
        } catch (error) {
            console.error('List my invitations error:', error);
            return res.status(500).json({ error: 'Failed to list invitations' });
        }
    }

    // Revoke invitation (Owner only)
    static async revokeInvitation(req: AuthRequest, res: Response) {
        try {
            const userId = req.user?.id;

            if (!userId) {
                return res.status(401).json({ error: 'Not authenticated' });
            }

            const invitationId = req.params.id as string;

            const user = await prisma.user.findUnique({
                where: { id: userId }
            });

            if (!user?.activeBusinessId) {
                return res.status(400).json({ error: 'No active business found' });
            }

            const membership = await prisma.businessMember.findFirst({
                where: {
                    userId: user.id,
                    businessId: user.activeBusinessId
                }
            });

            if (!membership || membership.role !== 'OWNER') {
                return res.status(403).json({ error: 'Only business owners can revoke invitations' });
            }

            // Find invitation
            const invitation = await prisma.invitation.findUnique({
                where: { id: invitationId }
            });

            if (!invitation) {
                return res.status(404).json({ error: 'Invitation not found' });
            }

            if (invitation.businessId !== user.activeBusinessId) {
                return res.status(403).json({ error: 'Cannot revoke invitation from another business' });
            }

            // If the invited user was already linked to this business (e.g. auto-linked or accepted),
            // remove their non-owner membership and clear activeBusinessId so they can be cleanly re-invited.
            const invitedUser = await prisma.user.findFirst({
                where: { email: { equals: invitation.email, mode: 'insensitive' } }
            });

            if (invitedUser) {
                const invitedMembership = await prisma.businessMember.findFirst({
                    where: {
                        userId: invitedUser.id,
                        businessId: invitation.businessId
                    }
                });

                if (invitedMembership && invitedMembership.role !== 'OWNER') {
                    await prisma.businessMember.delete({
                        where: { id: invitedMembership.id }
                    });

                    if (invitedUser.activeBusinessId === invitation.businessId) {
                        const fallbackMembership = await prisma.businessMember.findFirst({
                            where: { userId: invitedUser.id },
                            orderBy: { createdAt: 'asc' }
                        });
                        await prisma.user.update({
                            where: { id: invitedUser.id },
                            data: { activeBusinessId: fallbackMembership?.businessId ?? null }
                        });
                    }
                }
            }

            // Delete the invitation record so it no longer appears in the list
            await prisma.invitation.delete({
                where: { id: invitationId }
            });

            return res.json({ message: 'Invitation revoked successfully' });
        } catch (error) {
            console.error('Revoke invitation error:', error);
            return res.status(500).json({ error: 'Failed to revoke invitation' });
        }
    }
}
