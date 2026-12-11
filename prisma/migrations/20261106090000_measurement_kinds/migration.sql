-- ============================================================================
-- Measurement kinds.
--
-- A product is measured in exactly ONE kind and its stock is always kept in
-- the smallest unit of that kind:
--
--   COUNT  -> piece (pcs)
--   WEIGHT -> gram (g)
--   VOLUME -> millilitre (ml)
--
-- A carton or a sack is a selling unit that says how many base units it
-- holds; it can no longer be the base unit of a product.
-- ============================================================================

ALTER TABLE "Product" ADD COLUMN "measurementKind" TEXT NOT NULL DEFAULT 'COUNT';
ALTER TABLE "Product" ADD COLUMN "purchaseUnitName" TEXT;
ALTER TABLE "Product" ADD COLUMN "purchaseUnitQuantity" DECIMAL(65,30);
ALTER TABLE "ProductUnit" ADD COLUMN "unitCode" TEXT;

-- ---------------------------------------------------------------------------
-- 1. The measurement kind of a product follows the kind of its base unit.
-- ---------------------------------------------------------------------------
UPDATE "Product" p SET "measurementKind" = COALESCE(
  (SELECT u."quantityKind" FROM "ProductUnit" u WHERE u."productId" = p.id AND u."isBaseUnit" LIMIT 1),
  CASE
    WHEN lower(p."unit") IN ('kg', 'kgs', 'g', 'gr', 'gm', 'gram', 'grams') THEN 'WEIGHT'
    WHEN lower(p."unit") IN ('l', 'lt', 'ltr', 'lts', 'ml', 'liter', 'liters', 'litre', 'litres') THEN 'VOLUME'
    ELSE 'COUNT'
  END);

-- ---------------------------------------------------------------------------
-- 2. Products whose base unit is not the smallest of their kind are restated
--    in the new base unit. The factor is how many new base units one old base
--    unit holds (a kilogram is 1000 grams). The new base prices are captured
--    here, before any price is touched.
-- ---------------------------------------------------------------------------
CREATE TABLE "_unitMigration" (
  "productId" TEXT PRIMARY KEY,
  "factor" DECIMAL(65,30) NOT NULL,
  "toUnit" TEXT NOT NULL,
  "newCost" DECIMAL(65,30) NOT NULL,
  "newSelling" DECIMAL(65,30) NOT NULL
);

-- Weight: a kilogram base becomes grams.
INSERT INTO "_unitMigration" ("productId", "factor", "toUnit", "newCost", "newSelling")
SELECT p.id, 1000, 'g', p."costPrice" / 1000, p."sellingPrice" / 1000
FROM "Product" p
WHERE p."measurementKind" = 'WEIGHT'
  AND lower(p."unit") IN ('kg', 'kgs', 'kilo', 'kilos', 'kilogram', 'kilograms');

-- Volume: a litre base becomes millilitres.
INSERT INTO "_unitMigration" ("productId", "factor", "toUnit", "newCost", "newSelling")
SELECT p.id, 1000, 'ml', p."costPrice" / 1000, p."sellingPrice" / 1000
FROM "Product" p
WHERE p."measurementKind" = 'VOLUME'
  AND lower(p."unit") IN ('l', 'lt', 'ltr', 'lts', 'liter', 'liters', 'litre', 'litres');

-- Count: a carton or bag base becomes pieces. The carton size comes from the
-- product's own pieces-per-carton, or from the piece unit it carries.
INSERT INTO "_unitMigration" ("productId", "factor", "toUnit", "newCost", "newSelling")
SELECT p.id, size.factor, 'pcs', p."costPrice" / size.factor, p."sellingPrice" / size.factor
FROM "Product" p
JOIN LATERAL (
  SELECT COALESCE(
    CASE WHEN p."piecesPerCarton" > 1 THEN p."piecesPerCarton"::DECIMAL END,
    (SELECT CASE
              WHEN u."baseUnitQty" > 0 AND u."baseUnitQty" < 1
               AND (1 / u."baseUnitQty") = floor(1 / u."baseUnitQty")
              THEN (1 / u."baseUnitQty")
            END
       FROM "ProductUnit" u
      WHERE u."productId" = p.id AND lower(u."abbreviation") = 'pcs'
      LIMIT 1)
  ) AS factor
) size ON size.factor IS NOT NULL
WHERE p."measurementKind" = 'COUNT'
  AND lower(p."unit") NOT IN ('pcs', 'piece', 'pieces');

