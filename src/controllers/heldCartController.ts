import {resolveProductUnit,quantityToBase,toBaseQuantity,configuredPrice} from '@najax/shared/unit-policy';
import {assertBranch,assertProductBranch} from '../services/unitScope';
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
import { addBaseQty, loadProductsForConversion, resolveSaleUnit } from '../services/unitConversion';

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
                    ...(!['OWNER','MANAGER','PLATFORM_ADMIN'].includes(req.user.role) ? {branchId:req.user.memberBranchId||'__none__'} : {}),
                    // Filter by branch via query if supplied.
                    ...(['OWNER','MANAGER','PLATFORM_ADMIN'].includes(req.user.role) && req.query.branchId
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

            await assertBranch(prisma,req.user,body.branchId!);
            if(body.customerId && !await prisma.customer.findFirst({where:{id:body.customerId,businessId:user.activeBusinessId}})) throw Error('Customer does not belong to this business');
            const productMap=await loadProductsForConversion(body.items.map(i=>i.productId));
            const itemsWithBaseQty=body.items.map(i=>{const p=productMap.get(i.productId);assertProductBranch(p,user.activeBusinessId!,body.branchId!);const u=resolveSaleUnit(p,i.productUnitId||i.unitName);const baseQty=toBaseQuantity(p,u,i.quantity);if(!configuredPrice(u).eq(i.unitPrice))throw Error('Unit price changed; refresh the product');return {item:{...i,// A loose amount has no saved unit to point at: the column is a
                // foreign key to ProductUnit, so it stays empty for those.
                productUnitId:u.isLoose?null:u.id,unitName:u.name,productName:p.name},baseQty,unitMultiplier:u.baseUnitQty,quantityKind:u.quantityKind,baseUnitName:p.units.find((b:any)=>b.isBaseUnit).abbreviation};});
            const total=itemsWithBaseQty.reduce((sum,i)=>sum.plus(new Decimal(i.item.unitPrice).times(i.item.quantity)),new Decimal(0)).toDecimalPlaces(2);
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
                        create: itemsWithBaseQty.map(({ item: i, baseQty, unitMultiplier, quantityKind, baseUnitName }) => ({
                            productId: i.productId,
                            productUnitId: i.productUnitId ?? null,
                            quantity: new Decimal(i.quantity),
                            unitPrice: new Decimal(i.unitPrice),
                            unitName: i.unitName, quantityKind, baseUnitName,
                            productName: i.productName,
                            baseQty: new Decimal(baseQty),
                            unitMultiplier: new Decimal(unitMultiplier),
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
                await assertBranch(prisma,req.user,cart.branchId!);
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
            await assertBranch(prisma,req.user,cart.branchId!);
            await prisma.heldCart.delete({ where: { id } });
            return res.json({ ok: true });
        } catch (error) {
            console.error('Delete held cart error:', error);
            return res.status(500).json({ error: 'Failed to delete held cart' });
        }
    }
}
