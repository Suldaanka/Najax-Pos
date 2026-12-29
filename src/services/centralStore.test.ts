import assert from 'node:assert/strict';
import test from 'node:test';
import Decimal from 'decimal.js';
import {
  adjustStoreStock,
  createStockRequest,
  dispatchTransfer,
  receiveBranchTransfer,
  receiveStoreStock,
  reviewStockRequest,
} from './centralStoreService';

/**
 * In-memory transactional Prisma test harness verifying the complete
 * Central Store -> Branch supply chain workflow:
 *   Receive stock -> Branch request -> Partial approval -> Dispatch
 *   -> Duplicate dispatch guard -> Partial branch receipt + damaged/missing
 *   -> Duplicate receipt guard -> Reconciliation & Audit trail.
 */
function createMockTx() {
  let seq = 1;
  const nextId = (prefix: string) => `${prefix}_${seq++}`;

  const state = {
    centralStores: [] as any[],
    centralStoreUsers: [] as any[],
    branches: [
      { id: 'br_1', businessId: 'biz_1', name: 'Downtown Branch', managerId: 'usr_bm' },
      { id: 'br_2', businessId: 'biz_1', name: 'Airport Branch', managerId: 'usr_bm2' },
    ],
    products: [
      {
        id: 'prod_water',
        businessId: 'biz_1',
        branchId: 'br_1',
        name: 'Bottled Water',
        categoryId: null,
        brandId: null,
        measurementKind: 'COUNT',
        baseUnit: 'pcs',
        purchaseUnitName: 'Carton',
        purchaseUnitQuantity: new Decimal(24),
        unitId: null,
        costPrice: new Decimal(0.5),
        sellingPrice: new Decimal(1),
        lowStockThreshold: 10,
        imageUrl: null,
        stockQuantity: new Decimal(0),
        units: [
          { id: 'u_pcs', productId: 'prod_water', name: 'Piece', baseUnitQty: new Decimal(1), sellingPrice: new Decimal(1), isBaseUnit: true, quantityKind: 'COUNT' },
          { id: 'u_ctn', productId: 'prod_water', name: 'Carton', baseUnitQty: new Decimal(24), sellingPrice: new Decimal(24), isBaseUnit: false, quantityKind: 'COUNT' },
        ],
      },
    ],
    inventoryLevels: [] as any[],
    stockLogs: [] as any[],
    purchases: [{ id: 'po_1', businessId: 'biz_1', supplierId: 'sup_1' }],
    storeInventory: [] as any[],
    storeMovements: [] as any[],
    stockRequests: [] as any[],
    stockRequestItems: [] as any[],
    transfers: [] as any[],
    transferItems: [] as any[],
    receipts: [] as any[],
    receiptItems: [] as any[],
    notifications: [] as any[],
    auditLogs: [] as any[],
  };

  const tx: any = {
    $queryRaw: async () => [],
    centralStore: {
      findUnique: async ({ where }: any) => state.centralStores.find((s) => s.businessId === where.businessId) ?? null,
      create: async ({ data }: any) => {
        const row = { id: nextId('cs'), ...data };
        state.centralStores.push(row);
        return row;
      },
    },
    centralStoreUser: {
      findUnique: async ({ where }: any) =>
        state.centralStoreUsers.find(
          (u) => u.storeId === where.storeId_userId.storeId && u.userId === where.storeId_userId.userId,
        ) ?? null,
      findMany: async ({ where }: any) =>
        state.centralStoreUsers.filter((u) => u.storeId === where.storeId && (!where.isActive || u.isActive) && (!where.role || u.role === where.role)),
    },
    branch: {
      findFirst: async ({ where }: any) =>
        state.branches.find((b) => b.id === where.id && b.businessId === where.businessId) ?? null,
    },
    purchase: {
      findFirst: async ({ where }: any) =>
        state.purchases.find((p) => p.id === where.id && p.businessId === where.businessId) ?? null,
    },
    product: {
      findFirst: async ({ where }: any) => {
        if (where.id) return state.products.find((p) => p.id === where.id && p.businessId === where.businessId) ?? null;
        return state.products.find((p) => p.businessId === where.businessId && p.branchId === where.branchId) ?? null;
      },
      findUnique: async ({ where }: any) => state.products.find((p) => p.id === where.id) ?? null,
      update: async ({ where, data }: any) => {
        const p = state.products.find((x) => x.id === where.id)!;
        Object.assign(p, data);
        return p;
      },
    },
    inventoryLevel: {
      findUnique: async ({ where }: any) =>
        state.inventoryLevels.find(
          (l) => l.productId === where.productId_branchId.productId && l.branchId === where.productId_branchId.branchId,
        ) ?? null,
      findMany: async ({ where }: any) => state.inventoryLevels.filter((l) => l.productId === where.productId),
      upsert: async ({ where, create, update }: any) => {
        const existing = state.inventoryLevels.find(
          (l) => l.productId === where.productId_branchId.productId && l.branchId === where.productId_branchId.branchId,
        );
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const row = { id: nextId('il'), ...create };
        state.inventoryLevels.push(row);
        return row;
      },
    },
    stockLog: {
      create: async ({ data }: any) => {
        const row = { id: nextId('sl'), ...data };
        state.stockLogs.push(row);
        return row;
      },
    },
    storeInventory: {
      findUnique: async ({ where }: any) =>
        state.storeInventory.find(
          (i) => i.storeId === where.storeId_productId.storeId && i.productId === where.storeId_productId.productId,
        ) ?? null,
      upsert: async ({ where, create, update }: any) => {
        const existing = state.storeInventory.find(
          (i) => i.storeId === where.storeId_productId.storeId && i.productId === where.storeId_productId.productId,
        );
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const row = { id: nextId('si'), reservedQty: new Decimal(0), inTransitQty: new Decimal(0), ...create };
        state.storeInventory.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = state.storeInventory.find((i) => i.id === where.id)!;
        Object.assign(row, data);
        return row;
      },
    },
    storeStockMovement: {
      findFirst: async ({ where }: any) =>
        state.storeMovements.find((m) => m.storeId === where.storeId && m.purchaseId === where.purchaseId && m.type === where.type) ?? null,
      create: async ({ data }: any) => {
        const row = { id: nextId('sm'), ...data };
        state.storeMovements.push(row);
        return row;
      },
    },
    stockRequest: {
      create: async ({ data }: any) => {
        const { items, ...rest } = data;
        const req = { id: nextId('req'), ...rest };
        state.stockRequests.push(req);
        const createdItems = (items?.create ?? []).map((it: any) => {
          const item = { id: nextId('ri'), requestId: req.id, approvedQty: null, approvedBaseQty: null, dispatchedBaseQty: new Decimal(0), ...it };
          state.stockRequestItems.push(item);
          return item;
        });
        return {
          ...req,
          branch: state.branches.find((b) => b.id === req.branchId),
          items: createdItems.map((ci: any) => ({ ...ci, product: state.products.find((p) => p.id === ci.productId) })),
        };
      },
      findFirst: async ({ where }: any) => {
        const req = state.stockRequests.find((r) => r.id === where.id && r.businessId === where.businessId);
        if (!req) return null;
        return {
          ...req,
          branch: state.branches.find((b) => b.id === req.branchId),
          items: state.stockRequestItems
            .filter((i) => i.requestId === req.id)
            .map((i) => ({ ...i, product: state.products.find((p) => p.id === i.productId) })),
        };
      },
      update: async ({ where, data }: any) => {
        const req = state.stockRequests.find((r) => r.id === where.id)!;
        Object.assign(req, data);
        return { ...req, branch: state.branches.find((b) => b.id === req.branchId), items: state.stockRequestItems.filter((i) => i.requestId === req.id) };
      },
    },
    stockRequestItem: {
      update: async ({ where, data }: any) => {
        const item = state.stockRequestItems.find((i) => i.id === where.id)!;
        if (data.dispatchedBaseQty?.increment) {
          item.dispatchedBaseQty = new Decimal(item.dispatchedBaseQty).plus(data.dispatchedBaseQty.increment);
        } else {
          Object.assign(item, data);
        }
        return item;
      },
    },
    centralStoreTransfer: {
      create: async ({ data }: any) => {
        const { items, ...rest } = data;
        const trf = { id: nextId('trf'), ...rest };
        state.transfers.push(trf);
        const createdItems = (items?.create ?? []).map((it: any) => {
          const item = {
            id: nextId('ti'),
            transferId: trf.id,
            dispatchedQty: new Decimal(0),
            dispatchedBaseQty: new Decimal(0),
            receivedBaseQty: new Decimal(0),
            damagedBaseQty: new Decimal(0),
            missingBaseQty: new Decimal(0),
            ...it,
          };
          state.transferItems.push(item);
          return item;
        });
        return {
          ...trf,
          branch: state.branches.find((b) => b.id === trf.branchId),
          items: createdItems.map((ci: any) => ({ ...ci, product: state.products.find((p) => p.id === ci.productId) })),
        };
      },
      findFirst: async ({ where }: any) => {
        const trf = state.transfers.find((t) => t.id === where.id && t.businessId === where.businessId);
        if (!trf) return null;
        return {
          ...trf,
          branch: state.branches.find((b) => b.id === trf.branchId),
          items: state.transferItems
            .filter((i) => i.transferId === trf.id)
            .map((i) => ({ ...i, product: state.products.find((p) => p.id === i.productId) })),
        };
      },
      update: async ({ where, data }: any) => {
        const trf = state.transfers.find((t) => t.id === where.id)!;
        Object.assign(trf, data);
        return { ...trf, branch: state.branches.find((b) => b.id === trf.branchId), items: state.transferItems.filter((i) => i.transferId === trf.id) };
      },
    },
    centralStoreTransferItem: {
      findMany: async ({ where }: any) => state.transferItems.filter((i) => i.transferId === where.transferId),
      update: async ({ where, data }: any) => {
        const item = state.transferItems.find((i) => i.id === where.id)!;
        Object.assign(item, data);
        return item;
      },
    },
    stockReceipt: {
      findUnique: async ({ where }: any) => state.receipts.find((r) => r.idempotencyKey === where.idempotencyKey) ?? null,
      create: async ({ data }: any) => {
        const { items, ...rest } = data;
        const rcv = { id: nextId('grn'), ...rest };
        state.receipts.push(rcv);
        const createdItems = (items?.create ?? []).map((it: any) => {
          const item = { id: nextId('gi'), receiptId: rcv.id, ...it };
          state.receiptItems.push(item);
          return item;
        });
        return { ...rcv, items: createdItems };
      },
    },
    notification: {
      create: async ({ data }: any) => {
        const row = { id: nextId('ntf'), ...data };
        state.notifications.push(row);
        return row;
      },
    },
    auditLog: {
      create: async ({ data }: any) => {
        const row = { id: nextId('aud'), ...data };
        state.auditLogs.push(row);
        return row;
      },
    },
  };

  return { tx, state };
}

