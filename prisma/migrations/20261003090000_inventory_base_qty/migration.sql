-- Add unit metadata to PurchaseItem / RefundItem / HeldCartItem so each
-- transaction records the unit the cashier actually used. Combined with
-- the applyStockMovement funnel in src/services/stockMovement.ts this
-- lets the system show "5 cartons" on receipts and ledger while still
-- keeping the canonical base-unit count for stock.

ALTER TABLE "PurchaseItem" ADD COLUMN IF NOT EXISTS "unitId" TEXT;
ALTER TABLE "PurchaseItem" ADD COLUMN IF NOT EXISTS "unitName" TEXT;
ALTER TABLE "PurchaseItem" ADD COLUMN IF NOT EXISTS "productUnitId" TEXT;
ALTER TABLE "PurchaseItem" ADD COLUMN IF NOT EXISTS "baseQty" DECIMAL(65,30);
ALTER TABLE "PurchaseItem" ADD COLUMN IF NOT EXISTS "unitMultiplier" DECIMAL(65,30);

ALTER TABLE "RefundItem" ADD COLUMN IF NOT EXISTS "unitId" TEXT;
ALTER TABLE "RefundItem" ADD COLUMN IF NOT EXISTS "unitName" TEXT;
ALTER TABLE "RefundItem" ADD COLUMN IF NOT EXISTS "baseQty" DECIMAL(65,30);
ALTER TABLE "RefundItem" ADD COLUMN IF NOT EXISTS "unitMultiplier" DECIMAL(65,30);

ALTER TABLE "HeldCartItem" ADD COLUMN IF NOT EXISTS "baseQty" DECIMAL(65,30);
ALTER TABLE "HeldCartItem" ADD COLUMN IF NOT EXISTS "unitMultiplier" DECIMAL(65,30);

-- Backfill legacy rows: when no conversion row exists, baseQty == quantity
-- and unitMultiplier == 1. This keeps existing balances valid until the
-- nightly job / inventory audit catches up.
UPDATE "PurchaseItem"
   SET "baseQty" = COALESCE("baseQty", "quantity"),
       "unitMultiplier" = COALESCE("unitMultiplier", 1)
 WHERE "baseQty" IS NULL;

UPDATE "RefundItem"
   SET "baseQty" = COALESCE("baseQty", "quantity"),
       "unitMultiplier" = COALESCE("unitMultiplier", 1)
 WHERE "baseQty" IS NULL;

UPDATE "HeldCartItem"
   SET "baseQty" = COALESCE("baseQty", "quantity"),
       "unitMultiplier" = COALESCE("unitMultiplier", 1)
 WHERE "baseQty" IS NULL;