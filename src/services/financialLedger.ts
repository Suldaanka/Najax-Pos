import { JournalSource, LedgerAccountType, Prisma } from "@prisma/client";
import Decimal from "decimal.js";

export class FinancialError extends Error {
  constructor(message: string, public readonly status = 400) {
    super(message);
    this.name = "FinancialError";
  }
}

export type FinancialLineInput = {
  accountId?: string;
  ledgerAccountId?: string;
  direction: "DEBIT" | "CREDIT";
  amount: Decimal;
  currency: string;
  baseAmount: Decimal;
  baseCurrency: string;
  exchangeRate?: Decimal;
  description?: string;
};

// Canonical ledger codes. Never hard-code these strings elsewhere — import
// from here so a code change cannot silently split the chart of accounts.
export const LEDGER = {
  ACCOUNTS_RECEIVABLE: "1100",
  INVENTORY: "1200",
  ACCOUNTS_PAYABLE: "2000",
  ACCRUED_EXPENSES_PAYABLE: "2100",
  OWNER_CAPITAL: "3000",
  OPENING_BALANCE_EQUITY: "3990",
  SALES_REVENUE: "4000",
  SALES_RETURNS: "4090",
  COGS: "5000",
  OPERATING_EXPENSES: "6000",
  RENT: "6100",
  SALARIES: "6200",
  UTILITIES: "6300",
  TRANSPORTATION: "6400",
  MARKETING: "6500",
  OTHER_OPERATING: "6900",
} as const;

export const SYSTEM_ACCOUNTS: Array<{
  code: string;
  name: string;
  type: LedgerAccountType;
  normalBalance: "DEBIT" | "CREDIT";
}> = [
  { code: LEDGER.ACCOUNTS_RECEIVABLE, name: "Accounts Receivable", type: "ASSET", normalBalance: "DEBIT" },
  { code: LEDGER.INVENTORY, name: "Inventory", type: "ASSET", normalBalance: "DEBIT" },
  { code: LEDGER.ACCOUNTS_PAYABLE, name: "Accounts Payable", type: "LIABILITY", normalBalance: "CREDIT" },
  { code: LEDGER.ACCRUED_EXPENSES_PAYABLE, name: "Accrued Expenses Payable", type: "LIABILITY", normalBalance: "CREDIT" },
  { code: LEDGER.OWNER_CAPITAL, name: "Owner Capital", type: "EQUITY", normalBalance: "CREDIT" },
  { code: LEDGER.OPENING_BALANCE_EQUITY, name: "Opening Balance Equity", type: "EQUITY", normalBalance: "CREDIT" },
  { code: LEDGER.SALES_REVENUE, name: "Sales Revenue", type: "REVENUE", normalBalance: "CREDIT" },
  { code: LEDGER.SALES_RETURNS, name: "Sales Returns", type: "REVENUE", normalBalance: "DEBIT" },
  { code: LEDGER.COGS, name: "Cost of Goods Sold", type: "EXPENSE", normalBalance: "DEBIT" },
  { code: LEDGER.OPERATING_EXPENSES, name: "Operating Expenses", type: "EXPENSE", normalBalance: "DEBIT" },
  { code: LEDGER.RENT, name: "Rent", type: "EXPENSE", normalBalance: "DEBIT" },
  { code: LEDGER.SALARIES, name: "Salaries", type: "EXPENSE", normalBalance: "DEBIT" },
  { code: LEDGER.UTILITIES, name: "Utilities", type: "EXPENSE", normalBalance: "DEBIT" },
  { code: LEDGER.TRANSPORTATION, name: "Transportation", type: "EXPENSE", normalBalance: "DEBIT" },
  { code: LEDGER.MARKETING, name: "Marketing", type: "EXPENSE", normalBalance: "DEBIT" },
  { code: LEDGER.OTHER_OPERATING, name: "Other Operating Expenses", type: "EXPENSE", normalBalance: "DEBIT" },
];

/**
 * Resolves ledger codes to their row ids for a business, seeding any that are
 * missing.
 *
 * Checks first and seeds only when something is genuinely absent, so the
 * common case (chart already present) costs a single SELECT. This sits in the
 * POS sale path, so an unconditional upsert on every sale would be a real cost.
 */