test('full Central Store supply-chain workflow: receive -> request -> partial approve -> dispatch -> partial/discrepancy receive -> guards', async () => {
  const { tx, state } = createMockTx();
  const owner = { id: 'usr_owner', activeBusinessId: 'biz_1', role: 'OWNER' };
  const storeManager = { id: 'usr_sm', activeBusinessId: 'biz_1', role: 'STORE_MANAGER' };
  const branchManager = { id: 'usr_bm', activeBusinessId: 'biz_1', role: 'BRANCH_MANAGER', memberBranchId: 'br_1' };

  // 1. Receive 10 Cartons (240 pcs) into Central Store from Purchase Order po_1
  const received = await receiveStoreStock(tx, storeManager, {
    purchaseId: 'po_1',
    items: [{ productId: 'prod_water', quantity: 10, productUnitId: 'u_ctn', unitCost: 12 }],
  });
  assert.equal(received.movements.length, 1);
  assert.equal(state.storeInventory[0].quantity.toString(), '240');
  assert.equal(state.storeInventory[0].averageCost.toString(), '0.5');

  // Duplicate PO receive must be rejected
  await assert.rejects(
    () => receiveStoreStock(tx, storeManager, {
      purchaseId: 'po_1',
      items: [{ productId: 'prod_water', quantity: 10, productUnitId: 'u_ctn', unitCost: 12 }],
    }),
    /already been received/i,
  );

  // Negative stock adjustment must be blocked by default
  await assert.rejects(
    () => adjustStoreStock(tx, storeManager, { productId: 'prod_water', adjustment: -300, reason: 'Over-deduct' }),
    /Insufficient Central Store stock/i,
  );

  // 2. Branch Manager cannot request for another branch
  await assert.rejects(
    () => createStockRequest(tx, branchManager, {
      branchId: 'br_2',
      items: [{ productId: 'prod_water', quantity: 5, productUnitId: 'u_ctn' }],
    }),
    /assigned branch/i,
  );

  // Branch Manager submits request for 5 Cartons (120 pcs) for br_1
  const request = await createStockRequest(tx, branchManager, {
    branchId: 'br_1',
    priority: 'URGENT',
    items: [{ productId: 'prod_water', quantity: 5, productUnitId: 'u_ctn' }],
  });
  assert.equal(request.status, 'SUBMITTED');
  assert.equal(request.items[0].requestedBaseQty.toString(), '120');

  // 3. Store Manager partially approves 4 Cartons (96 pcs)
  const reviewed = await reviewStockRequest(tx, storeManager, request.id, {
    decision: 'APPROVE',
    reviewNote: 'Approving 4 cartons now',
    items: [{ requestItemId: request.items[0].id, approvedQty: 4 }],
  });
  assert.equal(reviewed.request.status, 'PARTIALLY_APPROVED');
  assert.ok(reviewed.transfer);
  assert.equal(reviewed.transfer!.status, 'PREPARING');
  assert.equal(state.storeInventory[0].reservedQty.toString(), '96');
  assert.equal(state.storeInventory[0].quantity.toString(), '240'); // Not deducted until dispatch!

  // 4. Store Manager dispatches the transfer
  const dispatched = await dispatchTransfer(tx, storeManager, reviewed.transfer!.id, {
    dispatchNote: 'Truck #4',
  });
  assert.equal(dispatched.status, 'IN_TRANSIT');
  assert.equal(state.storeInventory[0].quantity.toString(), '144'); // 240 - 96
  assert.equal(state.storeInventory[0].reservedQty.toString(), '0');
  assert.equal(state.storeInventory[0].inTransitQty.toString(), '96');
  assert.ok(state.notifications.some((n) => n.branchId === 'br_1' && n.title.includes(dispatched.transferNumber)));

  // Duplicate dispatch must be rejected!
  await assert.rejects(
    () => dispatchTransfer(tx, storeManager, dispatched.id),
    /already been/i,
  );

  // 5. Branch Manager confirms partial delivery first: 2 Cartons (48 pcs) received cleanly
  const transferItemId = dispatched.items[0].id;
  const rcv1 = await receiveBranchTransfer(tx, branchManager, dispatched.id, {
    idempotencyKey: 'grn-key-1',
    items: [{ transferItemId, receivedQty: 2 }],
  });
  assert.equal(rcv1.duplicate, false);
  assert.equal(rcv1.transfer!.status, 'PARTIALLY_RECEIVED');
  assert.equal(state.inventoryLevels[0].stockQuantity.toString(), '48'); // Branch gained only confirmed 48 pcs
  assert.equal(state.storeInventory[0].inTransitQty.toString(), '48'); // 96 - 48 still in transit

  // Duplicate receipt replay with same idempotencyKey returns safely without double-adding stock
  const dupRcv = await receiveBranchTransfer(tx, branchManager, dispatched.id, {
    idempotencyKey: 'grn-key-1',
    items: [{ transferItemId, receivedQty: 2 }],
  });
  assert.equal(dupRcv.duplicate, true);
  assert.equal(state.inventoryLevels[0].stockQuantity.toString(), '48'); // Unchanged!

  // 6. Second receipt reconciles remaining 2 Cartons: 1 good, 0.5 damaged (12 pcs), 0.5 missing (12 pcs)
  const rcv2 = await receiveBranchTransfer(tx, branchManager, dispatched.id, {
    idempotencyKey: 'grn-key-2',
    items: [{ transferItemId, receivedQty: 1, damagedQty: 0.5, missingQty: 0.5, discrepancyNote: 'Half carton crushed, half missing' }],
  });
  assert.equal(rcv2.transfer!.status, 'DISCREPANCY');
  assert.equal(state.inventoryLevels[0].stockQuantity.toString(), '72'); // 48 + 24 good pcs ONLY!
  assert.equal(state.storeInventory[0].inTransitQty.toString(), '0');
  assert.ok(rcv2.receipt.discrepancySummary?.includes('damaged'));

  // Trying to receive again after full reconciliation must be rejected
  await assert.rejects(
    () => receiveBranchTransfer(tx, owner, dispatched.id, {
      items: [{ transferItemId, receivedQty: 1 }],
    }),
    /cannot be received/i,
  );

  // Full traceable audit log recorded for every step
  const entities = state.auditLogs.map((a) => a.entity);
  assert.ok(entities.includes('CENTRAL_STORE_RECEIVE'));
  assert.ok(entities.includes('STOCK_REQUEST'));
  assert.ok(entities.includes('CENTRAL_STORE_DISPATCH'));
  assert.ok(entities.includes('STOCK_RECEIPT'));
});
