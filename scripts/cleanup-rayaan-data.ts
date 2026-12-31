import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

/**
 * Dry-run data cleanup script for legacy null-branch records, settled loan
 * sale.paidAmount sync, and category trailing spaces.
 *
 * Usage:
 *   Dry run (default, ZERO writes):  npx tsx scripts/cleanup-rayaan-data.ts
 *   Apply writes (explicit opt-in):  npx tsx scripts/cleanup-rayaan-data.ts --apply
 */
const prisma = new PrismaClient();
const APPLY = process.argv.includes('--apply');
const TARGET_BUSINESS_ID = process.env.BUSINESS_ID || 'cmxymp9fr0000le0d4gyq4ifw';

async function main() {
  const mainBranch = await prisma.branch.findFirst({
    where: { businessId: TARGET_BUSINESS_ID, isMain: true },
    select: { id: true, name: true },
  });
  if (!mainBranch) {
    throw new Error(`No Main Branch found for business ${TARGET_BUSINESS_ID}`);
  }

  const [nullBranchExpenses, nullBranchCustomers, paidLoans, categories] = await Promise.all([
    prisma.expense.findMany({ where: { businessId: TARGET_BUSINESS_ID, branchId: null }, select: { id: true, description: true, amount: true } }),
    prisma.customer.findMany({ where: { businessId: TARGET_BUSINESS_ID, branchId: null }, select: { id: true, name: true } }),
    prisma.loan.findMany({ where: { businessId: TARGET_BUSINESS_ID, status: 'PAID', saleId: { not: null } }, include: { sale: { select: { id: true, paidAmount: true, totalAmount: true } } } }),
    prisma.category.findMany({ where: { businessId: TARGET_BUSINESS_ID }, select: { id: true, name: true } }),
  ]);

  const outOfSyncSales = paidLoans.filter((l) => l.sale && String(l.sale.paidAmount) !== String(l.paidAmount));
  const untrimmedCategories = categories.filter((c) => c.name !== c.name.trim());

  console.log(JSON.stringify({
    mode: APPLY ? 'APPLY' : 'DRY_RUN',
    businessId: TARGET_BUSINESS_ID,
    mainBranch,
    plannedFixes: {
      expensesToAssignMainBranch: nullBranchExpenses,
      customersToAssignMainBranch: nullBranchCustomers,
      settledLoanSalesToSyncPaidAmount: outOfSyncSales.map((l) => ({
        saleId: l.saleId,
        currentPaidAmount: l.sale?.paidAmount,
        newPaidAmount: l.paidAmount,
      })),
      categoriesToTrim: untrimmedCategories.map((c) => ({ id: c.id, from: c.name, to: c.name.trim() })),
    },
  }, null, 2));

  if (!APPLY) {
    console.log('\nDry run complete. No database rows were modified. Re-run with --apply to execute.');
    return;
  }

  await prisma.$transaction(async (tx) => {
    if (nullBranchExpenses.length) {
      await tx.expense.updateMany({
        where: { id: { in: nullBranchExpenses.map((e) => e.id) } },
        data: { branchId: mainBranch.id },
      });
    }
    if (nullBranchCustomers.length) {
      await tx.customer.updateMany({
        where: { id: { in: nullBranchCustomers.map((c) => c.id) } },
        data: { branchId: mainBranch.id },
      });
    }
    for (const loan of outOfSyncSales) {
      if (loan.saleId) {
        await tx.sale.update({
          where: { id: loan.saleId },
          data: { paidAmount: loan.paidAmount },
        });
      }
    }
    for (const cat of untrimmedCategories) {
      await tx.category.update({
        where: { id: cat.id },
        data: { name: cat.name.trim() },
      });
    }
  });
  console.log('\nApplied cleanup transaction successfully.');
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