-- ---------------------------------------------------------------------------
-- 3. Restate the product itself: the same stock, counted in a smaller unit.
-- ---------------------------------------------------------------------------
UPDATE "Product" p SET
  "stockQuantity" = p."stockQuantity" * c.factor,
  "costPrice"     = c."newCost",
  "sellingPrice"  = c."newSelling",
  "unit"          = c."toUnit"
FROM "_unitMigration" c WHERE c."productId" = p.id;

-- ---------------------------------------------------------------------------
-- 4. Restate the product units. Every unit converts into the new base unit;
--    the old base unit becomes a selling unit of that size.
-- ---------------------------------------------------------------------------
UPDATE "ProductUnit" u SET "baseUnitQty" = u."baseUnitQty" * c.factor
FROM "_unitMigration" c WHERE c."productId" = u."productId";

UPDATE "ProductUnit" u SET "isBaseUnit" = false
FROM "_unitMigration" c WHERE c."productId" = u."productId" AND u."isBaseUnit" = true;

-- A unit that already uses the new base takes over as the base unit.
UPDATE "ProductUnit" u SET
  "isBaseUnit"   = true,
  "quantityKind" = p."measurementKind",
  "sellingPrice" = c."newSelling",
  "costPrice"    = c."newCost",
  "priceMode"    = 'MANUAL'
FROM "_unitMigration" c
JOIN "Product" p ON p.id = c."productId"
WHERE u."productId" = c."productId" AND lower(u."abbreviation") = c."toUnit";

-- Otherwise the base unit row is created from the product's own prices.
INSERT INTO "ProductUnit"
  ("id", "productId", "name", "abbreviation", "baseUnitQty", "sellingPrice", "costPrice",
   "priceMode", "quantityKind", "isBaseUnit", "barcode", "unitCode")
SELECT
  md5(random()::text || clock_timestamp()::text || p.id),
  p.id,
  CASE c."toUnit" WHEN 'g' THEN 'Gram' WHEN 'ml' THEN 'Millilitre' ELSE 'Piece' END,
  c."toUnit",
  1,
  c."newSelling",
  c."newCost",
  'MANUAL',
  p."measurementKind",
  true,
  p."barcode",
  c."toUnit"
FROM "_unitMigration" c
JOIN "Product" p ON p.id = c."productId"
WHERE NOT EXISTS (
  SELECT 1 FROM "ProductUnit" u WHERE u."productId" = p.id AND lower(u."abbreviation") = c."toUnit");

-- ---------------------------------------------------------------------------
-- 5. Restate the transactions that were recorded in the old base unit. The
--    physical amount does not change; only the unit it is counted in does.
-- ---------------------------------------------------------------------------
UPDATE "SaleItem" s SET
  "baseQty"        = s."baseQty" * c.factor,
  "unitMultiplier" = s."unitMultiplier" * c.factor,
  "baseUnitName"   = c."toUnit",
  "costSnapshot"   = s."costSnapshot" / c.factor
FROM "_unitMigration" c WHERE s."productId" = c."productId";

UPDATE "PurchaseItem" pi SET
  "baseQty"        = pi."baseQty" * c.factor,
  "unitMultiplier" = pi."unitMultiplier" * c.factor,
  "baseUnitName"   = c."toUnit",
  "costPrice"      = pi."costPrice" / c.factor
FROM "_unitMigration" c WHERE pi."productId" = c."productId";

UPDATE "RefundItem" r SET
  "baseQty"        = r."baseQty" * c.factor,
  "unitMultiplier" = r."unitMultiplier" * c.factor,
  "baseUnitName"   = c."toUnit"
FROM "_unitMigration" c WHERE r."productId" = c."productId";

UPDATE "HeldCartItem" h SET
  "baseQty"        = h."baseQty" * c.factor,
  "unitMultiplier" = h."unitMultiplier" * c.factor,
  "baseUnitName"   = c."toUnit"
FROM "_unitMigration" c WHERE h."productId" = c."productId";

UPDATE "StockTransferItem" st SET
  "baseQty"        = st."baseQty" * c.factor,
  "unitMultiplier" = st."unitMultiplier" * c.factor,
  "baseUnitName"   = c."toUnit"
FROM "_unitMigration" c WHERE st."productId" = c."productId";

UPDATE "StockLog" l SET
  "quantity"       = l."quantity" * c.factor,
  "oldStock"       = l."oldStock" * c.factor,
  "newStock"       = l."newStock" * c.factor,
  "unitMultiplier" = l."unitMultiplier" * c.factor,
  "baseUnitName"   = c."toUnit"
FROM "_unitMigration" c WHERE l."productId" = c."productId";

UPDATE "InventoryLevel" l SET "stockQuantity" = l."stockQuantity" * c.factor
FROM "_unitMigration" c WHERE l."productId" = c."productId";

