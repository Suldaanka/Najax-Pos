import { Prisma } from "@prisma/client";
import Decimal from "decimal.js";
import { chartOfAccounts, money } from "./financialPosting";
import { LEDGER } from "./financialLedger";

/**
 * Financial reporting.
 *
 * Every figure here is derived from posted JournalEntry lines â€” never from the
 * Sale/Expense/Purchase tables directly. Those are operational documents; the
 * ledger is the accounting record, and only the ledger carries refunds,
 * settlements and corrections. Reading the operational tables would double-count
 * settled liabilities and ignore every reversal.
 *
 * Amounts are summed in base currency (USD) using Decimal, never floats.
 */

const ZERO = () => new Decimal(0);

type BalanceMap = Map<string, { debit: Decimal; credit: Decimal }>;

/** Signed balance of a ledger account: debits âˆ’ credits for assets/expenses. */
function normalDelta(account: string, entry: { debit: Decimal; credit: Decimal }): Decimal {
  return account.startsWith("1") || account.startsWith("5") || account.startsWith("6")
    ? entry.debit.minus(entry.credit)
    : entry.credit.minus(entry.debit);
}

async function sumLines(
  tx: Prisma.TransactionClient,
  input: {
    businessId: string;
    branchIds: string[] | null;
    from?: Date;
    to?: Date;
    ledgerAccountIds: string[];
  },
): Promise<BalanceMap> {
  const { businessId, branchIds, from, to, ledgerAccountIds } = input;
  if (!ledgerAccountIds.length) return new Map();

  const occurredAt: Prisma.DateTimeFilter = {};
  if (from) occurredAt.gte = from;
  if (to) occurredAt.lte = to;

  const rows = await tx.journalLine.groupBy({
    by: ["ledgerAccountId", "direction"],
    where: {
      ledgerAccountId: { in: ledgerAccountIds },
      entry: {
        businessId,
        status: "POSTED",
        ...(occurredAt.gte || occurredAt.lte ? { occurredAt } : {}),
        ...(branchIds ? { branchId: { in: branchIds } } : {}),
      },
    },
    _sum: { baseAmount: true },
  });

  const map: BalanceMap = new Map();
  for (const row of rows) {
    if (!row.ledgerAccountId) continue;
    const amount = new Decimal(row._sum?.baseAmount?.toString() ?? "0");
    const existing = map.get(row.ledgerAccountId) ?? { debit: ZERO(), credit: ZERO() };
    if (row.direction === "DEBIT") existing.debit = existing.debit.plus(amount);
    else existing.credit = existing.credit.plus(amount);
    map.set(row.ledgerAccountId, existing);
  }
  return map;
}

function byCode(map: BalanceMap, ledgerIds: Record<string, string>, code: string): Decimal {
  const id = ledgerIds[code];
  if (!id) return ZERO();
  const entry = map.get(id);
  if (!entry) return ZERO();
  return normalDelta(code, entry);
}

/** Expense categories map onto specific codes; everything else is 6000. */
const EXPENSE_CODES = [
  LEDGER.OPERATING_EXPENSES,
  LEDGER.RENT,
  LEDGER.SALARIES,
  LEDGER.UTILITIES,
  LEDGER.TRANSPORTATION,
  LEDGER.MARKETING,
  LEDGER.OTHER_OPERATING,
];

export type PeriodTotals = {
  revenue: Decimal;
  returns: Decimal;
  netRevenue: Decimal;
  cogs: Decimal;
  grossProfit: Decimal;
  expenses: Decimal;
  netProfit: Decimal;
  purchases: Decimal;
  paymentsReceived: Decimal;
  paymentsMade: Decimal;
  cashFlow: Decimal;
  salesCount: number;
};