export async function resolveLedgerIds(
  tx: Prisma.TransactionClient,
  businessId: string,
  codes: string[],
): Promise<Map<string, string>> {
  const wanted = [...new Set(codes)];

  const read = async () => {
    const rows = await tx.ledgerAccount.findMany({
      where: { businessId, code: { in: wanted } },
      select: { id: true, code: true },
    });
    return new Map(rows.map((row) => [row.code, row.id]));
  };

  let byCode = await read();
  if (wanted.some((code) => !byCode.has(code))) {
    await ensureSystemLedgerAccounts(tx, businessId);
    byCode = await read();
  }

  const missing = wanted.filter((code) => !byCode.has(code));
  if (missing.length) {
    throw new FinancialError(`Chart of accounts is missing codes: ${missing.join(", ")}`, 500);
  }
  return byCode;
}

export function assertJournalBalances(lines: FinancialLineInput[]) {
  if (lines.length < 2) {
    throw new FinancialError("A journal entry must contain at least two lines");
  }

  const baseCurrencies = new Set(lines.map((line) => line.baseCurrency));
  if (baseCurrencies.size !== 1) {
    throw new FinancialError("All journal lines must use the same base currency");
  }

  let debits = new Decimal(0);
  let credits = new Decimal(0);

  for (const line of lines) {
    if (line.amount.lte(0) || line.baseAmount.lte(0)) {
      throw new FinancialError("Journal amounts must be greater than zero");
    }
    if (Boolean(line.accountId) === Boolean(line.ledgerAccountId)) {
      throw new FinancialError("Each journal line must reference exactly one account");
    }
    if (line.direction === "DEBIT") debits = debits.plus(line.baseAmount);
    else credits = credits.plus(line.baseAmount);
  }

  if (!debits.eq(credits)) {
    throw new FinancialError("Journal debits and credits must balance");
  }
}

/**
 * Seeds the chart of accounts for a business, ignoring any that already exist.
 *
 * Uses a single `createMany` rather than a loop of upserts: seventeen
 * sequential round-trips took longer than Prisma's 5 s default transaction
 * timeout against a remote database, which closed the transaction mid-seed and
 * failed the whole operation (P2028). One statement cannot time out that way.
 *
 * Rows are immutable system definitions, so skipping existing ones is correct —
 * there is nothing here to update.
 */
export async function ensureSystemLedgerAccounts(
  tx: Prisma.TransactionClient,
  businessId: string,
) {
  await tx.ledgerAccount.createMany({
    data: SYSTEM_ACCOUNTS.map((account) => ({
      businessId,
      ...account,
      isSystem: true,
    })),
    skipDuplicates: true,
  });
}

export async function getBaseAmount(
  tx: Prisma.TransactionClient,
  businessId: string,
  currency: string,
  amount: Decimal,
  rateOverride?: Decimal,
) {
  if (currency === "USD") {
    if (rateOverride && !rateOverride.eq(1)) {
      throw new FinancialError("USD exchange rate must be 1");
    }
    return { baseAmount: amount, exchangeRate: new Decimal(1) };
  }
  if (currency !== "SOS") {
    throw new FinancialError("Only USD and SOS are supported for now");
  }

  let rate = rateOverride;
  if (!rate) {
    const storedRate = await tx.exchangeRate.findUnique({
      where: {
        businessId_fromCurrency_toCurrency: {
          businessId,
          fromCurrency: "USD",
          toCurrency: "SOS",
        },
      },
    });
    if (storedRate) rate = new Decimal(storedRate.rate.toString());
  }
  if (!rate || rate.lte(0)) {
    throw new FinancialError("A positive USD-to-SOS exchange rate is required");
  }

  return { baseAmount: amount.div(rate), exchangeRate: rate };
}