UPDATE "InventoryLot" l SET
  "initialQuantity"   = l."initialQuantity" * c.factor,
  "remainingQuantity" = l."remainingQuantity" * c.factor
FROM "_unitMigration" c WHERE l."productId" = c."productId";

-- ---------------------------------------------------------------------------
-- 6. Rename the base unit column and give every product its base unit.
-- ---------------------------------------------------------------------------
UPDATE "Product" SET "unit" = 'pcs' WHERE "unit" IS NULL;
ALTER TABLE "Product" RENAME COLUMN "unit" TO "baseUnit";
ALTER TABLE "Product" ALTER COLUMN "baseUnit" SET DEFAULT 'pcs';
ALTER TABLE "Product" ALTER COLUMN "baseUnit" SET NOT NULL;

-- Every unit records the measurement unit it stands for.
UPDATE "ProductUnit" u SET "unitCode" = CASE
  WHEN lower(u."abbreviation") IN ('kgs', 'kilo', 'kilos', 'kilogram', 'kilograms') THEN 'kg'
  WHEN lower(u."abbreviation") IN ('gram', 'grams', 'gr', 'gm') THEN 'g'
  WHEN lower(u."abbreviation") IN ('lt', 'ltr', 'lts', 'liter', 'liters', 'litre', 'litres') THEN 'L'
  WHEN lower(u."abbreviation") IN ('milliliter', 'milliliters', 'millilitre', 'millilitres') THEN 'ml'
  WHEN lower(u."abbreviation") IN ('doz', 'dz', 'dozen') THEN 'doz'
  WHEN lower(u."abbreviation") IN ('piece', 'pieces') THEN 'pcs'
  ELSE lower(u."abbreviation")
END
WHERE u."unitCode" IS NULL AND u."abbreviation" IS NOT NULL;

-- Products that never had a unit row get the base unit their kind implies.
INSERT INTO "ProductUnit"
  ("id", "productId", "name", "abbreviation", "baseUnitQty", "sellingPrice", "costPrice",
   "priceMode", "quantityKind", "isBaseUnit", "barcode", "unitCode")
SELECT
  md5(random()::text || clock_timestamp()::text || p.id),
  p.id,
  CASE p."baseUnit" WHEN 'g' THEN 'Gram' WHEN 'ml' THEN 'Millilitre' ELSE 'Piece' END,
  p."baseUnit",
  1,
  p."sellingPrice",
  p."costPrice",
  'MANUAL',
  p."measurementKind",
  true,
  p."barcode",
  p."baseUnit"
FROM "Product" p
WHERE p."baseUnit" IN ('pcs', 'g', 'ml')
  AND NOT EXISTS (SELECT 1 FROM "ProductUnit" u WHERE u."productId" = p.id AND u."isBaseUnit");

-- The unit stock is received in defaults to the largest package of the
-- product, so stock can be read as "2 sacks + 14.5 kg".
UPDATE "Product" p SET
  "purchaseUnitName" = pack."name",
  "purchaseUnitQuantity" = pack."baseUnitQty"
FROM (
  SELECT DISTINCT ON (u."productId") u."productId", u."name", u."baseUnitQty"
    FROM "ProductUnit" u
    JOIN "Product" p ON p.id = u."productId"
   WHERE NOT u."isBaseUnit" AND u."quantityKind" = 'COUNT' AND u."baseUnitQty" > 1
   ORDER BY u."productId", u."baseUnitQty" DESC
) pack
WHERE pack."productId" = p.id AND p."purchaseUnitName" IS NULL;

-- ---------------------------------------------------------------------------
-- 7. Flag the products that still need a human: a base unit outside the
--    smallest unit of their kind, or units of another measurement.
-- ---------------------------------------------------------------------------
UPDATE "Product" p SET "unitConfigIssue" =
  'This product is measured in ' || p."baseUnit" || ' but its stock was recorded in another unit. Review the base unit, the stock on hand and every unit price before selling it again.'
WHERE p."unitConfigIssue" IS NULL AND p."baseUnit" NOT IN ('pcs', 'g', 'ml');

UPDATE "Product" p SET "unitConfigIssue" =
  'This product mixes count, weight and volume units. Remove the units that do not belong to its measurement and check every unit price before selling it again.'
WHERE p."unitConfigIssue" IS NULL
  AND EXISTS (
    SELECT 1 FROM "ProductUnit" u
     WHERE u."productId" = p.id
       AND u."quantityKind" <> p."measurementKind"
       AND u."quantityKind" <> 'COUNT');

DROP TABLE "_unitMigration";
