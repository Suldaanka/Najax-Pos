import { AuditAction, CentralStoreRole } from '@prisma/client';
import Decimal from 'decimal.js';
import { Response } from 'express';
import { prisma } from '../lib/prisma';
import { AuthRequest } from '../middlewares/authMiddleware';
import {
  CentralStoreError,
  adjustStoreStock,
  createStockRequest,
  dispatchTransfer,
  ensureCentralStore,
  receiveBranchTransfer,
  receiveStoreStock,
  resolveStoreActorPermissions,
  reviewStockRequest,
  type StoreActor,
} from '../services/centralStoreService';

function getActor(req: AuthRequest): StoreActor {
  const businessId = req.user?.activeBusinessId;
  if (!req.user?.id || !businessId) {
    throw new CentralStoreError('Not authenticated or no active business selected', 401);
  }
  return {
    id: req.user.id,
    activeBusinessId: businessId,
    role: String(req.user.role || 'STAFF').toUpperCase(),
    memberBranchId: req.user.memberBranchId ?? null,
  };
}

function handleError(res: Response, error: unknown, label: string) {
  if (error instanceof CentralStoreError) {
    return res.status(error.status).json({ error: error.message });
  }
  console.error(`${label}:`, error);
  const msg = error instanceof Error ? error.message : 'Internal server error';
  return res.status(400).json({ error: msg });
}

export class CentralStoreController {
  /** 1. Central Store Dashboard */
  static async getDashboard(req: AuthRequest, res: Response) {
    try {
      const actor = getActor(req);
      const data = await prisma.$transaction(async (tx) => {
        const store = await ensureCentralStore(tx, actor.activeBusinessId);
        const permissions = await resolveStoreActorPermissions(tx, store.id, actor);

        const branchFilter = permissions.assignedBranchId ? { branchId: permissions.assignedBranchId } : {};

        const [inventoryRows, pendingRequests, preparingTransfers, inTransitTransfers, discrepancyTransfers, recentMovements] =
          await Promise.all([
            tx.storeInventory.findMany({
              where: { storeId: store.id },
              include: { product: { select: { id: true, name: true, baseUnit: true, costPrice: true } } },
            }),
            tx.stockRequest.count({
              where: { businessId: actor.activeBusinessId, storeId: store.id, status: 'SUBMITTED', ...branchFilter },
            }),
            tx.centralStoreTransfer.count({
              where: { businessId: actor.activeBusinessId, storeId: store.id, status: 'PREPARING', ...branchFilter },
            }),
            tx.centralStoreTransfer.count({
              where: {
                businessId: actor.activeBusinessId,
                storeId: store.id,
                status: { in: ['DISPATCHED', 'IN_TRANSIT', 'PARTIALLY_RECEIVED'] },
                ...branchFilter,
              },
            }),
            tx.centralStoreTransfer.count({
              where: { businessId: actor.activeBusinessId, storeId: store.id, status: 'DISCREPANCY', ...branchFilter },
            }),
            tx.storeStockMovement.findMany({
              where: { storeId: store.id },
              include: {
                product: { select: { id: true, name: true, baseUnit: true } },
                createdBy: { select: { id: true, name: true } },
              },
              orderBy: { createdAt: 'desc' },
              take: 10,
            }),
          ]);

        let totalValuation = new Decimal(0);
        let totalUnits = new Decimal(0);
        let totalInTransitUnits = new Decimal(0);
        let lowStockCount = 0;
        let outOfStockCount = 0;

        for (const row of inventoryRows) {
          const qty = new Decimal(row.quantity.toString());
          const cost = new Decimal(row.averageCost.toString() || row.product.costPrice?.toString() || '0');
          totalUnits = totalUnits.plus(qty);
          totalInTransitUnits = totalInTransitUnits.plus(new Decimal(row.inTransitQty.toString()));
          if (qty.gt(0)) totalValuation = totalValuation.plus(qty.times(cost));
          if (qty.lte(0)) outOfStockCount += 1;
          else if (qty.lte(row.lowStockThreshold)) lowStockCount += 1;
        }

        return {
          store,
          permissions,
          metrics: {
            trackedSkus: inventoryRows.length,
            totalUnits: Number(totalUnits.toFixed(2)),
            totalValuation: Number(totalValuation.toFixed(2)),
            totalInTransitUnits: Number(totalInTransitUnits.toFixed(2)),
            lowStockCount,
            outOfStockCount,
            pendingRequests,
            preparingTransfers,
            inTransitTransfers,
            discrepancyTransfers,
          },
          recentMovements,
        };
      });

      return res.json(data);
    } catch (error) {
      return handleError(res, error, 'Central Store dashboard error');
    }
  }