async function periodTotals(
  tx: Prisma.TransactionClient,
  input: {
    businessId: string;
    branchIds: string[] | null;
    ledgerIds: Record<string, string>;
    from: Date;
    to: Date;
  },
): Promise<PeriodTotals> {
  const { businessId, branchIds, ledgerIds, from, to } = input;
  const allCodes = [...EXPENSE_CODES, LEDGER.SALES_REVENUE, LEDGER.SALES_RETURNS, LEDGER.COGS, LEDGER.INVENTORY];
  const ids = allCodes.map((code) => ledgerIds[code]).filter(Boolean) as string[];
  const map = await sumLines(tx, { businessId, branchIds, from, to, ledgerAccountIds: ids });

  // Revenue is credit-normalised; Sales Returns is debit-normalised, so its
  // normalDelta already comes back negative and net revenue is a simple sum.
  const grossSales = byCode(map, ledgerIds, LEDGER.SALES_REVENUE);
  const returns = byCode(map, ledgerIds, LEDGER.SALES_RETURNS).abs();
  const netRevenue = grossSales.minus(returns);
  const cogs = byCode(map, ledgerIds, LEDGER.COGS);

  const expenses = EXPENSE_CODES.reduce(
    (sum, code) => sum.plus(byCode(map, ledgerIds, code)),
    ZERO(),
  );

  // Inventory acquired is a credit to 1200 within the window.
  const inventoryFlow = map.get(ledgerIds[LEDGER.INVENTORY]);
  const purchases = inventoryFlow ? inventoryFlow.credit : ZERO();

  const salesCount = await tx.sale.count({
    where: {
      businessId,
      createdAt: { gte: from, lte: to },
      ...(branchIds ? { branchId: { in: branchIds } } : {}),
    },
  });

  const cash = await cashMovement(tx, { businessId, branchIds, from, to });

  return {
    revenue: grossSales,
    returns,
    netRevenue,
    cogs,
    grossProfit: netRevenue.minus(cogs),
    expenses,
    netProfit: netRevenue.minus(cogs).minus(expenses),
    purchases,
    paymentsReceived: cash.received,
    paymentsMade: cash.paid,
    cashFlow: cash.received.minus(cash.paid),
    salesCount,
  };
}

/** Cash actually received / paid, from the ledger of real accounts only. */
async function cashMovement(
  tx: Prisma.TransactionClient,
  input: { businessId: string; branchIds: string[] | null; from?: Date; to?: Date },
): Promise<{ received: Decimal; paid: Decimal }> {
  const occurredAt: Prisma.DateTimeFilter = {};
  if (input.from) occurredAt.gte = input.from;
  if (input.to) occurredAt.lte = input.to;

  const rows = await tx.journalLine.groupBy({
    by: ["direction"],
    where: {
      accountId: { not: null },
      entry: {
        businessId: input.businessId,
        status: "POSTED",
        ...(occurredAt.gte || occurredAt.lte ? { occurredAt } : {}),
        ...(input.branchIds ? { branchId: { in: input.branchIds } } : {}),
      },
    },
    _sum: { baseAmount: true },
  });

  let received = ZERO();
  let paid = ZERO();
  for (const row of rows) {
    const amount = new Decimal(row._sum?.baseAmount?.toString() ?? "0");
    if (row.direction === "DEBIT") received = received.plus(amount);
    else paid = paid.plus(amount);
  }
  return { received, paid };
}

export type FinancialOverview = {
  range: { from: string; to: string; label: string };
  currency: string;
  current: Record<string, number>;
  previous: Record<string, number>;
  change: Record<string, number | null>;
  balances: {
    cash: number;
    receivables: number;
    inventory: number;
    payables: number;
    accruedExpenses: number;
    totalAssets: number;
    totalLiabilities: number;
  };
  accounts: Array<{
    id: string;
    name: string;
    type: string;
    currency: string;
    currentBalance: number;
    openingBalance: number;
    branchId: string | null;
  }>;
};

/** Percentage change, or null when there is no meaningful base. */
function change(current: Decimal, previous: Decimal): number | null {
  if (previous.isZero()) return null;
  return Number(current.minus(previous).div(previous).times(100).toDecimalPlaces(1));
}

const n = (value: Decimal) => Number(value.toDecimalPlaces(2).toString());

