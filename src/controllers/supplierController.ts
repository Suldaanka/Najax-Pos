import { Response } from 'express';
import Decimal from 'decimal.js';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';
import { postSupplierOpeningBalance } from '../services/financialPosting';

export class SupplierController {
    static async getSuppliers(req: AuthRequest, res: Response) {
        try {
            const businessId = (req.query.businessId as string) || req.user?.activeBusinessId;

            if (!businessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const suppliers = await prisma.supplier.findMany({
                where: { businessId },
                orderBy: { name: 'asc' }
            });

            return res.json(suppliers);
        } catch (error) {
            console.error('Get suppliers error:', error);
            return res.status(500).json({ error: 'Failed to fetch suppliers' });
        }
    }

    static async createSupplier(req: AuthRequest, res: Response) {
        try {
            const { name, contactPerson, email, phone, address, openingBalance } = req.body;
            const businessId = req.body.businessId || req.user?.activeBusinessId;

            if (!businessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const opening = new Decimal(String(openingBalance ?? 0));
            if (!opening.isFinite() || opening.lt(0)) {
                return res.status(400).json({ error: 'Opening balance must be zero or positive' });
            }

            const supplier = await prisma.$transaction(async (tx) => {
                const created = await tx.supplier.create({
                    data: {
                        businessId,
                        name,
                        contactPerson,
                        email,
                        phone,
                        address,
                        openingBalance: opening.toDecimalPlaces(2),
                    }
                });

                if (opening.gt(0)) {
                    await postSupplierOpeningBalance(tx, {
                        businessId,
                        supplierId: created.id,
                        supplierName: created.name,
                        deltaAmount: opening.toDecimalPlaces(2),
                        createdById: req.user?.id ?? null,
                    });
                }

                return created;
            });

            return res.status(201).json(supplier);
        } catch (error) {
            console.error('Create supplier error:', error);
            return res.status(500).json({ error: 'Failed to create supplier' });
        }
    }

    static async updateSupplier(req: AuthRequest, res: Response) {
        try {
            const id = String(req.params.id);
            const { name, contactPerson, email, phone, address, openingBalance } = req.body;
            const businessId = req.user?.activeBusinessId;

            const existing = await prisma.supplier.findFirst({
                where: { id, ...(businessId ? { businessId } : {}) },
            });
            if (!existing) {
                return res.status(404).json({ error: 'Supplier not found' });
            }

            const nextOpening = openingBalance !== undefined
                ? new Decimal(String(openingBalance || 0))
                : new Decimal(existing.openingBalance?.toString() || '0');
            if (!nextOpening.isFinite() || nextOpening.lt(0)) {
                return res.status(400).json({ error: 'Opening balance must be zero or positive' });
            }
            const prevOpening = new Decimal(existing.openingBalance?.toString() || '0');
            const delta = nextOpening.toDecimalPlaces(2).minus(prevOpening.toDecimalPlaces(2));

            const supplier = await prisma.$transaction(async (tx) => {
                const updated = await tx.supplier.update({
                    where: { id },
                    data: {
                        name,
                        contactPerson,
                        email,
                        phone,
                        address,
                        openingBalance: nextOpening.toDecimalPlaces(2),
                    }
                });

                if (!delta.isZero()) {
                    await postSupplierOpeningBalance(tx, {
                        businessId: existing.businessId,
                        supplierId: updated.id,
                        supplierName: updated.name,
                        deltaAmount: delta,
                        referenceKey: `SUPPLIER-OPENING-ADJ-${updated.id}-${Date.now()}`,
                        createdById: req.user?.id ?? null,
                    });
                }

                return updated;
            });

            return res.json(supplier);
        } catch (error) {
            console.error('Update supplier error:', error);
            return res.status(500).json({ error: 'Failed to update supplier' });
        }
    }

    static async deleteSupplier(req: AuthRequest, res: Response) {
        try {
            const { id } = req.params as { id: string };
            const businessId = req.user?.activeBusinessId;
            if (!businessId) {
                return res.status(400).json({ error: 'No active business selected' });
            }

            const supplier = await prisma.supplier.findFirst({ where: { id, businessId } });
            if (!supplier) {
                return res.status(404).json({ error: 'Supplier not found' });
            }

            const purchaseCount = await prisma.purchase.count({ where: { supplierId: id, businessId } });
            if (purchaseCount > 0) {
                return res.status(409).json({
                    error: 'This supplier has purchase history, so they cannot be deleted.',
                });
            }

            await prisma.supplier.delete({
                where: { id }
            });

            return res.status(204).send();
        } catch (error) {
            console.error('Delete supplier error:', error);
            return res.status(500).json({ error: 'Failed to delete supplier' });
        }
    }
}