  /** Update Central Store settings (Admin/Owner only). */
  static async updateSettings(req: AuthRequest, res: Response) {
    try {
      const actor = getActor(req);
      const updated = await prisma.$transaction(async (tx) => {
        const store = await ensureCentralStore(tx, actor.activeBusinessId);
        const perms = await resolveStoreActorPermissions(tx, store.id, actor);
        if (!perms.isAdmin) throw new CentralStoreError('Only owners or admins can update Central Store settings', 403);

        const { name, code, address, phone, allowNegativeStock } = req.body ?? {};
        const next = await tx.centralStore.update({
          where: { id: store.id },
          data: {
            ...(typeof name === 'string' && name.trim() ? { name: name.trim() } : {}),
            ...(typeof code === 'string' ? { code: code.trim() || null } : {}),
            ...(typeof address === 'string' ? { address: address.trim() || null } : {}),
            ...(typeof phone === 'string' ? { phone: phone.trim() || null } : {}),
            ...(typeof allowNegativeStock === 'boolean' ? { allowNegativeStock } : {}),
          },
        });
        await tx.auditLog.create({
          data: {
            businessId: actor.activeBusinessId,
            userId: actor.id,
            action: AuditAction.UPDATE,
            entity: 'CENTRAL_STORE',
            entityId: store.id,
            details: JSON.stringify({ name: next.name, allowNegativeStock: next.allowNegativeStock }),
          },
        });
        return next;
      });
      return res.json(updated);
    } catch (error) {
      return handleError(res, error, 'Update Central Store settings error');
    }
  }

  /** 2. Store Inventory */
  static async listInventory(req: AuthRequest, res: Response) {
    try {
      const actor = getActor(req);
      const result = await prisma.$transaction(async (tx) => {
        const store = await ensureCentralStore(tx, actor.activeBusinessId);
        const rows = await tx.storeInventory.findMany({
          where: { storeId: store.id },
          include: {
            product: {
              select: {
                id: true,
                name: true,
                barcode: true,
                baseUnit: true,
                measurementKind: true,
                costPrice: true,
                sellingPrice: true,
                category: { select: { id: true, name: true } },
                units: { select: { id: true, name: true, baseUnitQty: true, isBaseUnit: true, quantityKind: true } },
              },
            },
          },
          orderBy: { updatedAt: 'desc' },
        });
        return rows.map((row) => {
          const qty = new Decimal(row.quantity.toString());
          const reserved = new Decimal(row.reservedQty.toString());
          const inTransit = new Decimal(row.inTransitQty.toString());
          const available = Decimal.max(0, qty.minus(reserved));
          const avgCost = new Decimal(row.averageCost.toString() || row.product.costPrice?.toString() || '0');
          const status = qty.lte(0) ? 'OUT_OF_STOCK' : qty.lte(row.lowStockThreshold) ? 'LOW_STOCK' : 'IN_STOCK';
          return {
            id: row.id,
            productId: row.productId,
            product: row.product,
            quantity: Number(qty.toFixed(4)),
            reservedQty: Number(reserved.toFixed(4)),
            availableQty: Number(available.toFixed(4)),
            inTransitQty: Number(inTransit.toFixed(4)),
            lowStockThreshold: row.lowStockThreshold,
            averageCost: Number(avgCost.toFixed(4)),
            valuation: Number(Decimal.max(0, qty).times(avgCost).toFixed(2)),
            status,
            updatedAt: row.updatedAt,
          };
        });
      });
      return res.json(result);
    } catch (error) {
      return handleError(res, error, 'List Central Store inventory error');
    }
  }

