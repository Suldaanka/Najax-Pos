// HeldCart controller — spec §23, §24.
//
// A held cart captures the cashier's current sale (items, units,
// customer, totals) so they can serve another customer without losing
// the cart. Inventory is NOT deducted until the sale completes; resume
// is just a server-side round trip that re-emits the same items ready
// to be checked out.

import { Response } from 'express';
import Decimal from 'decimal.js';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';

export class HeldCartController {
    static async list(req: AuthRequest, res: Response) {
        try {
            const user = await prisma.user.findUnique({
                where: { id: req.user.id },
            });
            if (!user?.activeBusinessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const carts = await prisma.heldCart.findMany({
                where: {
                    businessId: user.activeBusinessId,
                    // Filter by branch via query if supplied.
                    ...(req.query.branchId
                        ? { branchId: String(req.query.branchId) }
                        : {}),
                },
                include: {
                    items: true,
                    staff: { select: { id: true, name: true, email: true } },
                    branch: { select: { id: true, name: true } },
                    customer: { select: { id: true, name: true } },
                },
                orderBy: { createdAt: 'desc' },
            });

            return res.json(carts);
        } catch (error) {
            console.error('List held carts error:', error);
            return res.status(500).json({ error: 'Failed to list held carts' });
        }
    }

    static async create(req: AuthRequest, res: Response) {
        try {
            const user = await prisma.user.findUnique({
                where: { id: req.user.id },
            });
            if (!user?.activeBusinessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const body = req.body as {
                branchId?: string | null;
                customerId?: string | null;
                customerName?: string | null;
                note?: string;
                items: Array<{
                    productId: string;
                    productUnitId?: string | null;
                    quantity: number;
                    unitPrice: number;
                    unitName: string;
                    productName: string;
                }>;
            };

            if (!Array.isArray(body.items) || body.items.length === 0) {
                return res.status(400).json({ error: 'items array is required' });
            }

            const total = body.items.reduce(
                (acc, i) => acc.plus(new Decimal(i.unitPrice).mul(i.quantity)),
                new Decimal(0),
            );

            const cart = await prisma.heldCart.create({
                data: {
                    businessId: user.activeBusinessId,
                    branchId: body.branchId ?? null,
                    staffId: req.user.id,
                    customerId: body.customerId ?? null,
                    customerName: body.customerName ?? null,
                    note: body.note,
                    totalAmount: total,
                    items: {
                        create: body.items.map((i) => ({
                            productId: i.productId,
                            productUnitId: i.productUnitId ?? null,
                            quantity: new Decimal(i.quantity),
                            unitPrice: new Decimal(i.unitPrice),
                            unitName: i.unitName,
                            productName: i.productName,
                        })),
                    },
                },
                include: { items: true },
            });

            return res.status(201).json(cart);
        } catch (error: any) {
            console.error('Create held cart error:', error);
            return res.status(400).json({ error: error.message || 'Failed to hold cart' });
        }
    }

    static async getOne(req: AuthRequest, res: Response) {
            try {
                const user = await prisma.user.findUnique({ where: { id: req.user.id } });
                if (!user?.activeBusinessId) {
                    return res.status(400).json({ error: 'No active business selected' });
                }
                const cart = await prisma.heldCart.findFirst({
                    where: { id: String(req.params.id), businessId: user.activeBusinessId },
                    include: { items: true, customer: true, branch: true },
                });
                if (!cart) return res.status(404).json({ error: 'Held cart not found' });
                return res.json(cart);
            } catch (error) {
                console.error('Get held cart error:', error);
                return res.status(500).json({ error: 'Failed to fetch held cart' });
        }
    }

    static async remove(req: AuthRequest, res: Response) {
        try {
            const { id } = req.params as { id: string };
            const user = await prisma.user.findUnique({
                where: { id: req.user.id },
            });
            if (!user?.activeBusinessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }
            const cart = await prisma.heldCart.findFirst({
                where: { id, businessId: user.activeBusinessId },
            });
            if (!cart) return res.status(404).json({ error: 'Not found' });
            await prisma.heldCart.delete({ where: { id } });
            return res.json({ ok: true });
        } catch (error) {
            console.error('Delete held cart error:', error);
            return res.status(500).json({ error: 'Failed to delete held cart' });
        }
    }
}
