import { Response } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';

export const DEFAULT_UNITS = [
  // Quantity
  { name: 'Piece', code: 'pcs', category: 'Quantity', description: 'Individual item or piece', unitCount: 1 },
  { name: 'Unit', code: 'unit', category: 'Quantity', description: 'Single unit', unitCount: 1 },
  { name: 'Item', code: 'item', category: 'Quantity', description: 'Single merchandise item', unitCount: 1 },

  // Packaging
  { name: 'Carton', code: 'ctn', category: 'Packaging', description: 'Standard shipping carton', unitCount: 24 },
  { name: 'Box', code: 'box', category: 'Packaging', description: 'Storage or retail box', unitCount: 10 },
  { name: 'Pack', code: 'pk', category: 'Packaging', description: 'Multipack packaging', unitCount: 6 },
  { name: 'Dozen', code: 'doz', category: 'Packaging', description: 'Package containing 12 pieces', unitCount: 12 },
  { name: 'Case', code: 'cs', category: 'Packaging', description: 'Wholesale case packaging', unitCount: 24 },

  // Weight
  { name: 'Gram', code: 'g', category: 'Weight', description: 'Metric gram', unitCount: 1 },
  { name: 'Kilogram', code: 'kg', category: 'Weight', description: 'Standard metric kilogram (1000g)', unitCount: 1 },
  { name: 'Milligram', code: 'mg', category: 'Weight', description: 'Metric milligram (0.001g)', unitCount: 0.001 },
  { name: 'Ton', code: 't', category: 'Weight', description: 'Metric ton (1000kg)', unitCount: 1000 },

  // Volume
  { name: 'Milliliter', code: 'ml', category: 'Volume', description: 'Metric milliliter', unitCount: 1 },
  { name: 'Liter', code: 'L', category: 'Volume', description: 'Standard metric liter (1000ml)', unitCount: 1 },

  // Length
  { name: 'Centimeter', code: 'cm', category: 'Length', description: 'Metric centimeter', unitCount: 1 },
  { name: 'Meter', code: 'm', category: 'Length', description: 'Metric meter (100cm)', unitCount: 1 },
];

export class UnitController {
  /**
   * Helper to ensure default units exist for a business (disabled - user manages own units).
   */
  static async seedDefaultUnits(businessId: string) {
    // Disabled to allow users full control over their custom units
    return;
  }

  /**
   * Get all units for the authenticated user's active business.
   */
  static async getUnits(req: AuthRequest, res: Response) {
    try {
      const businessId = (req.query.businessId as string) || req.user?.activeBusinessId;
      if (!businessId) {
        return res.status(400).json({ error: 'businessId is required' });
      }

      const units = await prisma.unit.findMany({
        where: { businessId, isSystem: false },
        orderBy: [{ category: 'asc' }, { name: 'asc' }],
      });

      // Calculate usedByProductsCount for each unit
      const products = await prisma.product.findMany({
        where: { businessId },
        select: { id: true, unit: true, unitId: true },
      });

      const unitsWithUsage = units.map((u) => {
        const usageCount = products.filter(
          (p) =>
            p.unitId === u.id ||
            p.unit?.toLowerCase() === u.code.toLowerCase() ||
            p.unit?.toLowerCase() === u.name.toLowerCase()
        ).length;

        return {
          ...u,
          usedByProductsCount: usageCount,
        };
      });

      return res.json(unitsWithUsage);
    } catch (error: any) {
      console.error('Get units error:', error);
      return res.status(500).json({ error: 'Failed to fetch units', details: error.message });
    }
  }

  /**
   * Create a new custom unit.
   */
  static async createUnit(req: AuthRequest, res: Response) {
    try {
      const businessId = req.body.businessId || req.user?.activeBusinessId;
      if (!businessId) {
        return res.status(400).json({ error: 'businessId is required' });
      }

      const { name, code, category, description, isActive, unitCount } = req.body;

      const trimmedName = (name || '').trim();
      const trimmedCode = (code || '').trim().toLowerCase();
      const trimmedCategory = (category || 'Quantity').trim();

      if (!trimmedName || !trimmedCode) {
        return res.status(400).json({ error: 'Unit name and short code are required' });
      }

      // Check for duplicate name or code within the business
      const duplicate = await prisma.unit.findFirst({
        where: {
          businessId,
          OR: [
            { name: { equals: trimmedName, mode: 'insensitive' } },
            { code: { equals: trimmedCode, mode: 'insensitive' } },
          ],
        },
      });

      if (duplicate) {
        return res.status(400).json({
          error: `A unit with the name "${trimmedName}" or code "${trimmedCode}" already exists.`,
        });
      }

      const parsedUnitCount = unitCount !== undefined && unitCount !== null && !isNaN(Number(unitCount))
        ? Number(unitCount)
        : 1;

      const unit = await prisma.unit.create({
        data: {
          businessId,
          name: trimmedName,
          code: trimmedCode,
          category: trimmedCategory,
          description: description?.trim() || null,
          unitCount: parsedUnitCount > 0 ? parsedUnitCount : 1,
          isActive: isActive !== undefined ? Boolean(isActive) : true,
          isSystem: false,
        },
      });

      return res.status(201).json({
        ...unit,
        usedByProductsCount: 0,
      });
    } catch (error: any) {
      console.error('Create unit error:', error);
      return res.status(500).json({ error: 'Failed to create unit', details: error.message });
    }
  }

