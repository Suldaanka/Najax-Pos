import { Response } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';

export const DEFAULT_UNITS: Array<{ name: string; code: string; measurementType?:string }> = [
    { name: 'Piece', code: 'pcs' }, { name: 'Box', code: 'box' }, { name: 'Carton', code: 'ctn' },
    { name: 'Dozen', code: 'doz' }, { name: 'Kilogram', code: 'kg', measurementType:'WEIGHT' }, { name: 'Liter', code: 'L', measurementType:'VOLUME' },
    { name: 'Pack', code: 'pk' }, { name: 'Bottle', code: 'btl' }, { name: 'Gram', code: 'g', measurementType:'WEIGHT' }, { name: 'Milliliter', code: 'ml', measurementType:'VOLUME' },
];

const publicUnit = (u: any) => ({
    id: u.id,
    name: u.name,
    code: u.code,
    category: u.category,
    isActive: u.isActive,
    isSystem: u.isSystem, measurementType: u.category === 'Weight' ? 'WEIGHT' : u.category === 'Volume' ? 'VOLUME' : 'COUNT',
});

export class UnitController {
    /**
     * Optional one-time seed for new businesses. The signup flow no longer
     * calls this — users start with an empty Units catalogue and add only
     * the units they actually need. Kept exported so the previous migration
     * script (if any) can still import it.
     */
    static async seedDefaultUnits(businessId: string, db: typeof prisma = prisma) {
        await db.unit.createMany({
            data: DEFAULT_UNITS.map((unit) => ({
                name:unit.name,code:unit.code,
                businessId,
                category: unit.measurementType==='WEIGHT'?'Weight':unit.measurementType==='VOLUME'?'Volume':'Quantity',
                unitCount: null,
                isSystem: false,
            })),
            skipDuplicates: true,
        });
    }

    static async getUnits(req: AuthRequest, res: Response) {
        try {
            const businessId = req.user?.activeBusinessId;
            if (!businessId) return res.status(400).json({ error: 'No active business selected' });
            // No auto-seeding. The Units page starts empty so users can
            // intentionally build the catalogue they want.
            const units = await prisma.unit.findMany({ where: { businessId }, orderBy: { name: 'asc' } });
            return res.json(units.map(publicUnit));
        } catch { return res.status(500).json({ error: 'Failed to load units' }); }
    }

    static async save(req: AuthRequest, res: Response, creating: boolean) {
        try {
            const businessId = req.user?.activeBusinessId;
            if (!businessId) return res.status(400).json({ error: 'No active business selected' });
            const id = String(req.params.id || '');
            const existing = creating ? null : await prisma.unit.findFirst({ where: { id, businessId } });
            if (!creating && !existing) return res.status(404).json({ error: 'Unit not found' });
            const name = String(req.body.name || '').trim();
            const code = String(req.body.code || '').trim();
            if (!name || !code) return res.status(400).json({ error: 'Name and short code are required' });
            const duplicate = await prisma.unit.findFirst({
                where: {
                    businessId,
                    ...(creating ? {} : { id: { not: id } }),
                    OR: [
                        { name: { equals: name, mode: 'insensitive' } },
                        { code: { equals: code, mode: 'insensitive' } },
                    ],
                },
            });
            if (duplicate) return res.status(400).json({ error: 'That name or code is already used' });
            const measurementType=req.body.measurementType;
            if(!['COUNT','WEIGHT','VOLUME'].includes(measurementType))return res.status(400).json({error:'Select Count, Weight or Volume'});
            const category=measurementType==='WEIGHT'?'Weight':measurementType==='VOLUME'?'Volume':'Quantity';
            const data = { name, code, category };
            const unit = creating
                ? await prisma.unit.create({ data: { ...data, businessId, unitCount: null } })
                : await prisma.unit.update({ where: { id }, data });
            return res.status(creating ? 201 : 200).json(publicUnit(unit));
        } catch { return res.status(400).json({ error: 'Could not save unit' }); }
    }

    static createUnit(req: AuthRequest, res: Response) { return UnitController.save(req, res, true); }
    static updateUnit(req: AuthRequest, res: Response) { return UnitController.save(req, res, false); }
    static async toggleActive(req: AuthRequest, res: Response) {
        const businessId = req.user?.activeBusinessId;
        if (!businessId) return res.status(400).json({ error: 'No active business selected' });
        const unit = await prisma.unit.findFirst({ where: { id: String(req.params.id), businessId } });
        if (!unit) return res.status(404).json({ error: 'Unit not found' });
        return res.json(publicUnit(await prisma.unit.update({ where: { id: unit.id }, data: { isActive: !unit.isActive } })));
    }
    static async deleteUnit(req: AuthRequest, res: Response) {
    const businessId = req.user?.activeBusinessId;
    if (!businessId) return res.status(400).json({ error: 'No active business selected' });
    const unit = await prisma.unit.findFirst({ where: { id: String(req.params.id), businessId } });
    if (!unit) return res.status(404).json({ error: 'Unit not found' });
    const used = await prisma.product.count({ where: { businessId, OR: [{ unitId: unit.id }, { units: { some: { OR: [{ abbreviation: { equals: unit.code, mode: 'insensitive' } }, { name: { equals: unit.name, mode: 'insensitive' } }] } } }] } });
    if (used) return res.status(400).json({ error: 'This unit is used by products. Deactivate it instead.' });
    await prisma.unit.delete({ where: { id: unit.id } });
    return res.json({ ok: true });
  }
}