  /** 3 & 4. Stock Receiving + Purchase Receiving Integration */
  static async receiveStock(req: AuthRequest, res: Response) {
    try {
      const actor = getActor(req);
      const result = await prisma.$transaction(
        (tx) => receiveStoreStock(tx, actor, req.body),
        { timeout: 30_000, maxWait: 10_000 },
      );
      return res.status(201).json(result);
    } catch (error) {
      return handleError(res, error, 'Central Store receive stock error');
    }
  }

  static async listPendingPurchases(req: AuthRequest, res: Response) {
    try {
      const actor = getActor(req);
      const result = await prisma.$transaction(async (tx) => {
        const store = await ensureCentralStore(tx, actor.activeBusinessId);
        const receivedMoves = await tx.storeStockMovement.findMany({
          where: { storeId: store.id, purchaseId: { not: null } },
          select: { purchaseId: true },
        });
        const receivedIds = new Set(receivedMoves.map((m) => m.purchaseId).filter(Boolean) as string[]);
        const purchases = await tx.purchase.findMany({
          where: { businessId: actor.activeBusinessId },
          include: {
            supplier: { select: { id: true, name: true } },
            items: {
              include: {
                product: { select: { id: true, name: true, baseUnit: true } },
              },
            },
          },
          orderBy: { date: 'desc' },
          take: 30,
        });
        return purchases.map((p) => ({
          ...p,
          receivedInCentralStore: receivedIds.has(p.id),
        }));
      });
      return res.json(result);
    } catch (error) {
      return handleError(res, error, 'List pending purchases for Central Store error');
    }
  }

  /** 10. Stock Adjustments */
  static async adjustStock(req: AuthRequest, res: Response) {
    try {
      const actor = getActor(req);
      const result = await prisma.$transaction(
        (tx) => adjustStoreStock(tx, actor, req.body),
        { timeout: 20_000, maxWait: 10_000 },
      );
      return res.status(201).json(result);
    } catch (error) {
      return handleError(res, error, 'Central Store stock adjustment error');
    }
  }

  /** Warehouse movement ledger */
  static async listMovements(req: AuthRequest, res: Response) {
    try {
      const actor = getActor(req);
      const rows = await prisma.$transaction(async (tx) => {
        const store = await ensureCentralStore(tx, actor.activeBusinessId);
        return tx.storeStockMovement.findMany({
          where: {
            storeId: store.id,
            ...(req.query.productId ? { productId: String(req.query.productId) } : {}),
            ...(req.query.type ? { type: String(req.query.type) as any } : {}),
          },
          include: {
            product: { select: { id: true, name: true, baseUnit: true } },
            createdBy: { select: { id: true, name: true } },
            transfer: { select: { id: true, transferNumber: true, branch: { select: { id: true, name: true } } } },
          },
          orderBy: { createdAt: 'desc' },
          take: 100,
        });
      });
      return res.json(rows);
    } catch (error) {
      return handleError(res, error, 'List Central Store movements error');
    }
  }