export async function postJournalEntry(
  tx: Prisma.TransactionClient,
  input: {
    businessId: string;
    branchId?: string | null;
    reference: string;
    source: JournalSource;
    description?: string;
    occurredAt?: Date;
    createdById?: string;
    saleId?: string;
    purchaseId?: string;
    expenseId?: string;
    loanId?: string;
    lines: FinancialLineInput[];
  },
) {
  assertJournalBalances(input.lines);

  const accountIds = [...new Set(input.lines.flatMap((line) => line.accountId ? [line.accountId] : []))].sort();
  const ledgerAccountIds = [...new Set(input.lines.flatMap((line) => line.ledgerAccountId ? [line.ledgerAccountId] : []))];

  if (accountIds.length) {
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "FinancialAccount" WHERE "id" IN (${Prisma.join(accountIds)}) ORDER BY "id" FOR UPDATE`,
    );
  }

  const [accounts, ledgerAccounts] = await Promise.all([
    accountIds.length
      ? tx.financialAccount.findMany({ where: { id: { in: accountIds }, businessId: input.businessId } })
      : Promise.resolve([]),
    ledgerAccountIds.length
      ? tx.ledgerAccount.findMany({ where: { id: { in: ledgerAccountIds }, businessId: input.businessId } })
      : Promise.resolve([]),
  ]);
  const accountsById = new Map(accounts.map((account) => [account.id, account]));
  const ledgerAccountsById = new Map(ledgerAccounts.map((account) => [account.id, account]));

  for (const id of accountIds) {
    const account = accountsById.get(id);
    if (!account) throw new FinancialError("Financial account not found in this business", 404);
    if (!account.isActive) throw new FinancialError(`Financial account "${account.name}" is inactive`);
    if (account.branchId && account.branchId !== (input.branchId ?? null)) {
      throw new FinancialError("Financial account is not assigned to the requested branch", 403);
    }
  }
  for (const id of ledgerAccountIds) {
    const account = ledgerAccountsById.get(id);
    if (!account || !account.isActive) {
      throw new FinancialError("Ledger account not found or inactive in this business", 404);
    }
  }

  const balanceDeltas = new Map<string, Decimal>();
  for (const line of input.lines) {
    if (!line.accountId) continue;
    const delta = line.direction === "DEBIT" ? line.amount : line.amount.negated();
    balanceDeltas.set(line.accountId, (balanceDeltas.get(line.accountId) ?? new Decimal(0)).plus(delta));
  }
  for (const [id, delta] of balanceDeltas) {
    const account = accountsById.get(id)!;
    const nextBalance = new Decimal(account.currentBalance.toString()).plus(delta);
    if (!account.allowNegative && nextBalance.lt(0)) {
      throw new FinancialError(`Transaction would make "${account.name}" balance negative`);
    }
  }

  const entry = await tx.journalEntry.create({
    data: {
      businessId: input.businessId,
      branchId: input.branchId ?? null,
      reference: input.reference,
      source: input.source,
      description: input.description,
      occurredAt: input.occurredAt,
      createdById: input.createdById,
      saleId: input.saleId,
      purchaseId: input.purchaseId,
      expenseId: input.expenseId,
      loanId: input.loanId,
      status: "POSTED",
      lines: {
        create: input.lines.map((line) => {
          const account = line.accountId ? accountsById.get(line.accountId)! : undefined;
          const ledgerAccount = line.ledgerAccountId
            ? ledgerAccountsById.get(line.ledgerAccountId)!
            : undefined;
          return {
            accountId: line.accountId,
            ledgerAccountId: line.ledgerAccountId,
            direction: line.direction,
            amount: line.amount.toFixed(),
            accountName: account?.name ?? ledgerAccount!.name,
            accountCode: ledgerAccount?.code,
            accountKind: account ? "ASSET" : ledgerAccount!.type,
            currency: line.currency,
            baseCurrency: line.baseCurrency,
            baseAmount: line.baseAmount.toFixed(),
            exchangeRate: line.exchangeRate?.toFixed(),
            description: line.description,
          };
        }),
      },
    },
    include: { lines: true },
  });

  for (const [id, delta] of balanceDeltas) {
    const account = accountsById.get(id)!;
    const nextBalance = new Decimal(account.currentBalance.toString()).plus(delta);
    await tx.financialAccount.update({
      where: { id },
      data: { currentBalance: { increment: delta.toFixed() } },
    });
  }

  const accountLines = entry.lines.filter((line) => line.accountId);
  if (accountLines.length) {
    await tx.accountTransaction.createMany({
      data: accountLines.map((line) => ({
        businessId: input.businessId,
        branchId: input.branchId ?? null,
        accountId: line.accountId!,
        journalLineId: line.id,
        journalEntryId: entry.id,
        direction: line.direction,
        amount: line.amount,
        currency: line.currency,
        baseAmount: line.baseAmount,
        occurredAt: entry.occurredAt,
        description: input.description,
        reference: input.reference,
      })),
    });
  }

  return entry;
}
