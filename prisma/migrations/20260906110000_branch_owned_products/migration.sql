-- Branch-owned products — products now live in a branch, not in a global
-- business catalog (user feedback after Phase 1).
--
-- 1) Add the new nullable branchId column.
-- 2) Backfill: assign every existing product to its business's Main Branch
--    so the existing catalog stays intact and accessible from the Main
--    Branch (newly-created branches still get an empty catalog, as the
--    user wants).
-- 3) Add the sourceBranchId and sourceProductId traceability columns.
-- 4) Add an index on branchId to keep branch-scoped product lookups fast.

-- AlterTable
ALTER TABLE "Product" ADD COLUMN "branchId" TEXT;
ALTER TABLE "Product" ADD COLUMN "sourceBranchId" TEXT;
ALTER TABLE "Product" ADD COLUMN "sourceProductId" TEXT;

-- Backfill: every existing product gets assigned to its business's Main Branch.
UPDATE "Product" AS p
SET "branchId" = b.id
FROM "Branch" AS b
WHERE b."businessId" = p."businessId"
  AND b."isMain" = true;

-- CreateIndex
CREATE INDEX "Product_branchId_idx" ON "Product"("branchId");
CREATE INDEX "Product_sourceProductId_idx" ON "Product"("sourceProductId");

-- AddForeignKey (Prisma will pick these up automatically from the schema,
-- but listing them explicitly here makes the migration self-documenting
-- and removes ambiguity if the Prisma client isn't regenerated before
-- the next migrate run.)
ALTER TABLE "Product" ADD CONSTRAINT "Product_branchId_fkey"
  FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE CASCADE;
ALTER TABLE "Product" ADD CONSTRAINT "Product_sourceBranchId_fkey"
  FOREIGN KEY ("sourceBranchId") REFERENCES "Branch"("id") ON DELETE SET NULL;
ALTER TABLE "Product" ADD CONSTRAINT "Product_sourceProductId_fkey"
  FOREIGN KEY ("sourceProductId") REFERENCES "Product"("id") ON DELETE SET NULL;