  /**
   * Update an existing unit.
   */
  static async updateUnit(req: AuthRequest, res: Response) {
    try {
      const { id } = req.params as { id: string };
      const businessId = req.body.businessId || req.user?.activeBusinessId;

      if (!businessId) {
        return res.status(400).json({ error: 'businessId is required' });
      }

      const existing = await prisma.unit.findUnique({ where: { id } });
      if (!existing || existing.businessId !== businessId) {
        return res.status(404).json({ error: 'Unit not found' });
      }

      const { name, code, category, description, isActive, unitCount } = req.body;

      const trimmedName = name ? name.trim() : existing.name;
      const trimmedCode = code ? code.trim().toLowerCase() : existing.code;
      const trimmedCategory = category ? category.trim() : existing.category;

      // Duplicate check excluding self
      if (name || code) {
        const duplicate = await prisma.unit.findFirst({
          where: {
            businessId,
            id: { not: id },
            OR: [
              { name: { equals: trimmedName, mode: 'insensitive' } },
              { code: { equals: trimmedCode, mode: 'insensitive' } },
            ],
          },
        });

        if (duplicate) {
          return res.status(400).json({
            error: `Another unit with name "${trimmedName}" or code "${trimmedCode}" already exists.`,
          });
        }
      }

      const parsedUnitCount = unitCount !== undefined && unitCount !== null && !isNaN(Number(unitCount))
        ? Number(unitCount)
        : existing.unitCount;

      const updated = await prisma.unit.update({
        where: { id },
        data: {
          name: trimmedName,
          code: trimmedCode,
          category: trimmedCategory,
          description: description !== undefined ? (description?.trim() || null) : existing.description,
          unitCount: parsedUnitCount !== null && Number(parsedUnitCount) > 0 ? parsedUnitCount : existing.unitCount,
          isActive: isActive !== undefined ? Boolean(isActive) : existing.isActive,
        },
      });

      const usageCount = await prisma.product.count({
        where: {
          businessId,
          OR: [
            { unitId: id },
            { unit: { equals: updated.code, mode: 'insensitive' } },
            { unit: { equals: updated.name, mode: 'insensitive' } },
          ],
        },
      });

      return res.json({
        ...updated,
        usedByProductsCount: usageCount,
      });
    } catch (error: any) {
      console.error('Update unit error:', error);
      return res.status(500).json({ error: 'Failed to update unit', details: error.message });
    }
  }

  /**
   * Toggle unit active / inactive state.
   */
  static async toggleActive(req: AuthRequest, res: Response) {
    try {
      const { id } = req.params as { id: string };
      const businessId = (req.query.businessId as string) || req.user?.activeBusinessId;

      const existing = await prisma.unit.findUnique({ where: { id } });
      if (!existing || (businessId && existing.businessId !== businessId)) {
        return res.status(404).json({ error: 'Unit not found' });
      }

      const updated = await prisma.unit.update({
        where: { id },
        data: { isActive: !existing.isActive },
      });

      return res.json(updated);
    } catch (error: any) {
      console.error('Toggle active error:', error);
      return res.status(500).json({ error: 'Failed to toggle unit status' });
    }
  }

  /**
   * Delete a unit. Blocks destructive delete if used by products.
   */
  static async deleteUnit(req: AuthRequest, res: Response) {
    try {
      const { id } = req.params as { id: string };
      const businessId = (req.query.businessId as string) || req.user?.activeBusinessId;

      const existing = await prisma.unit.findUnique({ where: { id } });
      if (!existing || (businessId && existing.businessId !== businessId)) {
        return res.status(404).json({ error: 'Unit not found' });
      }

      // Check if unit is in use by products
      const usageCount = await prisma.product.count({
        where: {
          businessId: existing.businessId || undefined,
          OR: [
            { unitId: id },
            { unit: { equals: existing.code, mode: 'insensitive' } },
            { unit: { equals: existing.name, mode: 'insensitive' } },
          ],
        },
      });

      if (usageCount > 0) {
        return res.status(400).json({
          error: `This unit is currently used by ${usageCount} product${usageCount > 1 ? 's' : ''}.`,
          message: 'Destructive deletion is prevented to preserve historical inventory and sales records. Please deactivate the unit instead.',
          usedByProductsCount: usageCount,
          canDeactivate: true,
        });
      }

      await prisma.unit.delete({ where: { id } });
      return res.status(200).json({ message: 'Unit deleted successfully' });
    } catch (error: any) {
      console.error('Delete unit error:', error);
      return res.status(500).json({ error: 'Failed to delete unit', details: error.message });
    }
  }
}
