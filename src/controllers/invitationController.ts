import { Response } from 'express';
import { AuthRequest } from '../middlewares/authMiddleware';
import { prisma } from '../lib/prisma';
import { emailService } from '../services/emailService';
import { SubscriptionService } from '../services/subscriptionService';
import crypto from 'crypto';

export class InvitationController {
    // Invite staff member (Owner only)
    static async inviteStaff(req: AuthRequest, res: Response) {
        console.log('--- Invite Staff Debug ---');
        console.log('Body:', JSON.stringify(req.body));
        console.log('Headers:', JSON.stringify(req.headers));

        try {
            const userId = req.user?.id;
            if (!userId) {
                return res.status(401).json({ error: 'Not authenticated', details: 'No active session' });
            }

            const { email, role, branchId } = req.body;
            const normalizedEmail = typeof email === 'string' ? email.toLowerCase().trim() : '';
            console.log('Email:', normalizedEmail, 'Role:', role);

            if (!normalizedEmail) {
                return res.status(400).json({ error: 'Email is required' });
            }

            // Validate role
            const validRoles = ['STAFF', 'OWNER'];
            if (role && !validRoles.includes(role)) {
                return res.status(400).json({ error: 'Invalid role', details: `Role ${role} is not valid` });
            }

            // Get user's active business
            const user = await prisma.user.findUnique({
                where: { id: userId }
            });

            console.log('User activeBusinessId:', user?.activeBusinessId);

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
                console.log('Business not found for ID:', user.activeBusinessId);
                return res.status(400).json({ error: 'Active business not found' });
            }

            // Check if user is owner of this business
            const membership = await prisma.businessMember.findFirst({
                where: {
                    userId: user.id,
                    businessId: business.id
                }
            });

            console.log('Membership found:', !!membership, 'Role:', membership?.role);

            if (!membership || membership.role !== 'OWNER') {
                return res.status(403).json({ error: 'Only business owners can invite staff' });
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

            const fallbackBranch = branchId
                ? branchId
                : ((await prisma.branch.findFirst({ where: { businessId: business.id, isMain: true } }))
                    || (await prisma.branch.findFirst({ where: { businessId: business.id } })))?.id ?? null;

            // Create invitation
            const invitation = await prisma.invitation.create({
                data: {
                    email: normalizedEmail,
                    businessId: business.id,
                    role: role || 'STAFF',
                    branchId: fallbackBranch,
                    token: hashedToken,
                    invitedBy: user.id,
                    expiresAt
                }
            });

            // --- AUTO-LINKING LOGIC ---
            // If the user already exists, link them immediately
            const targetUser = await prisma.user.findFirst({
                where: { email: { equals: normalizedEmail, mode: 'insensitive' } }
            });

            console.log('Target user search result:', targetUser ? `Found (ID: ${targetUser.id})` : 'Not found');

            if (targetUser) {
                console.log(`[Auto-Link] Checking user ${targetUser.id} for business ${business.id}`);

                try {
                    // Check if they are ALREADY a member
                    const existingMembership = await prisma.businessMember.findUnique({
                        where: {
                            userId_businessId: {
                                userId: targetUser.id,
                                businessId: business.id
                            }
                        }
                    });

                    if (!existingMembership) {
                        // Create membership
                        await prisma.businessMember.create({
                            data: {
                                userId: targetUser.id,
                                businessId: business.id,
                                role: (role || 'STAFF') as any,
                                branchId: fallbackBranch
                            }
                        });
                        console.log(`[Auto-Link] Membership created for ${targetUser.id}`);
                    } else if (!existingMembership.branchId && fallbackBranch) {
                        await prisma.businessMember.update({
                            where: { id: existingMembership.id },
                            data: { branchId: fallbackBranch }
                        });
                        console.log(`[Auto-Link] Assigned default branch ${fallbackBranch} to existing member ${targetUser.id}`);
                    } else {
                        console.log(`[Auto-Link] User ${targetUser.id} is already a member.`);
                    }

                    // Update user's active business IF they don't have one or if it's currently null
                    // Or if we just want to force it to this one since they were invited here.
                    await prisma.user.update({
                        where: { id: targetUser.id },
                        data: { 
                            activeBusinessId: business.id
                        }
                    });
                    console.log(`[Auto-Link] User ${targetUser.id} activeBusinessId ensured as ${business.id}`);

                    // Mark invitation as accepted
                    await prisma.invitation.update({
                        where: { id: invitation.id },
                        data: { status: 'ACCEPTED' }
                    });
                    console.log(`[Auto-Link] Invitation ${invitation.id} marked as ACCEPTED`);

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
                    console.error('[Auto-Link] Critical Failure:', linkError);
                    // We don't return here because we already created the PENDING invitation
                }
            }

            // Send invitation email
            await emailService.sendInvitationEmail(
                email,
                business.name,
                user.name || user.email,
                invitationToken,
                role || 'STAFF'
            );

            return res.status(201).json({
                message: 'Invitation sent successfully',
                invitation: {
                    id: invitation.id,
                    email: invitation.email,
                    role: invitation.role,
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

            // Check if user is already part of this business
            const existingMembership = await prisma.businessMember.findFirst({
                where: {
                    userId: user.id,
                    businessId: invitation.businessId
                }
            });

            if (existingMembership) {
                return res.status(400).json({ error: 'You are already a member of this business' });
            }

            const resolvedBranchId = invitation.branchId
                || ((await prisma.branch.findFirst({ where: { businessId: invitation.businessId, isMain: true } }))
                    || (await prisma.branch.findFirst({ where: { businessId: invitation.businessId } })))?.id
                || null;

            // Add user as member
            await prisma.businessMember.create({
                data: {
                    userId: user.id,
                    businessId: invitation.businessId,
                    role: invitation.role,
                    branchId: resolvedBranchId
                }
            });

            // Switch to the invited business so data loads immediately
            await prisma.user.update({
                where: { id: user.id },
                data: { activeBusinessId: invitation.businessId }
            });

            // Mark invitation as accepted
            await prisma.invitation.update({
                where: { id: invitation.id },
                data: { status: 'ACCEPTED' }
            });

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
