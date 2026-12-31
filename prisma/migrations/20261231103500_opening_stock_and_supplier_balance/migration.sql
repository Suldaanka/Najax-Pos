-- Additive migration for opening stock movements and supplier opening balances.
ALTER TYPE "StockLogType" ADD VALUE IF NOT EXISTS 'OPENING_STOCK';

ALTER TABLE "Supplier"
ADD COLUMN IF NOT EXISTS "openingBalance" DECIMAL(65, 30) NOT NULL DEFAULT 0;