  /** 5. Branch Stock Requests */
  static async listRequests(req: AuthRequest, res: Response) {
    try {
      const actor = getActor(req);
      const rows = await prisma.$transaction(async (tx) => {
        const store = await ensureCentralStore(tx, actor.activeBusinessId);
        const perms = await resolveStoreActorPermissions(tx, store.id, actor);
        return tx.stockRequest.findMany({
          where: {
            businessId: actor.activeBusinessId,
            storeId: store.id,
            ...(perms.assignedBranchId ? { branchId: perms.assignedBranchId } : {}),
            ...(req.query.status ? { status: String(req.query.status) as any } : {}),
          },
          include: {
            branch: { select: { id: true, name: true } },
            requestedBy: { select: { id: true, name: true } },
            reviewedBy: { select: { id: true, name: true } },
            items: {
              include: {
                product: { select: { id: true, name: true, baseUnit: true } },
              },
            },
            transfers: { select: { id: true, transferNumber: true, status: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: 100,
        });
      });
      return res.json(rows);
    } catch (error) {
      return handleError(res, error, 'List stock requests error');
    }
  }

  static async createRequest(req: AuthRequest, res: Response) {
    try {
      const actor = getActor(req);
      const created = await prisma.$transaction(
        (tx) => createStockRequest(tx, actor, req.body),
        { timeout: 20_000, maxWait: 10_000 },
      );
      return res.status(201).json(created);
    } catch (error) {
      return handleError(res, error, 'Create stock request error');
    }
  }

  /** 6. Request Approvals */
  static async reviewRequest(req: AuthRequest, res: Response) {
    try {
      const actor = getActor(req);
      const result = await prisma.$transaction(
        (tx) => reviewStockRequest(tx, actor, String(req.params.id), req.body),
        { timeout: 30_000, maxWait: 10_000 },
      );
      return res.json(result);
    } catch (error) {
      return handleError(res, error, 'Review stock request error');
    }
  }

  /** 7, 8, 9, 11. Stock Transfers, Dispatch Management, Branch Goods Receiving, Transfer History */
  static async listTransfers(req: AuthRequest, res: Response) {
    try {
      const actor = getActor(req);
      const rows = await prisma.$transaction(async (tx) => {
        const store = await ensureCentralStore(tx, actor.activeBusinessId);
        const perms = await resolveStoreActorPermissions(tx, store.id, actor);
        return tx.centralStoreTransfer.findMany({
          where: {
            businessId: actor.activeBusinessId,
            storeId: store.id,
            ...(perms.assignedBranchId ? { branchId: perms.assignedBranchId } : {}),
            ...(req.query.status ? { status: String(req.query.status) as any } : {}),
          },
          include: {
            branch: { select: { id: true, name: true } },
            request: { select: { id: true, requestNumber: true, priority: true } },
            preparedBy: { select: { id: true, name: true } },
            dispatchedBy: { select: { id: true, name: true } },
            items: {
              include: {
                product: { select: { id: true, name: true, baseUnit: true } },
              },
            },
            receipts: {
              include: {
                receivedBy: { select: { id: true, name: true } },
                items: true,
              },
              orderBy: { receivedAt: 'desc' },
            },
          },
          orderBy: { createdAt: 'desc' },
          take: 100,
        });
      });
      return res.json(rows);
    } catch (error) {
      return handleError(res, error, 'List Central Store transfers error');
    }
  }

  static async dispatch(req: AuthRequest, res: Response) {
    try {
      const actor = getActor(req);
      const updated = await prisma.$transaction(
        (tx) => dispatchTransfer(tx, actor, String(req.params.id), req.body),
        { timeout: 30_000, maxWait: 10_000 },
      );
      return res.json(updated);
    } catch (error) {
      return handleError(res, error, 'Dispatch Central Store transfer error');
    }
  }

  static async receiveAtBranch(req: AuthRequest, res: Response) {
    try {
      const actor = getActor(req);
      const result = await prisma.$transaction(
        (tx) => receiveBranchTransfer(tx, actor, String(req.params.id), req.body),
        { timeout: 30_000, maxWait: 10_000 },
      );
      return res.status(result.duplicate ? 200 : 201).json(result);
    } catch (error) {
      return handleError(res, error, 'Branch goods receiving error');
    }
  }

  /** 12. Store Reports */
  static async getReports(req: AuthRequest, res: Response) {
    try {
      const actor = getActor(req);
      const report = await prisma.$transaction(async (tx) => {
        const store = await ensureCentralStore(tx, actor.activeBusinessId);
        const perms = await resolveStoreActorPermissions(tx, store.id, actor);
        if (!perms.canViewReports) {
          throw new CentralStoreError('You do not have permission to view Central Store reports', 403);
        }

        const [inventory, transfers, receipts] = await Promise.all([
          tx.storeInventory.findMany({
            where: { storeId: store.id },
            include: {
              product: {
                select: {
                  id: true,
                  name: true,
                  baseUnit: true,
                  costPrice: true,
                  category: { select: { name: true } },
                },
              },
            },
          }),
          tx.centralStoreTransfer.findMany({
            where: { businessId: actor.activeBusinessId, storeId: store.id },
            include: {
              branch: { select: { id: true, name: true } },
              items: true,
            },
          }),
          tx.stockReceipt.findMany({
            where: { businessId: actor.activeBusinessId, storeId: store.id, discrepancySummary: { not: null } },
            include: {
              branch: { select: { id: true, name: true } },
              transfer: { select: { transferNumber: true } },
            },
            orderBy: { receivedAt: 'desc' },
            take: 25,
          }),
        ]);

        const categoryValuation = new Map<string, number>();
        let totalValuation = 0;
        const lowStockItems: Array<{ productId: string; name: string; quantity: number; threshold: number; baseUnit: string; status: string }> = [];

        for (const row of inventory) {
          const qty = Number(row.quantity.toString());
          const cost = Number(row.averageCost.toString() || row.product.costPrice?.toString() || '0');
          const val = Math.max(0, qty) * cost;
          totalValuation += val;
          const cat = row.product.category?.name ?? 'Uncategorized';
          categoryValuation.set(cat, (categoryValuation.get(cat) ?? 0) + val);
          if (qty <= row.lowStockThreshold) {
            lowStockItems.push({
              productId: row.productId,
              name: row.product.name,
              quantity: qty,
              threshold: row.lowStockThreshold,
              baseUnit: row.product.baseUnit,
              status: qty <= 0 ? 'OUT_OF_STOCK' : 'LOW_STOCK',
            });
          }
        }

        const branchMap = new Map<string, {
          branchId: string;
          branchName: string;
          transfersCount: number;
          dispatchedBaseQty: number;
          receivedBaseQty: number;
          damagedBaseQty: number;
          missingBaseQty: number;
        }>();

        for (const trf of transfers) {
          const entry = branchMap.get(trf.branchId) ?? {
            branchId: trf.branchId,
            branchName: trf.branch.name,
            transfersCount: 0,
            dispatchedBaseQty: 0,
            receivedBaseQty: 0,
            damagedBaseQty: 0,
            missingBaseQty: 0,
          };
          entry.transfersCount += 1;
          for (const item of trf.items) {
            entry.dispatchedBaseQty += Number(item.dispatchedBaseQty.toString());
            entry.receivedBaseQty += Number(item.receivedBaseQty.toString());
            entry.damagedBaseQty += Number(item.damagedBaseQty.toString());
            entry.missingBaseQty += Number(item.missingBaseQty.toString());
          }
          branchMap.set(trf.branchId, entry);
        }

        return {
          totalValuation: Number(totalValuation.toFixed(2)),
          categoryBreakdown: [...categoryValuation.entries()]
            .map(([category, value]) => ({ category, value: Number(value.toFixed(2)) }))
            .sort((a, b) => b.value - a.value),
          branchFulfillment: [...branchMap.values()],
          lowStockItems,
          discrepancies: receipts.map((r) => ({
            id: r.id,
            receiptNumber: r.receiptNumber,
            transferNumber: r.transfer.transferNumber,
            branchName: r.branch.name,
            summary: r.discrepancySummary,
            receivedAt: r.receivedAt,
          })),
        };
      });
      return res.json(report);
    } catch (error) {
      return handleError(res, error, 'Central Store reports error');
    }
  }

  /** 13. Store Manager & Storekeeper Management */
  static async listUsers(req: AuthRequest, res: Response) {
    try {
      const actor = getActor(req);
      const data = await prisma.$transaction(async (tx) => {
        const store = await ensureCentralStore(tx, actor.activeBusinessId);
        const [storeUsers, businessMembers] = await Promise.all([
          tx.centralStoreUser.findMany({
            where: { storeId: store.id },
            include: { user: { select: { id: true, name: true, email: true } } },
            orderBy: { createdAt: 'desc' },
          }),
          tx.businessMember.findMany({
            where: { businessId: actor.activeBusinessId, status: 'ACTIVE' },
            include: { user: { select: { id: true, name: true, email: true } } },
          }),
        ]);
        return { storeUsers, businessMembers };
      });
      return res.json(data);
    } catch (error) {
      return handleError(res, error, 'List Central Store users error');
    }
  }

  static async upsertUser(req: AuthRequest, res: Response) {
    try {
      const actor = getActor(req);
      const saved = await prisma.$transaction(async (tx) => {
        const store = await ensureCentralStore(tx, actor.activeBusinessId);
        const perms = await resolveStoreActorPermissions(tx, store.id, actor);
        if (!perms.canManageUsers) {
          throw new CentralStoreError('Only owners or admins can manage Central Store staff', 403);
        }

        const userId = String(req.body.userId ?? '').trim();
        const role = String(req.body.role ?? 'STOREKEEPER').toUpperCase() as CentralStoreRole;
        if (!userId) throw new CentralStoreError('Select a business member');
        if (role !== 'STORE_MANAGER' && role !== 'STOREKEEPER') {
          throw new CentralStoreError('Role must be STORE_MANAGER or STOREKEEPER');
        }

        const member = await tx.businessMember.findFirst({
          where: { businessId: actor.activeBusinessId, userId, status: 'ACTIVE' },
        });
        if (!member) throw new CentralStoreError('User is not an active member of this business', 404);

        const isMgr = role === 'STORE_MANAGER';
        const record = await tx.centralStoreUser.upsert({
          where: { storeId_userId: { storeId: store.id, userId } },
          create: {
            storeId: store.id,
            userId,
            role,
            canReceiveStock: req.body.canReceiveStock ?? true,
            canApproveRequests: req.body.canApproveRequests ?? isMgr,
            canDispatch: req.body.canDispatch ?? isMgr,
            canAdjustStock: req.body.canAdjustStock ?? isMgr,
            isActive: req.body.isActive ?? true,
          },
          update: {
            role,
            ...(typeof req.body.canReceiveStock === 'boolean' ? { canReceiveStock: req.body.canReceiveStock } : {}),
            ...(typeof req.body.canApproveRequests === 'boolean' ? { canApproveRequests: req.body.canApproveRequests } : {}),
            ...(typeof req.body.canDispatch === 'boolean' ? { canDispatch: req.body.canDispatch } : {}),
            ...(typeof req.body.canAdjustStock === 'boolean' ? { canAdjustStock: req.body.canAdjustStock } : {}),
            ...(typeof req.body.isActive === 'boolean' ? { isActive: req.body.isActive } : {}),
          },
          include: { user: { select: { id: true, name: true, email: true } } },
        });

        await tx.auditLog.create({
          data: {
            businessId: actor.activeBusinessId,
            userId: actor.id,
            action: AuditAction.UPDATE,
            entity: 'CENTRAL_STORE_USER',
            entityId: record.id,
            details: JSON.stringify({ targetUserId: userId, role }),
          },
        });
        return record;
      });
      return res.status(201).json(saved);
    } catch (error) {
      return handleError(res, error, 'Upsert Central Store user error');
    }
  }

  static async removeUser(req: AuthRequest, res: Response) {
    try {
      const actor = getActor(req);
      await prisma.$transaction(async (tx) => {
        const store = await ensureCentralStore(tx, actor.activeBusinessId);
        const perms = await resolveStoreActorPermissions(tx, store.id, actor);
        if (!perms.canManageUsers) {
          throw new CentralStoreError('Only owners or admins can remove Central Store staff', 403);
        }
        const existing = await tx.centralStoreUser.findFirst({
          where: { id: String(req.params.id), storeId: store.id },
        });
        if (!existing) throw new CentralStoreError('Store user assignment not found', 404);
        await tx.centralStoreUser.delete({ where: { id: existing.id } });
        await tx.auditLog.create({
          data: {
            businessId: actor.activeBusinessId,
            userId: actor.id,
            action: AuditAction.DELETE,
            entity: 'CENTRAL_STORE_USER',
            entityId: existing.id,
            details: JSON.stringify({ targetUserId: existing.userId }),
          },
        });
      });
      return res.status(204).send();
    } catch (error) {
      return handleError(res, error, 'Remove Central Store user error');
    }
  }
}
