-- Add explicit per-product unit policy. Existing transaction values are not rewritten.
ALTER TABLE "Product" ADD COLUMN "unitConfigIssue" TEXT;
ALTER TABLE "ProductUnit" ADD COLUMN "costPrice" DECIMAL(65,30);
ALTER TABLE "ProductUnit" ADD COLUMN "quantityKind" TEXT NOT NULL DEFAULT 'COUNT';
ALTER TABLE "ProductUnit" ADD COLUMN "conversionQuantity" DECIMAL(65,30);
ALTER TABLE "ProductUnit" ADD COLUMN "conversionUnitCode" TEXT;
ALTER TABLE "SaleItem" ADD COLUMN "unitMultiplier" DECIMAL(65,30);
ALTER TABLE "SaleItem" ADD COLUMN "quantityKind" TEXT;
ALTER TABLE "SaleItem" ADD COLUMN "baseUnitName" TEXT;
ALTER TABLE "SaleItem" ADD COLUMN "unitSellingPrice" DECIMAL(65,30);
ALTER TABLE "SaleItem" ADD COLUMN "discountPercentage" DECIMAL(65,30) NOT NULL DEFAULT 0;
ALTER TABLE "PurchaseItem" ADD COLUMN "quantityKind" TEXT;
ALTER TABLE "PurchaseItem" ADD COLUMN "baseUnitName" TEXT;
ALTER TABLE "PurchaseItem" ADD COLUMN "unitCostPrice" DECIMAL(65,30);
ALTER TABLE "RefundItem" ADD COLUMN "saleItemId" TEXT;
ALTER TABLE "RefundItem" ADD COLUMN "unitPrice" DECIMAL(65,30);
ALTER TABLE "RefundItem" ADD COLUMN "quantityKind" TEXT;
ALTER TABLE "RefundItem" ADD COLUMN "baseUnitName" TEXT;
ALTER TABLE "StockTransferItem" ADD COLUMN "unitMultiplier" DECIMAL(65,30);
ALTER TABLE "StockTransferItem" ADD COLUMN "quantityKind" TEXT;
ALTER TABLE "StockTransferItem" ADD COLUMN "baseUnitName" TEXT;
ALTER TABLE "HeldCartItem" ADD COLUMN "quantityKind" TEXT;
ALTER TABLE "HeldCartItem" ADD COLUMN "baseUnitName" TEXT;
ALTER TABLE "StockLog" ADD COLUMN "selectedQuantity" DECIMAL(65,30);
ALTER TABLE "StockLog" ADD COLUMN "unitMultiplier" DECIMAL(65,30);
ALTER TABLE "StockLog" ADD COLUMN "unitName" TEXT;
ALTER TABLE "StockLog" ADD COLUMN "quantityKind" TEXT;
ALTER TABLE "StockLog" ADD COLUMN "baseUnitName" TEXT;
CREATE INDEX "RefundItem_saleItemId_idx" ON "RefundItem"("saleItemId");

-- Product prices are base prices only when the base identity is consistent.
UPDATE "Product" p SET "unitConfigIssue" = 'Base unit is labelled as packaging while pieces-per-package is configured. Review the physical stock, base unit and all unit prices; historical transactions were preserved.'
WHERE (lower(p.unit) IN ('ctn','carton','cartons') AND p."piecesPerCarton" > 1)
   OR (lower(p.unit) IN ('bag','pk','pack') AND p."piecesPerBag" > 1);
UPDATE "ProductUnit" u SET "costPrice" = p."costPrice"
FROM "Product" p WHERE u."productId"=p.id AND u."isBaseUnit" AND u."baseUnitQty"=1 AND p."unitConfigIssue" IS NULL AND lower(COALESCE(u.abbreviation,u.name))=lower(p.unit);
UPDATE "Product" p SET "unitConfigIssue" = 'Review unit configuration: every unit needs explicit cost and selling prices, one consistent base unit, and an explicit whole-item or measured policy.'
WHERE p."unitConfigIssue" IS NULL AND (
 (SELECT COUNT(*) FROM "ProductUnit" u WHERE u."productId"=p.id AND u."isBaseUnit" AND u."baseUnitQty"=1) <> 1
 OR EXISTS (SELECT 1 FROM "ProductUnit" u WHERE u."productId"=p.id AND (u."sellingPrice" IS NULL OR u."costPrice" IS NULL OR u."baseUnitQty"<=0 OR lower(COALESCE(u.abbreviation,u.name)) IN ('kg','kgs','g','l','ltr','lts','ml')))
);
-- Catalogue units describe names/codes only. Leave deprecated legacy columns
-- untouched; no application code reads their conversion defaults anymore.
