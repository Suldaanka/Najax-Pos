-- Financial module: link source documents to their payment accounts.
--
-- Purely additive. No existing row is rewritten and no column is dropped, so
-- this is safe to apply against live POS data.
--
--   SaleItem.costSnapshot       Cost per base unit captured at sale time. Without
--                               it, COGS would be read from Product.costPrice at
--                               report time and a later price edit would silently
--                               rewrite historical profit.
--   Sale/Expense/Purchase.financialAccountId
--                               Which real-world account received/paid the money.
--                               NULL means "no cash moved" (credit sale, unpaid
--                               expense, purchase on credit).
--   Expense/Purchase.currency   Original currency of the document amount.
--   ExpenseCategory.ledgerCode  Maps a category onto a P&L line.
--   UnpostedOperation           Queue for events whose account could not be
--                               resolved, so the POS never fails because the
--                               ledger has not been configured yet.
--
-- Generated with `prisma migrate diff` against the previous datamodel.

-- CreateEnum
CREATE TYPE "UnpostedOperationKind" AS ENUM ('SALE', 'PURCHASE', 'EXPENSE', 'EXPENSE_PAYMENT', 'LOAN_PAYMENT', 'SUPPLIER_PAYMENT', 'REFUND');
-- CreateEnum
CREATE TYPE "UnpostedOperationStatus" AS ENUM ('PENDING', 'RESOLVED', 'DISCARDED');
-- AlterTable
ALTER TABLE "Sale" ADD COLUMN     "financialAccountId" TEXT;
-- AlterTable
ALTER TABLE "SaleItem" ADD COLUMN     "costSnapshot" DECIMAL(65,30);
-- AlterTable
ALTER TABLE "Expense" ADD COLUMN     "currency" TEXT NOT NULL DEFAULT 'USD',
ADD COLUMN     "financialAccountId" TEXT;
-- AlterTable
ALTER TABLE "Purchase" ADD COLUMN     "currency" TEXT NOT NULL DEFAULT 'USD',
ADD COLUMN     "financialAccountId" TEXT;
-- AlterTable
ALTER TABLE "ExpenseCategory" ADD COLUMN     "ledgerCode" TEXT;
-- CreateTable
CREATE TABLE "UnpostedOperation" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "branchId" TEXT,
    "kind" "UnpostedOperationKind" NOT NULL,
    "sourceId" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "amount" DECIMAL(65,30) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "payload" JSONB NOT NULL,
    "status" "UnpostedOperationStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),
    CONSTRAINT "UnpostedOperation_pkey" PRIMARY KEY ("id")
);
-- CreateIndex
CREATE INDEX "UnpostedOperation_businessId_status_idx" ON "UnpostedOperation"("businessId", "status");
-- CreateIndex
CREATE INDEX "UnpostedOperation_kind_idx" ON "UnpostedOperation"("kind");
-- CreateIndex
CREATE UNIQUE INDEX "UnpostedOperation_businessId_kind_sourceId_key" ON "UnpostedOperation"("businessId", "kind", "sourceId");
-- AddForeignKey
ALTER TABLE "Sale" ADD CONSTRAINT "Sale_financialAccountId_fkey" FOREIGN KEY ("financialAccountId") REFERENCES "FinancialAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_financialAccountId_fkey" FOREIGN KEY ("financialAccountId") REFERENCES "FinancialAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "Purchase" ADD CONSTRAINT "Purchase_financialAccountId_fkey" FOREIGN KEY ("financialAccountId") REFERENCES "FinancialAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "UnpostedOperation" ADD CONSTRAINT "UnpostedOperation_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "UnpostedOperation" ADD CONSTRAINT "UnpostedOperation_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE SET NULL ON UPDATE CASCADE;