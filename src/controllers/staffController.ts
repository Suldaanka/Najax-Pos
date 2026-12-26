import { Request, Response } from 'express';
import { AuthRequest } from '../middlewares/authMiddleware';
import { prisma } from '../lib/prisma';

export const getStaff = async (req: AuthRequest, res: Response) => {
    try {
        const { branchId } = req.query as { branchId?: string };
        // Only the caller's own active business. A `businessId` query for any
        // other business used to leak that business's staff list.
        const businessId = req.user?.activeBusinessId;
        
        if (!businessId) {
            return res.status(400).json({ error: 'No active business selected' });
        }
        if (req.query.businessId && req.query.businessId !== businessId) {
            return res.status(403).json({ error: 'You can only view staff of your active business' });
        }

        const where: any = { businessId };
        if (branchId) where.branchId = branchId;

        const staff = await (prisma as any).businessMember.findMany({
            where,
            include: {
                user: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                    }
                }
            },
            orderBy: { createdAt: 'desc' }
        });
        res.json(staff);
    } catch (error) {
        console.error('Get staff error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const removeStaff = async (req: AuthRequest, res: Response) => {
    try {
        const { id } = req.params as { id: string };

        const member = await prisma.businessMember.findUnique({
            where: { id },
            include: {
                user: {
                    select: {
                        id: true,
                        email: true,
                        activeBusinessId: true
                    }
                }
            }
        });

        // A member of another business must look exactly like a missing one.
        if (!member || member.businessId !== req.user?.activeBusinessId) {
            return res.status(404).json({ error: 'Staff member not found' });
        }

        if (member.role === 'OWNER') {
            return res.status(400).json({ error: 'Cannot remove the business owner' });
        }

        await prisma.businessMember.delete({
            where: { id },
        });

        if (member.user?.activeBusinessId === member.businessId) {
            const fallbackMembership = await prisma.businessMember.findFirst({
                where: { userId: member.userId, status: 'ACTIVE' },
                orderBy: { createdAt: 'asc' }
            });
            await prisma.user.update({
                where: { id: member.userId },
                data: { activeBusinessId: fallbackMembership?.businessId ?? null }
            });
        }

        if (member.user?.email) {
            await prisma.invitation.deleteMany({
                where: {
                    businessId: member.businessId,
                    email: { equals: member.user.email, mode: 'insensitive' }
                }
            });
        }

        res.status(204).send();
    } catch (error) {
        console.error('Remove staff error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const getStaffPerformance = async (req: Request, res: Response) => {
    try {
        const businessId = (req as any).user?.activeBusinessId || req.query.businessId as string;
        if (!businessId) {
            return res.status(400).json({ error: 'No active business selected or businessId missing' });
        }

        const staffMembers = await (prisma as any).businessMember.findMany({
            where: { businessId: businessId },
            include: {
                user: {
                    select: {
                        id: true,
                        name: true,
                        email: true,
                    }
                }
            }
        });

        const performance = await Promise.all(staffMembers.map(async (member: any) => {
            const stats = await prisma.sale.aggregate({
                where: {
                    businessId: businessId,
                    staffId: member.userId
                },
                _count: {
                    id: true
                },
                _sum: {
                    totalAmount: true
                }
            });

            return {
                id: member.id,
                userId: member.userId,
                name: member.user.name,
                email: member.user.email,
                role: member.role,
                salesCount: stats._count.id || 0,
                totalRevenue: stats._sum.totalAmount || 0
            };
        }));

        res.json(performance);
    } catch (error) {
        console.error('Get staff performance error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
};
