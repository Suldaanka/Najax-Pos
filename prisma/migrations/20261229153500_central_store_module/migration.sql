-- Central Store Management Module (Additive, idempotent migration)

-- 1. Extend Role enum with STORE_MANAGER and STOREKEEPER
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'STORE_MANAGER';
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'STOREKEEPER';

-- 2. Create Central Store enums
DO $$ BEGIN
    CREATE TYPE "CentralStoreRole" AS ENUM ('STORE_MANAGER', 'STOREKEEPER');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE "StoreMovementType" AS ENUM ('RECEIVE', 'PURCHASE_RECEIVE', 'DISPATCH', 'ADJUSTMENT', 'RETURN_FROM_BRANCH', 'DAMAGED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE "StockRequestStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'APPROVED', 'PARTIALLY_APPROVED', 'REJECTED', 'DISPATCHED', 'RECEIVED', 'PARTIALLY_RECEIVED', 'CANCELLED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE "StoreTransferStatus" AS ENUM ('PREPARING', 'DISPATCHED', 'IN_TRANSIT', 'RECEIVED', 'PARTIALLY_RECEIVED', 'DISCREPANCY', 'CANCELLED');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 3. CentralStore (one Main Warehouse per Business)
CREATE TABLE IF NOT EXISTS "CentralStore" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "name" TEXT NOT NULL DEFAULT 'Main Warehouse',
    "code" TEXT DEFAULT 'WH-01',
    "address" TEXT,
    "phone" TEXT,
    "allowNegativeStock" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CentralStore_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "CentralStore_businessId_key" ON "CentralStore"("businessId");
ALTER TABLE "CentralStore" ADD CONSTRAINT "CentralStore_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 4. CentralStoreUser
CREATE TABLE IF NOT EXISTS "CentralStoreUser" (
    "id" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" "CentralStoreRole" NOT NULL DEFAULT 'STOREKEEPER',
    "canReceiveStock" BOOLEAN NOT NULL DEFAULT true,
    "canApproveRequests" BOOLEAN NOT NULL DEFAULT false,
    "canDispatch" BOOLEAN NOT NULL DEFAULT false,
    "canAdjustStock" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CentralStoreUser_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "CentralStoreUser_storeId_userId_key" ON "CentralStoreUser"("storeId", "userId");
CREATE INDEX IF NOT EXISTS "CentralStoreUser_userId_idx" ON "CentralStoreUser"("userId");
ALTER TABLE "CentralStoreUser" ADD CONSTRAINT "CentralStoreUser_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "CentralStore"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CentralStoreUser" ADD CONSTRAINT "CentralStoreUser_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 5. StoreInventory
CREATE TABLE IF NOT EXISTS "StoreInventory" (
    "id" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "quantity" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "reservedQty" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "inTransitQty" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "lowStockThreshold" INTEGER NOT NULL DEFAULT 10,
    "averageCost" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "StoreInventory_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "StoreInventory_storeId_productId_key" ON "StoreInventory"("storeId", "productId");
CREATE INDEX IF NOT EXISTS "StoreInventory_storeId_idx" ON "StoreInventory"("storeId");
CREATE INDEX IF NOT EXISTS "StoreInventory_productId_idx" ON "StoreInventory"("productId");
ALTER TABLE "StoreInventory" ADD CONSTRAINT "StoreInventory_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "CentralStore"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StoreInventory" ADD CONSTRAINT "StoreInventory_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 6. StockRequest & StockRequestItem
CREATE TABLE IF NOT EXISTS "StockRequest" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "requestNumber" TEXT NOT NULL,
    "status" "StockRequestStatus" NOT NULL DEFAULT 'SUBMITTED',
    "priority" TEXT NOT NULL DEFAULT 'NORMAL',
    "note" TEXT,
    "reviewNote" TEXT,
    "requestedById" TEXT,
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "StockRequest_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "StockRequest_businessId_requestNumber_key" ON "StockRequest"("businessId", "requestNumber");
CREATE INDEX IF NOT EXISTS "StockRequest_businessId_status_idx" ON "StockRequest"("businessId", "status");
CREATE INDEX IF NOT EXISTS "StockRequest_storeId_idx" ON "StockRequest"("storeId");
CREATE INDEX IF NOT EXISTS "StockRequest_branchId_idx" ON "StockRequest"("branchId");
ALTER TABLE "StockRequest" ADD CONSTRAINT "StockRequest_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StockRequest" ADD CONSTRAINT "StockRequest_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "CentralStore"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StockRequest" ADD CONSTRAINT "StockRequest_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StockRequest" ADD CONSTRAINT "StockRequest_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "StockRequest" ADD CONSTRAINT "StockRequest_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "StockRequestItem" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "productUnitId" TEXT,
    "unitName" TEXT NOT NULL,
    "unitMultiplier" DECIMAL(65,30) NOT NULL DEFAULT 1,
    "requestedQty" DECIMAL(65,30) NOT NULL,
    "requestedBaseQty" DECIMAL(65,30) NOT NULL,
    "approvedQty" DECIMAL(65,30),
    "approvedBaseQty" DECIMAL(65,30),
    "dispatchedBaseQty" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "note" TEXT,
    CONSTRAINT "StockRequestItem_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "StockRequestItem_requestId_idx" ON "StockRequestItem"("requestId");
CREATE INDEX IF NOT EXISTS "StockRequestItem_productId_idx" ON "StockRequestItem"("productId");
ALTER TABLE "StockRequestItem" ADD CONSTRAINT "StockRequestItem_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "StockRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StockRequestItem" ADD CONSTRAINT "StockRequestItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StockRequestItem" ADD CONSTRAINT "StockRequestItem_productUnitId_fkey" FOREIGN KEY ("productUnitId") REFERENCES "ProductUnit"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 7. CentralStoreTransfer & CentralStoreTransferItem
CREATE TABLE IF NOT EXISTS "CentralStoreTransfer" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "requestId" TEXT,
    "transferNumber" TEXT NOT NULL,
    "status" "StoreTransferStatus" NOT NULL DEFAULT 'PREPARING',
    "note" TEXT,
    "dispatchNote" TEXT,
    "preparedById" TEXT,
    "dispatchedById" TEXT,
    "dispatchedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CentralStoreTransfer_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "CentralStoreTransfer_businessId_transferNumber_key" ON "CentralStoreTransfer"("businessId", "transferNumber");
CREATE INDEX IF NOT EXISTS "CentralStoreTransfer_businessId_status_idx" ON "CentralStoreTransfer"("businessId", "status");
CREATE INDEX IF NOT EXISTS "CentralStoreTransfer_storeId_idx" ON "CentralStoreTransfer"("storeId");
CREATE INDEX IF NOT EXISTS "CentralStoreTransfer_branchId_idx" ON "CentralStoreTransfer"("branchId");
CREATE INDEX IF NOT EXISTS "CentralStoreTransfer_requestId_idx" ON "CentralStoreTransfer"("requestId");
ALTER TABLE "CentralStoreTransfer" ADD CONSTRAINT "CentralStoreTransfer_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CentralStoreTransfer" ADD CONSTRAINT "CentralStoreTransfer_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "CentralStore"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CentralStoreTransfer" ADD CONSTRAINT "CentralStoreTransfer_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CentralStoreTransfer" ADD CONSTRAINT "CentralStoreTransfer_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "StockRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CentralStoreTransfer" ADD CONSTRAINT "CentralStoreTransfer_preparedById_fkey" FOREIGN KEY ("preparedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CentralStoreTransfer" ADD CONSTRAINT "CentralStoreTransfer_dispatchedById_fkey" FOREIGN KEY ("dispatchedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "CentralStoreTransferItem" (
    "id" TEXT NOT NULL,
    "transferId" TEXT NOT NULL,
    "requestItemId" TEXT,
    "productId" TEXT NOT NULL,
    "productUnitId" TEXT,
    "unitName" TEXT NOT NULL,
    "unitMultiplier" DECIMAL(65,30) NOT NULL DEFAULT 1,
    "approvedQty" DECIMAL(65,30) NOT NULL,
    "approvedBaseQty" DECIMAL(65,30) NOT NULL,
    "dispatchedQty" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "dispatchedBaseQty" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "receivedBaseQty" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "damagedBaseQty" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "missingBaseQty" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "unitCost" DECIMAL(65,30) NOT NULL DEFAULT 0,
    CONSTRAINT "CentralStoreTransferItem_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "CentralStoreTransferItem_transferId_idx" ON "CentralStoreTransferItem"("transferId");
CREATE INDEX IF NOT EXISTS "CentralStoreTransferItem_productId_idx" ON "CentralStoreTransferItem"("productId");
ALTER TABLE "CentralStoreTransferItem" ADD CONSTRAINT "CentralStoreTransferItem_transferId_fkey" FOREIGN KEY ("transferId") REFERENCES "CentralStoreTransfer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CentralStoreTransferItem" ADD CONSTRAINT "CentralStoreTransferItem_requestItemId_fkey" FOREIGN KEY ("requestItemId") REFERENCES "StockRequestItem"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CentralStoreTransferItem" ADD CONSTRAINT "CentralStoreTransferItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CentralStoreTransferItem" ADD CONSTRAINT "CentralStoreTransferItem_productUnitId_fkey" FOREIGN KEY ("productUnitId") REFERENCES "ProductUnit"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 8. StoreStockMovement
CREATE TABLE IF NOT EXISTS "StoreStockMovement" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "type" "StoreMovementType" NOT NULL,
    "quantity" DECIMAL(65,30) NOT NULL,
    "oldStock" DECIMAL(65,30) NOT NULL,
    "newStock" DECIMAL(65,30) NOT NULL,
    "unitName" TEXT,
    "selectedQuantity" DECIMAL(65,30),
    "unitMultiplier" DECIMAL(65,30),
    "unitCost" DECIMAL(65,30),
    "reference" TEXT,
    "note" TEXT,
    "purchaseId" TEXT,
    "transferId" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "StoreStockMovement_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "StoreStockMovement_businessId_idx" ON "StoreStockMovement"("businessId");
CREATE INDEX IF NOT EXISTS "StoreStockMovement_storeId_createdAt_idx" ON "StoreStockMovement"("storeId", "createdAt");
CREATE INDEX IF NOT EXISTS "StoreStockMovement_productId_idx" ON "StoreStockMovement"("productId");
CREATE INDEX IF NOT EXISTS "StoreStockMovement_purchaseId_idx" ON "StoreStockMovement"("purchaseId");
CREATE INDEX IF NOT EXISTS "StoreStockMovement_transferId_idx" ON "StoreStockMovement"("transferId");
ALTER TABLE "StoreStockMovement" ADD CONSTRAINT "StoreStockMovement_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StoreStockMovement" ADD CONSTRAINT "StoreStockMovement_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "CentralStore"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StoreStockMovement" ADD CONSTRAINT "StoreStockMovement_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StoreStockMovement" ADD CONSTRAINT "StoreStockMovement_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "Purchase"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "StoreStockMovement" ADD CONSTRAINT "StoreStockMovement_transferId_fkey" FOREIGN KEY ("transferId") REFERENCES "CentralStoreTransfer"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "StoreStockMovement" ADD CONSTRAINT "StoreStockMovement_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 9. StockReceipt & StockReceiptItem
CREATE TABLE IF NOT EXISTS "StockReceipt" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "transferId" TEXT NOT NULL,
    "receiptNumber" TEXT NOT NULL,
    "idempotencyKey" TEXT,
    "note" TEXT,
    "discrepancySummary" TEXT,
    "receivedById" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "StockReceipt_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "StockReceipt_idempotencyKey_key" ON "StockReceipt"("idempotencyKey");
CREATE UNIQUE INDEX IF NOT EXISTS "StockReceipt_businessId_receiptNumber_key" ON "StockReceipt"("businessId", "receiptNumber");
CREATE INDEX IF NOT EXISTS "StockReceipt_businessId_idx" ON "StockReceipt"("businessId");
CREATE INDEX IF NOT EXISTS "StockReceipt_transferId_idx" ON "StockReceipt"("transferId");
CREATE INDEX IF NOT EXISTS "StockReceipt_branchId_idx" ON "StockReceipt"("branchId");
ALTER TABLE "StockReceipt" ADD CONSTRAINT "StockReceipt_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StockReceipt" ADD CONSTRAINT "StockReceipt_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "CentralStore"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StockReceipt" ADD CONSTRAINT "StockReceipt_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StockReceipt" ADD CONSTRAINT "StockReceipt_transferId_fkey" FOREIGN KEY ("transferId") REFERENCES "CentralStoreTransfer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StockReceipt" ADD CONSTRAINT "StockReceipt_receivedById_fkey" FOREIGN KEY ("receivedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "StockReceiptItem" (
    "id" TEXT NOT NULL,
    "receiptId" TEXT NOT NULL,
    "transferItemId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "unitName" TEXT NOT NULL,
    "unitMultiplier" DECIMAL(65,30) NOT NULL DEFAULT 1,
    "expectedBaseQty" DECIMAL(65,30) NOT NULL,
    "receivedQty" DECIMAL(65,30) NOT NULL,
    "receivedBaseQty" DECIMAL(65,30) NOT NULL,
    "damagedQty" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "damagedBaseQty" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "missingQty" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "missingBaseQty" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "discrepancyNote" TEXT,
    CONSTRAINT "StockReceiptItem_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "StockReceiptItem_receiptId_idx" ON "StockReceiptItem"("receiptId");
CREATE INDEX IF NOT EXISTS "StockReceiptItem_transferItemId_idx" ON "StockReceiptItem"("transferItemId");
CREATE INDEX IF NOT EXISTS "StockReceiptItem_productId_idx" ON "StockReceiptItem"("productId");
ALTER TABLE "StockReceiptItem" ADD CONSTRAINT "StockReceiptItem_receiptId_fkey" FOREIGN KEY ("receiptId") REFERENCES "StockReceipt"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StockReceiptItem" ADD CONSTRAINT "StockReceiptItem_transferItemId_fkey" FOREIGN KEY ("transferItemId") REFERENCES "CentralStoreTransferItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StockReceiptItem" ADD CONSTRAINT "StockReceiptItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;