export async function buildFinancialOverview(
  tx: Prisma.TransactionClient,
  input: { businessId: string; branchIds: string[] | null; from: Date; to: Date },
): Promise<FinancialOverview> {
  const ledgerIds = await chartOfAccounts(tx, input.businessId);
  const { businessId, branchIds, from, to } = input;

  const spanMs = to.getTime() - from.getTime();
  const previousTo = new Date(from.getTime() - 1);
  const previousFrom = new Date(previousTo.getTime() - spanMs);

  const [current, previous] = await Promise.all([
    periodTotals(tx, { businessId, branchIds, ledgerIds, from, to }),
    periodTotals(tx, { businessId, branchIds, ledgerIds, from: previousFrom, to: previousTo }),
  ]);

  // As-of balances use everything posted up to the end of the window.
  const asOfIds = [
    LEDGER.ACCOUNTS_RECEIVABLE,
    LEDGER.INVENTORY,
    LEDGER.ACCOUNTS_PAYABLE,
    LEDGER.ACCRUED_EXPENSES_PAYABLE,
  ].map((code) => ledgerIds[code]).filter(Boolean) as string[];

  const asOf = await sumLines(tx, {
    businessId,
    branchIds,
    to,
    ledgerAccountIds: asOfIds,
  });

  const receivables = byCode(asOf, ledgerIds, LEDGER.ACCOUNTS_RECEIVABLE);
  const inventory = byCode(asOf, ledgerIds, LEDGER.INVENTORY);
  const payables = byCode(asOf, ledgerIds, LEDGER.ACCOUNTS_PAYABLE);
  const accrued = byCode(asOf, ledgerIds, LEDGER.ACCRUED_EXPENSES_PAYABLE);

  const accounts = await tx.financialAccount.findMany({
    where: {
      businessId,
      isActive: true,
      ...(branchIds ? { OR: [{ branchId: null }, { branchId: { in: branchIds } }] } : {}),
    },
    select: {
      id: true,
      name: true,
      type: true,
      currency: true,
      currentBalance: true,
      openingBalance: true,
      branchId: true,
    },
    orderBy: { name: "asc" },
  });

  // Only USD accounts can be added together safely; SOS accounts carry their
  // own currency and are reported separately rather than silently mixed in.
  const usdAccounts = accounts.filter((a) => a.currency === "USD");
  const cash = usdAccounts.reduce(
    (sum, a) => sum.plus(new Decimal(a.currentBalance.toString())),
    ZERO(),
  );

  const currentMap: Record<string, number> = {
    revenue: n(current.revenue),
    sales: current.salesCount,
    netRevenue: n(current.netRevenue),
    salesReturns: n(current.returns),
    cogs: n(current.cogs),
    grossProfit: n(current.grossProfit),
    expenses: n(current.expenses),
    netProfit: n(current.netProfit),
    purchases: n(current.purchases),
    paymentsReceived: n(current.paymentsReceived),
    paymentsMade: n(current.paymentsMade),
    cashFlow: n(current.cashFlow),
    outstandingReceivables: n(receivables),
    supplierPayables: n(payables),
    inventoryValue: n(inventory),
    grossMargin: current.netRevenue.isZero()
      ? 0
      : Number(current.grossProfit.div(current.netRevenue).times(100).toDecimalPlaces(1).toString()),
    netMargin: current.netRevenue.isZero()
      ? 0
      : Number(current.netProfit.div(current.netRevenue).times(100).toDecimalPlaces(1).toString()),
  };

  const previousMap: Record<string, number> = {
    revenue: n(previous.revenue),
    sales: previous.salesCount,
    netRevenue: n(previous.netRevenue),
    salesReturns: n(previous.returns),
    cogs: n(previous.cogs),
    grossProfit: n(previous.grossProfit),
    expenses: n(previous.expenses),
    netProfit: n(previous.netProfit),
    purchases: n(previous.purchases),
    paymentsReceived: n(previous.paymentsReceived),
    paymentsMade: n(previous.paymentsMade),
    cashFlow: n(previous.cashFlow),
    // Balance-sheet figures are as-of snapshots, not period flows, so they
    // have no meaningful previous period and are excluded from the deltas.
    outstandingReceivables: 0,
    supplierPayables: 0,
    inventoryValue: 0,
    grossMargin: previous.netRevenue.isZero()
      ? 0
      : Number(previous.grossProfit.div(previous.netRevenue).times(100).toDecimalPlaces(1).toString()),
    netMargin: previous.netRevenue.isZero()
      ? 0
      : Number(previous.netProfit.div(previous.netRevenue).times(100).toDecimalPlaces(1).toString()),
  };

  const deltaKeys = [
    "revenue",
    "sales",
    "netRevenue",
    "cogs",
    "grossProfit",
    "expenses",
    "netProfit",
    "purchases",
    "paymentsReceived",
    "paymentsMade",
    "cashFlow",
  ] as const;

  const changes: Record<string, number | null> = {};
  for (const key of deltaKeys) {
    changes[key] = change(new Decimal(currentMap[key]), new Decimal(previousMap[key]));
  }

  const totalAssets = cash.plus(receivables).plus(inventory);
  const totalLiabilities = payables.plus(accrued);

  return {
    range: { from: from.toISOString(), to: to.toISOString(), label: "" },
    currency: "USD",
    current: currentMap,
    previous: previousMap,
    change: changes,
    balances: {
      cash: n(cash),
      receivables: n(receivables),
      inventory: n(inventory),
      payables: n(payables),
      accruedExpenses: n(accrued),
      totalAssets: n(totalAssets),
      totalLiabilities: n(totalLiabilities),
    },
    accounts: accounts.map((a) => ({
      id: a.id,
      name: a.name,
      type: a.type,
      currency: a.currency,
      currentBalance: Number(new Decimal(a.currentBalance.toString()).toDecimalPlaces(2).toString()),
      openingBalance: Number(new Decimal(a.openingBalance.toString()).toDecimalPlaces(2).toString()),
      branchId: a.branchId,
    })),
  };
}

export { money };
