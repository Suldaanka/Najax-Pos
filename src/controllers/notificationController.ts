// Notification controller — spec §39.
// Lightweight: list, mark-read, mark-all-read. Notifications are
// created server-side by other controllers (low-stock detection, loan
// due jobs, etc.). For this version we expose just the read-side API.

import { Response } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';

export class NotificationController {
    static async list(req: AuthRequest, res: Response) {
        try {
            const user = await prisma.user.findUnique({
                where: { id: req.user.id },
            });
            if (!user?.activeBusinessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const notifications = await prisma.notification.findMany({
                where: {
                    businessId: user.activeBusinessId,
                    OR: [
                        { userId: req.user.id },
                        { userId: null }, // business-wide notifications
                    ],
                    ...(req.query.branchId
                        ? {
                              OR: [
                                  { branchId: String(req.query.branchId) },
                                  { branchId: null },
                              ],
                          }
                        : {}),
                },
                orderBy: { createdAt: 'desc' },
                take: 100,
            });

            const unread = notifications.filter((n) => !n.read).length;
            return res.json({ notifications, unread });
        } catch (error) {
            console.error('List notifications error:', error);
            return res.status(500).json({ error: 'Failed to list notifications' });
        }
    }

    static async markRead(req: AuthRequest, res: Response) {
        try {
            const { id } = req.params as { id: string };
            const user = await prisma.user.findUnique({
                where: { id: req.user.id },
            });
            if (!user?.activeBusinessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }
            await prisma.notification.updateMany({
                where: {
                    id,
                    businessId: user.activeBusinessId,
                },
                data: { read: true },
            });
            return res.json({ ok: true });
        } catch (error) {
            console.error('Mark notification read error:', error);
            return res.status(500).json({ error: 'Failed to mark read' });
        }
    }

    static async markAllRead(req: AuthRequest, res: Response) {
        try {
            const user = await prisma.user.findUnique({
                where: { id: req.user.id },
            });
            if (!user?.activeBusinessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }
            await prisma.notification.updateMany({
                where: {
                    businessId: user.activeBusinessId,
                    OR: [{ userId: req.user.id }, { userId: null }],
                    read: false,
                },
                data: { read: true },
            });
            return res.json({ ok: true });
        } catch (error) {
            console.error('Mark-all-read notifications error:', error);
            return res.status(500).json({ error: 'Failed to mark all read' });
        }
    }

    static async remove(req: AuthRequest, res: Response) {
        try {
            const { id } = req.params as { id: string };
            const businessId = req.user?.activeBusinessId;
            if (!businessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }
            const notification = await prisma.notification.findFirst({
                where: {
                    id,
                    businessId,
                    OR: [{ userId: req.user.id }, { userId: null }],
                },
            });
            if (!notification) {
                return res.status(404).json({ error: 'Notification not found' });
            }
            await prisma.notification.delete({ where: { id } });
            return res.status(204).send();
        } catch (error) {
            console.error('Delete notification error:', error);
            return res.status(500).json({ error: 'Failed to delete notification' });
        }
    }
}
