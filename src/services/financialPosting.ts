import { JournalSource, LedgerAccountType, Prisma } from "@prisma/client";
import Decimal from "decimal.js";
import {
  FinancialError,
  FinancialLineInput,
  getBaseAmount,
  LEDGER,
  postJournalEntry,
  resolveLedgerIds,
} from "./financialLedger";

/**
 * Financial posting engine.
 *
 * Design rules that the rest of the module depends on:
 *
 *  1. Revenue recognition and cash collection are separate events. Recognising
 *     a sale never moves money unless money actually arrived; collecting a
 *     loan never recognises new revenue.
 *  2. An account-to-account transfer is not income or expense and never moves
 *     the business cash total.
 *  3. Inventory purchases are asset movements, not expenses. Cost reaches the
 *     P&L only through COGS when goods are sold.
 *  4. Every posting is built from a cost snapshot captured at the time of the
 *     event, so later price edits cannot rewrite historical profit.
 *  5. Every posting is idempotent: each journal entry carries a deterministic
 *     reference, and re-posting the same reference is a no-op.
 *
 * The line builders below are pure functions — no database, no clock — so the
 * accounting rules are unit-testable in isolation.
 */

export const BASE_CURRENCY = "USD";

/** An amount in its original currency plus its base-currency equivalent. */
export type Conversion = {
  amount: Decimal;
  currency: string;
  baseAmount: Decimal;
  exchangeRate: Decimal;
};

export type PostingOutcome =
  | { status: "POSTED" }
  | { status: "ALREADY_POSTED" }
  | { status: "UNPOSTED"; reason: string };

const POSTED: PostingOutcome = { status: "POSTED" };
const ALREADY_POSTED: PostingOutcome = { status: "ALREADY_POSTED" };

export function toDecimal(value: Decimal | number | string): Decimal {
  return value instanceof Decimal ? value : new Decimal(value);
}

/**
 * Rounds to the currency precision used across the app (2dp). Applied to every
 * leg so a value that is mathematically equal still compares equal, and so
 * debits and credits balance after rounding rather than only before it.
 */
export function money(value: Decimal): Decimal {
  return toDecimal(value).toDecimalPlaces(2);
}

/** Resolves an amount in a transaction's currency into a Conversion. */
export async function convert(
  tx: Prisma.TransactionClient,
  businessId: string,
  currency: string,
  amount: Decimal,
  rateOverride?: Decimal,
): Promise<Conversion> {
  const normalizedAmount = money(amount);
  const { baseAmount, exchangeRate } = await getBaseAmount(
    tx,
    businessId,
    currency,
    normalizedAmount,
    rateOverride,
  );
  return {
    amount: normalizedAmount,
    currency,
    baseAmount: money(baseAmount),
    exchangeRate,
  };
}

function ledgerLeg(
  ledgerAccountId: string,
  direction: "DEBIT" | "CREDIT",
  value: Conversion,
  description?: string,
): FinancialLineInput {
  return {
    ledgerAccountId,
    direction,
    amount: value.amount,
    currency: value.currency,
    baseAmount: value.baseAmount,
    baseCurrency: BASE_CURRENCY,
    exchangeRate: value.exchangeRate,
    description,
  };
}

function accountLeg(
  accountId: string,
  direction: "DEBIT" | "CREDIT",
  value: Conversion,
  description?: string,
): FinancialLineInput {
  return {
    accountId,
    direction,
    amount: value.amount,
    currency: value.currency,
    baseAmount: value.baseAmount,
    baseCurrency: BASE_CURRENCY,
    exchangeRate: value.exchangeRate,
    description,
  };
}

// ---------------------------------------------------------------------------
// Pure line builders
// ---------------------------------------------------------------------------

export type SaleRevenueInput = {
  /** Net revenue after discount, in the sale's own currency. */
  revenue: Conversion;
  /** True when the customer took the goods on credit (no cash moved). */
  isCredit: boolean;
  /** Required for a cash sale. */
  financialAccountId?: string | null;
  accounts: { receivable: string; revenue: string };
};

/**
 * Cash sale   → Dr FinancialAccount        / Cr Sales Revenue
 * Credit sale → Dr Accounts Receivable     / Cr Sales Revenue
 *
 * A credit sale that took a down payment is posted as TWO entries: this one
 * recognises the full revenue against the receivable, and the down payment is
 * then collected through buildLoanPaymentLines. Splitting them keeps every
 * entry independently balanced.
 */
export function buildSaleRevenueLines(input: SaleRevenueInput): FinancialLineInput[] {
  const { revenue, isCredit, financialAccountId, accounts } = input;
  if (revenue.baseAmount.lte(0)) return [];

  if (!isCredit) {
    if (!financialAccountId) {
      throw new FinancialError("A cash sale requires a financial account", 422);
    }
    return [
      accountLeg(financialAccountId, "DEBIT", revenue, "Cash received"),
      ledgerLeg(accounts.revenue, "CREDIT", revenue, "Sales revenue"),
    ];
  }

  return [
    ledgerLeg(accounts.receivable, "DEBIT", revenue, "Customer receivable"),
    ledgerLeg(accounts.revenue, "CREDIT", revenue, "Sales revenue"),
  ];
}

export type CogsInput = {
  /** Total cost of the goods sold, taken from cost snapshots. */
  cogs: Conversion;
  accounts: { cogs: string; inventory: string };
};

/**
 * Cost of goods sold → Dr COGS / Cr Inventory.
 *
 * Inventory cost reaches the P&L here and only here — recording the purchase
 * itself does not expense anything (spec §5).
 */
export function buildCogsLines(input: CogsInput): FinancialLineInput[] {
  if (input.cogs.baseAmount.lte(0)) return [];
  return [
    ledgerLeg(input.accounts.cogs, "DEBIT", input.cogs, "Cost of goods sold"),
    ledgerLeg(input.accounts.inventory, "CREDIT", input.cogs, "Inventory relieved"),
  ];
}

/**
 * Customer settles an existing receivable → Dr FinancialAccount / Cr AR.
 *
 * This is collection, not revenue: the sale was already recognised when it
 * happened, so no income line is touched here (spec §6).
 */
export function buildLoanPaymentLines(input: {
  payment: Conversion;
  financialAccountId: string;
  accounts: { receivable: string };
}): FinancialLineInput[] {
  if (input.payment.baseAmount.lte(0)) return [];
  return [
    accountLeg(input.financialAccountId, "DEBIT", input.payment, "Loan repayment received"),
    ledgerLeg(input.accounts.receivable, "CREDIT", input.payment, "Receivable settled"),
  ];
}

/**
 * Inventory purchase paid on credit → Dr Inventory / Cr Accounts Payable.
 * Inventory purchase paid immediately → Dr Inventory / Cr FinancialAccount.
 *
 * Either way the purchase itself never touches the P&L.
 */
export function buildPurchaseLines(input: {
  inventory: Conversion;
  financialAccountId?: string | null;
  accounts: { inventory: string; payable: string };
}): FinancialLineInput[] {
  if (input.inventory.baseAmount.lte(0)) return [];
  if (input.financialAccountId) {
    return [
      ledgerLeg(input.accounts.inventory, "DEBIT", input.inventory, "Inventory acquired"),
      accountLeg(input.financialAccountId, "CREDIT", input.inventory, "Paid to supplier"),
    ];
  }
  return [
    ledgerLeg(input.accounts.inventory, "DEBIT", input.inventory, "Inventory acquired"),
    ledgerLeg(input.accounts.payable, "CREDIT", input.inventory, "Supplier payable"),
  ];
}

/**
 * Paying a supplier → Dr Accounts Payable / Cr FinancialAccount.
 * Settling a liability is not a new expense (spec §7).
 */
export function buildSupplierPaymentLines(input: {
  payment: Conversion;
  financialAccountId: string;
  accounts: { payable: string };
}): FinancialLineInput[] {
  if (input.payment.baseAmount.lte(0)) return [];
  return [
    ledgerLeg(input.accounts.payable, "DEBIT", input.payment, "Payable settled"),
    accountLeg(input.financialAccountId, "CREDIT", input.payment, "Paid to supplier"),
  ];
}

/**
 * Expense paid immediately → Dr Expense / Cr FinancialAccount.
 * Expense not yet paid → Dr Expense / Cr Accrued Expenses Payable.
 *
 * The unpaid path is what keeps an unpaid expense from reducing a bank balance
 * (spec §4).
 */
export function buildExpenseLines(input: {
  expense: Conversion;
  financialAccountId?: string | null;
  accounts: { expense: string; accruedPayable: string };
}): FinancialLineInput[] {
  if (input.expense.baseAmount.lte(0)) return [];
  if (input.financialAccountId) {
    return [
      ledgerLeg(input.accounts.expense, "DEBIT", input.expense, "Expense"),
      accountLeg(input.financialAccountId, "CREDIT", input.expense, "Paid"),
    ];
  }
  return [
    ledgerLeg(input.accounts.expense, "DEBIT", input.expense, "Expense"),
    ledgerLeg(input.accounts.accruedPayable, "CREDIT", input.expense, "Expense accrued"),
  ];
}

/**
 * Settling a previously accrued expense → Dr Accrued Payable / Cr Account.
 *
 * This reduces the liability only — it must not debit the expense account
 * again, or the cost would be counted twice (spec §4).
 */
export function buildExpensePaymentLines(input: {
  payment: Conversion;
  financialAccountId: string;
  accounts: { accruedPayable: string };
}): FinancialLineInput[] {
  if (input.payment.baseAmount.lte(0)) return [];
  return [
    ledgerLeg(input.accounts.accruedPayable, "DEBIT", input.payment, "Accrued expense settled"),
    accountLeg(input.financialAccountId, "CREDIT", input.payment, "Paid"),
  ];
}

/**
 * Reverses a previous COGS posting as the goods come back into stock:
 * Dr Inventory / Cr COGS.
 *
 * Written as its own builder rather than a negated buildCogsLines call — the
 * sign flip would trip that function's zero-guard and silently post nothing.
 */
export function buildRefundCogsLines(input: {
  cogs: Conversion;
  accounts: { cogs: string; inventory: string };
}): FinancialLineInput[] {
  if (input.cogs.baseAmount.lte(0)) return [];
  return [
    ledgerLeg(input.accounts.inventory, "DEBIT", input.cogs, "Inventory returned to stock"),
    ledgerLeg(input.accounts.cogs, "CREDIT", input.cogs, "Cost of goods sold reversed"),
  ];
}

/**
 * Refund reverses both halves of the original sale.
 *
 * Revenue → Dr Sales Returns / Cr (FinancialAccount | Accounts Receivable)
 * COGS    → Dr Inventory / Cr COGS          (the goods came back into stock)
 *
 * The credit side of the revenue reversal follows the ORIGINAL sale: refunding
 * cash out of the wallet, or reducing the receivable the sale created.
 */
export function buildRefundLines(input: {
  refund: Conversion;
  cogs: Conversion;
  originalWasCredit: boolean;
  financialAccountId?: string | null;
  accounts: {
    salesReturns: string;
    receivable: string;
    cogs: string;
    inventory: string;
  };
}): { revenueLines: FinancialLineInput[]; cogsLines: FinancialLineInput[] } {
  const { refund, originalWasCredit, financialAccountId, accounts } = input;

  const revenueLines: FinancialLineInput[] = [];
  if (refund.baseAmount.gt(0)) {
    const creditLeg = originalWasCredit
      ? ledgerLeg(accounts.receivable, "CREDIT", refund, "Receivable reduced")
      : financialAccountId
        ? accountLeg(financialAccountId, "CREDIT", refund, "Refund paid out")
        : null;

    if (creditLeg) {
      revenueLines.push(
        ledgerLeg(accounts.salesReturns, "DEBIT", refund, "Sales returns"),
        creditLeg,
      );
    }
  }

  return {
    revenueLines,
    cogsLines: buildRefundCogsLines({ cogs: input.cogs, accounts }),
  };
}

// ---------------------------------------------------------------------------
// Account resolution
// ---------------------------------------------------------------------------

/** PaymentMethod → the walletCode / account type a business is likely to use. */
const PAYMENT_METHOD_WALLET: Record<string, string[]> = {
  CASH: [],
  ZAAD: ["ZAAD"],
  EDAHAB: ["EDAHAB", "EDA_HAB"],
  EVC: ["EVC", "EVCPLUS", "EVC_PLUS"],
  SAHAL: ["SAHAL"],
  WAAFI: ["WAAFI"],
  PBWALLET: ["PBWALLET", "PB_WALLET"],
  CARD: [],
  OTHER: [],
};

export type ResolvedAccount = {
  id: string;
  currency: string;
  type: string;
};

/**
 * Finds the financial account a document should post against.
 *
 * Explicit id wins; otherwise the payment method maps to a wallet code. A
 * business-wide account (branchId null) is preferred over a branch-scoped one so
 * a shared till is found first.
 *
 * Returns null when nothing matches — the caller queues the event rather than
 * failing, so the POS never breaks because the ledger is not configured.
 */
export async function resolveFinancialAccount(
  tx: Prisma.TransactionClient,
  input: {
    businessId: string;
    branchId?: string | null;
    paymentMethod?: string | null;
    accountId?: string | null;
    currency?: string;
  },
): Promise<ResolvedAccount | null> {
  const { businessId, branchId, paymentMethod, accountId } = input;

  if (accountId) {
    const explicit = await tx.financialAccount.findFirst({
      where: { id: accountId, businessId },
      select: { id: true, currency: true, type: true, isActive: true, branchId: true },
    });
    if (!explicit) throw new FinancialError("Financial account not found in this business", 404);
    if (!explicit.isActive) throw new FinancialError("That financial account is inactive", 422);
    if (
      input.currency &&
      explicit.currency !== input.currency
    ) {
      throw new FinancialError(
        `Currency ${input.currency} does not match the selected account (${explicit.currency})`,
        422,
      );
    }
    return { id: explicit.id, currency: explicit.currency, type: explicit.type };
  }

  const method = String(paymentMethod ?? "").trim().toUpperCase().replace(/[-\s]/g, "");
  const walletCodes = PAYMENT_METHOD_WALLET[method] ?? [];

  const candidates = await tx.financialAccount.findMany({
    where: {
      businessId,
      isActive: true,
      ...(walletCodes.length
        ? { walletCode: { in: walletCodes, mode: "insensitive" } }
        : method === "CASH"
          ? { type: "CASH" }
          : { id: "__none__" }),
    },
    select: { id: true, currency: true, type: true, branchId: true },
    orderBy: [{ branchId: { sort: "asc", nulls: "first" } }],
  });

  const match =
    candidates.find((account) => account.branchId === null) ??
    (branchId ? candidates.find((account) => account.branchId === branchId) : undefined);

  if (!match) return null;
  if (input.currency && match.currency !== input.currency) return null;
  return { id: match.id, currency: match.currency, type: match.type };
}

// ---------------------------------------------------------------------------
// Posting
// ---------------------------------------------------------------------------

async function alreadyPosted(
  tx: Prisma.TransactionClient,
  businessId: string,
  reference: string,
): Promise<boolean> {
  const existing = await tx.journalEntry.findUnique({
    where: { businessId_reference: { businessId, reference } },
    select: { id: true },
  });
  return Boolean(existing);
}

type PostArgs = {
  businessId: string;
  branchId?: string | null;
  reference: string;
  source: JournalSource;
  description?: string;
  occurredAt?: Date;
  createdById?: string | null;
  saleId?: string | null;
  purchaseId?: string | null;
  expenseId?: string | null;
  loanId?: string | null;
  lines: FinancialLineInput[];
};

/** Posts one balanced entry, skipping silently if the reference already posted. */
export async function postOnce(tx: Prisma.TransactionClient, args: PostArgs): Promise<PostingOutcome> {
  if (await alreadyPosted(tx, args.businessId, args.reference)) return ALREADY_POSTED;
  if (!args.lines.length) return { status: "UNPOSTED", reason: "Nothing to post" };
  await postJournalEntry(tx, {
    businessId: args.businessId,
    branchId: args.branchId ?? null,
    reference: args.reference,
    source: args.source,
    description: args.description,
    occurredAt: args.occurredAt,
    createdById: args.createdById ?? undefined,
    saleId: args.saleId ?? undefined,
    purchaseId: args.purchaseId ?? undefined,
    expenseId: args.expenseId ?? undefined,
    loanId: args.loanId ?? undefined,
    lines: args.lines,
  });
  return POSTED;
}

/** Ledger ids for every code the module can touch. */
export async function chartOfAccounts(
  tx: Prisma.TransactionClient,
  businessId: string,
): Promise<Record<string, string>> {
  const codes = Object.values(LEDGER);
  const ids = await resolveLedgerIds(tx, businessId, codes);
  return Object.fromEntries(ids) as Record<string, string>;
}

// ---------------------------------------------------------------------------
// Unposted queue
// ---------------------------------------------------------------------------

export type UnpostedKind =
  | "SALE"
  | "PURCHASE"
  | "EXPENSE"
  | "EXPENSE_PAYMENT"
  | "LOAN_PAYMENT"
  | "SUPPLIER_PAYMENT"
  | "REFUND";

/**
 * Records an event that could not be posted because no financial account
 * matched. Idempotent on (businessId, kind, sourceId), so replaying the
 * originating request refreshes the reason instead of piling up rows.
 */
export async function queueUnposted(
  tx: Prisma.TransactionClient,
  input: {
    businessId: string;
    branchId?: string | null;
    kind: UnpostedKind;
    sourceId: string;
    reference: string;
    reason: string;
    amount: Decimal;
    currency: string;
    payload: Record<string, unknown>;
  },
): Promise<void> {
  await tx.unpostedOperation.upsert({
    where: {
      businessId_kind_sourceId: {
        businessId: input.businessId,
        kind: input.kind,
        sourceId: input.sourceId,
      },
    },
    create: {
      businessId: input.businessId,
      branchId: input.branchId ?? null,
      kind: input.kind,
      sourceId: input.sourceId,
      reference: input.reference,
      reason: input.reason,
      amount: money(input.amount).toFixed(),
      currency: input.currency,
      payload: input.payload as Prisma.InputJsonValue,
    },
    update: {
      reason: input.reason,
      amount: money(input.amount).toFixed(),
      status: "PENDING",
      resolvedAt: null,
    },
  });
}

// ---------------------------------------------------------------------------
// Use-case posting
// ---------------------------------------------------------------------------

export type SaleCostLine = {
  /** Cost per base unit captured at sale time, or null if the product has no cost. */
  costPerBaseUnit: Decimal | null;
  /** Quantity sold, already converted to the product's base unit. */
  baseQty: Decimal;
};

/**
 * Total cost of goods for a set of sale lines, from their snapshots.
 *
 * Pure, and the single source of both the stored snapshot and the COGS figure —
 * they are derived from the same values at the same moment, so historical
 * profit can never drift from what was recorded at the time of sale.
 */
export function computeCogsTotal(items: SaleCostLine[]): Decimal {
  let total = new Decimal(0);
  for (const item of items) {
    if (item.costPerBaseUnit === null) continue;
    total = total.plus(money(item.costPerBaseUnit.times(item.baseQty)));
  }
  return money(total);
}

/**
 * Decides how a sale moves cash.
 *
 * A cash sale is settled in full at the till, so `paidAmount` equals the sale
 * total — treating that as a "down payment" would post a second cash entry and
 * manufacture a receivable that never existed. Only a credit sale can have cash
 * collected now *and* a balance outstanding.
 *
 * Pure, because getting this wrong silently double-counts revenue.
 */
export function planSaleCashMovement(input: {
  isCredit: boolean;
  paidAmount: Decimal;
}): { needsAccount: boolean; collectsCash: boolean; downPayment: Decimal } {
  const downPayment = input.isCredit ? input.paidAmount : new Decimal(0);
  return {
    needsAccount: !input.isCredit || downPayment.gt(0),
    collectsCash: downPayment.gt(0),
    downPayment,
  };
}

export type PostSaleInput = {
  businessId: string;
  branchId?: string | null;
  saleId: string;
  /** Net revenue after discount. */
  totalAmount: Decimal;
  currency: string;
  exchangeRate?: Decimal;
  isCredit: boolean;
  paymentMethod?: string | null;
  financialAccountId?: string | null;
  /** Cash taken up front on a credit sale. */
  downPayment?: Decimal | null;
  costLines: SaleCostLine[];
  occurredAt?: Date;
  createdById?: string | null;
};

/**
 * Posts a completed sale: revenue recognition, COGS relief, and the collection
 * of any down payment — three independent, balanced, idempotent entries.
 *
 * A cash sale with no resolvable account is queued rather than rejected, so an
 * unconfigured business can still trade.
 */
export async function postSale(
  tx: Prisma.TransactionClient,
  input: PostSaleInput,
): Promise<PostingOutcome> {
  const reference = `SALE-${input.saleId}`;
  if (await alreadyPosted(tx, input.businessId, reference)) return ALREADY_POSTED;

  const cogsTotal = computeCogsTotal(input.costLines);

  const cashPlan = planSaleCashMovement({
    isCredit: input.isCredit,
    paidAmount: input.downPayment ?? new Decimal(0),
  });

  let accountId: string | null = null;

  if (cashPlan.needsAccount) {
    const account = await resolveFinancialAccount(tx, {
      businessId: input.businessId,
      branchId: input.branchId,
      paymentMethod: input.paymentMethod,
      accountId: input.financialAccountId,
      currency: input.currency,
    });
    if (!account) {
      const reason = "No financial account matches this sale's payment method";
      await queueUnposted(tx, {
        businessId: input.businessId,
        branchId: input.branchId,
        kind: "SALE",
        sourceId: input.saleId,
        reference,
        reason,
        amount: money(input.totalAmount),
        currency: input.currency,
        payload: {
          totalAmount: money(input.totalAmount).toFixed(),
          isCredit: input.isCredit,
          paymentMethod: input.paymentMethod ?? null,
          occurredAt: (input.occurredAt ?? new Date()).toISOString(),
        },
      });
      return { status: "UNPOSTED", reason };
    }
    accountId = account.id;
  }

  const chart = await chartOfAccounts(tx, input.businessId);
  const revenue = await convert(tx, input.businessId, input.currency, input.totalAmount, input.exchangeRate);

  await postOnce(tx, {
    businessId: input.businessId,
    branchId: input.branchId,
    reference,
    source: input.isCredit ? "SALE_CREDIT" : "SALE",
    description: input.isCredit ? "Credit sale" : "Cash sale",
    occurredAt: input.occurredAt,
    createdById: input.createdById,
    saleId: input.saleId,
    lines: buildSaleRevenueLines({
      revenue,
      isCredit: input.isCredit,
      financialAccountId: accountId,
      accounts: { receivable: chart[LEDGER.ACCOUNTS_RECEIVABLE], revenue: chart[LEDGER.SALES_REVENUE] },
    }),
  });

  if (cogsTotal.gt(0)) {
    const cogsConversion = await convert(tx, input.businessId, input.currency, cogsTotal);
    await postOnce(tx, {
      businessId: input.businessId,
      branchId: input.branchId,
      reference: `SALECOGS-${input.saleId}`,
      source: input.isCredit ? "SALE_CREDIT" : "SALE",
      description: "Cost of goods sold",
      occurredAt: input.occurredAt,
      createdById: input.createdById,
      saleId: input.saleId,
      lines: buildCogsLines({
        cogs: cogsConversion,
        accounts: { cogs: chart[LEDGER.COGS], inventory: chart[LEDGER.INVENTORY] },
      }),
    });
  }

  const downPayment = cashPlan.downPayment;
  if (cashPlan.collectsCash && accountId) {
    const downConversion = await convert(tx, input.businessId, input.currency, downPayment, input.exchangeRate);
    await postOnce(tx, {
      businessId: input.businessId,
      branchId: input.branchId,
      reference: `SALEDOWN-${input.saleId}`,
      source: "LOAN_RECEIPT",
      description: "Down payment on credit sale",
      occurredAt: input.occurredAt,
      createdById: input.createdById,
      saleId: input.saleId,
      lines: buildLoanPaymentLines({
        payment: downConversion,
        financialAccountId: accountId,
        accounts: { receivable: chart[LEDGER.ACCOUNTS_RECEIVABLE] },
      }),
    });
  }

  return POSTED;
}

/** Posts a customer settling part or all of a loan. Never recognises revenue. */
export async function postLoanPayment(
  tx: Prisma.TransactionClient,
  input: {
    businessId: string;
    branchId?: string | null;
    loanId: string;
    /** Stable id for this payment, used for idempotency. */
    paymentKey: string;
    amount: Decimal;
    currency: string;
    exchangeRate?: Decimal;
    financialAccountId?: string | null;
    paymentMethod?: string | null;
    occurredAt?: Date;
    createdById?: string | null;
  },
): Promise<PostingOutcome> {
  const reference = `LOANPAY-${input.paymentKey}`;
  if (await alreadyPosted(tx, input.businessId, reference)) return ALREADY_POSTED;

  const account = await resolveFinancialAccount(tx, {
    businessId: input.businessId,
    branchId: input.branchId,
    paymentMethod: input.paymentMethod,
    accountId: input.financialAccountId,
    currency: input.currency,
  });
  if (!account) {
    const reason = "No financial account matches this loan repayment";
    await queueUnposted(tx, {
      businessId: input.businessId,
      branchId: input.branchId,
      kind: "LOAN_PAYMENT",
      sourceId: input.paymentKey,
      reference,
      reason,
      amount: money(input.amount),
      currency: input.currency,
      payload: {
        loanId: input.loanId,
        amount: money(input.amount).toFixed(),
        occurredAt: (input.occurredAt ?? new Date()).toISOString(),
      },
    });
    return { status: "UNPOSTED", reason };
  }

  const chart = await chartOfAccounts(tx, input.businessId);
  const payment = await convert(tx, input.businessId, input.currency, input.amount, input.exchangeRate);

  return postOnce(tx, {
    businessId: input.businessId,
    branchId: input.branchId,
    reference,
    source: "LOAN_RECEIPT",
    description: "Customer loan repayment",
    occurredAt: input.occurredAt,
    createdById: input.createdById,
    loanId: input.loanId,
    lines: buildLoanPaymentLines({
      payment,
      financialAccountId: account.id,
      accounts: { receivable: chart[LEDGER.ACCOUNTS_RECEIVABLE] },
    }),
  });
}

/** Posts an inventory purchase: an asset movement, never a P&L expense. */
export async function postPurchase(
  tx: Prisma.TransactionClient,
  input: {
    businessId: string;
    branchId?: string | null;
    purchaseId: string;
    totalAmount: Decimal;
    currency: string;
    exchangeRate?: Decimal;
    financialAccountId?: string | null;
    occurredAt?: Date;
    createdById?: string | null;
  },
): Promise<PostingOutcome> {
  const reference = `PO-${input.purchaseId}`;
  if (await alreadyPosted(tx, input.businessId, reference)) return ALREADY_POSTED;

  let accountId: string | null = null;
  if (input.financialAccountId) {
    const account = await resolveFinancialAccount(tx, {
      businessId: input.businessId,
      branchId: input.branchId,
      accountId: input.financialAccountId,
      currency: input.currency,
    });
    if (!account) {
      const reason = "The selected payment account could not be resolved";
      await queueUnposted(tx, {
        businessId: input.businessId,
        branchId: input.branchId,
        kind: "PURCHASE",
        sourceId: input.purchaseId,
        reference,
        reason,
        amount: money(input.totalAmount),
        currency: input.currency,
        payload: { totalAmount: money(input.totalAmount).toFixed() },
      });
      return { status: "UNPOSTED", reason };
    }
    accountId = account.id;
  }

  const chart = await chartOfAccounts(tx, input.businessId);
  const inventory = await convert(tx, input.businessId, input.currency, input.totalAmount, input.exchangeRate);

  return postOnce(tx, {
    businessId: input.businessId,
    branchId: input.branchId,
    reference,
    source: accountId ? "PURCHASE" : "PURCHASE_CREDIT",
    description: accountId ? "Inventory purchase paid" : "Inventory purchase on credit",
    occurredAt: input.occurredAt,
    createdById: input.createdById,
    purchaseId: input.purchaseId,
    lines: buildPurchaseLines({
      inventory,
      financialAccountId: accountId,
      accounts: { inventory: chart[LEDGER.INVENTORY], payable: chart[LEDGER.ACCOUNTS_PAYABLE] },
    }),
  });
}

/**
 * Records money already owed to a supplier as an opening payable without
 * creating a purchase or touching any financial account / wallet.
 *
 * Positive delta: Dr Opening Balance Equity (3990) / Cr Accounts Payable (2000).
 * Negative delta (reduction): Dr Accounts Payable (2000) / Cr Opening Balance Equity (3990).
 */
export async function postSupplierOpeningBalance(
  tx: Prisma.TransactionClient,
  input: {
    businessId: string;
    supplierId: string;
    supplierName?: string;
    deltaAmount: Decimal;
    currency?: string;
    referenceKey?: string;
    occurredAt?: Date;
    createdById?: string | null;
  },
): Promise<PostingOutcome> {
  const delta = money(input.deltaAmount);
  if (delta.isZero()) return { status: "POSTED" };

  const reference = input.referenceKey || `SUPPLIER-OPENING-${input.supplierId}`;
  if (await alreadyPosted(tx, input.businessId, reference)) return ALREADY_POSTED;

  const chart = await chartOfAccounts(tx, input.businessId);
  const currency = String(input.currency || "USD").toUpperCase();
  const absAmount = delta.abs();
  const converted = await convert(tx, input.businessId, currency, absAmount);
  const isIncrease = delta.gt(0);

  return postOnce(tx, {
    businessId: input.businessId,
    branchId: null,
    reference,
    source: "OPENING",
    description: `Supplier opening balance — ${input.supplierName || input.supplierId}`,
    occurredAt: input.occurredAt,
    createdById: input.createdById,
    lines: [
      {
        ledgerAccountId: chart[LEDGER.OPENING_BALANCE_EQUITY],
        direction: isIncrease ? "DEBIT" : "CREDIT",
        amount: converted.amount,
        currency: converted.currency,
        baseAmount: converted.baseAmount,
        baseCurrency: BASE_CURRENCY,
        exchangeRate: converted.exchangeRate,
        description: "Supplier opening balance equity offset",
      },
      {
        ledgerAccountId: chart[LEDGER.ACCOUNTS_PAYABLE],
        direction: isIncrease ? "CREDIT" : "DEBIT",
        amount: converted.amount,
        currency: converted.currency,
        baseAmount: converted.baseAmount,
        baseCurrency: BASE_CURRENCY,
        exchangeRate: converted.exchangeRate,
        description: `Opening balance owed to ${input.supplierName || "supplier"}`,
      },
    ],
  });
}

/** Pays down a supplier payable. Settles the liability without a new expense. */
export async function postSupplierPayment(
  tx: Prisma.TransactionClient,
  input: {
    businessId: string;
    branchId?: string | null;
    purchaseId: string;
    paymentKey: string;
    amount: Decimal;
    currency: string;
    exchangeRate?: Decimal;
    financialAccountId?: string | null;
    paymentMethod?: string | null;
    occurredAt?: Date;
    createdById?: string | null;
  },
): Promise<PostingOutcome> {
  const reference = `SUPPAY-${input.paymentKey}`;
  if (await alreadyPosted(tx, input.businessId, reference)) return ALREADY_POSTED;

  const account = await resolveFinancialAccount(tx, {
    businessId: input.businessId,
    branchId: input.branchId,
    paymentMethod: input.paymentMethod,
    accountId: input.financialAccountId,
    currency: input.currency,
  });
  if (!account) {
    const reason = "No financial account matches this supplier payment";
    await queueUnposted(tx, {
      businessId: input.businessId,
      branchId: input.branchId,
      kind: "SUPPLIER_PAYMENT",
      sourceId: input.paymentKey,
      reference,
      reason,
      amount: money(input.amount),
      currency: input.currency,
      payload: { purchaseId: input.purchaseId, amount: money(input.amount).toFixed() },
    });
    return { status: "UNPOSTED", reason };
  }

  const chart = await chartOfAccounts(tx, input.businessId);
  const payment = await convert(tx, input.businessId, input.currency, input.amount, input.exchangeRate);

  return postOnce(tx, {
    businessId: input.businessId,
    branchId: input.branchId,
    reference,
    source: "SUPPLIER_PAYMENT",
    description: "Supplier payment",
    occurredAt: input.occurredAt,
    createdById: input.createdById,
    purchaseId: input.purchaseId,
    lines: buildSupplierPaymentLines({
      payment,
      financialAccountId: account.id,
      accounts: { payable: chart[LEDGER.ACCOUNTS_PAYABLE] },
    }),
  });
}

/**
 * Posts an expense. With no payment account it becomes an accrued liability and
 * no balance moves; the later settlement uses postExpensePayment.
 */
export async function postExpense(
  tx: Prisma.TransactionClient,
  input: {
    businessId: string;
    branchId?: string | null;
    expenseId: string;
    reference?: string;
    amount: Decimal;
    currency: string;
    exchangeRate?: Decimal;
    financialAccountId?: string | null;
    /** Ledger code mapped from the expense category, if any. */
    ledgerCode?: string | null;
    occurredAt?: Date;
    createdById?: string | null;
  },
): Promise<PostingOutcome> {
  const reference = input.reference ?? `EXP-${input.expenseId}`;
  if (await alreadyPosted(tx, input.businessId, reference)) return ALREADY_POSTED;

  let accountId: string | null = null;
  if (input.financialAccountId) {
    const account = await resolveFinancialAccount(tx, {
      businessId: input.businessId,
      branchId: input.branchId,
      accountId: input.financialAccountId,
      currency: input.currency,
    });
    if (!account) {
      const reason = "The selected payment account could not be resolved";
      await queueUnposted(tx, {
        businessId: input.businessId,
        branchId: input.branchId,
        kind: "EXPENSE",
        sourceId: input.expenseId,
        reference,
        reason,
        amount: money(input.amount),
        currency: input.currency,
        payload: { amount: money(input.amount).toFixed() },
      });
      return { status: "UNPOSTED", reason };
    }
    accountId = account.id;
  }

  const chart = await chartOfAccounts(tx, input.businessId);
  const expenseCode =
    input.ledgerCode && chart[input.ledgerCode] ? input.ledgerCode : LEDGER.OPERATING_EXPENSES;
  const expense = await convert(tx, input.businessId, input.currency, input.amount, input.exchangeRate);

  return postOnce(tx, {
    businessId: input.businessId,
    branchId: input.branchId,
    reference,
    source: accountId ? "EXPENSE" : "EXPENSE_LIABILITY",
    description: accountId ? "Expense paid" : "Expense accrued",
    occurredAt: input.occurredAt,
    createdById: input.createdById,
    expenseId: input.expenseId,
    lines: buildExpenseLines({
      expense,
      financialAccountId: accountId,
      accounts: {
        expense: chart[expenseCode],
        accruedPayable: chart[LEDGER.ACCRUED_EXPENSES_PAYABLE],
      },
    }),
  });
}

/** Settles an accrued expense. Reduces the liability only — never re-expenses. */
export async function postExpensePayment(
  tx: Prisma.TransactionClient,
  input: {
    businessId: string;
    branchId?: string | null;
    expenseId: string;
    paymentKey: string;
    amount: Decimal;
    currency: string;
    exchangeRate?: Decimal;
    financialAccountId?: string | null;
    paymentMethod?: string | null;
    occurredAt?: Date;
    createdById?: string | null;
  },
): Promise<PostingOutcome> {
  const reference = `EXPPAY-${input.paymentKey}`;
  if (await alreadyPosted(tx, input.businessId, reference)) return ALREADY_POSTED;

  const account = await resolveFinancialAccount(tx, {
    businessId: input.businessId,
    branchId: input.branchId,
    paymentMethod: input.paymentMethod,
    accountId: input.financialAccountId,
    currency: input.currency,
  });
  if (!account) {
    const reason = "No financial account matches this expense payment";
    await queueUnposted(tx, {
      businessId: input.businessId,
      branchId: input.branchId,
      kind: "EXPENSE_PAYMENT",
      sourceId: input.paymentKey,
      reference,
      reason,
      amount: money(input.amount),
      currency: input.currency,
      payload: { expenseId: input.expenseId, amount: money(input.amount).toFixed() },
    });
    return { status: "UNPOSTED", reason };
  }

  const chart = await chartOfAccounts(tx, input.businessId);
  const payment = await convert(tx, input.businessId, input.currency, input.amount, input.exchangeRate);

  return postOnce(tx, {
    businessId: input.businessId,
    branchId: input.branchId,
    reference,
    source: "EXPENSE_PAYMENT",
    description: "Accrued expense settled",
    occurredAt: input.occurredAt,
    createdById: input.createdById,
    expenseId: input.expenseId,
    lines: buildExpensePaymentLines({
      payment,
      financialAccountId: account.id,
      accounts: { accruedPayable: chart[LEDGER.ACCRUED_EXPENSES_PAYABLE] },
    }),
  });
}

/**
 * Reverses a refunded sale.
 *
 * Refunds only post for sales that themselves posted — a refund against a
 * sale made before the ledger went live has nothing to reverse, so it is
 * queued as unreconciled rather than inventing an entry.
 */
export async function postRefund(
  tx: Prisma.TransactionClient,
  input: {
    businessId: string;
    branchId?: string | null;
    refundId: string;
    saleId: string;
    totalAmount: Decimal;
    /** Cost of the returned goods, from the sale line snapshots. */
    cogsAmount: Decimal;
    currency: string;
    exchangeRate?: Decimal;
    occurredAt?: Date;
    createdById?: string | null;
  },
): Promise<PostingOutcome> {
  const reference = `REFUND-${input.refundId}`;
  if (await alreadyPosted(tx, input.businessId, reference)) return ALREADY_POSTED;

  const salePosted = await alreadyPosted(tx, input.businessId, `SALE-${input.saleId}`);
  if (!salePosted) {
    const reason = "The original sale predates the ledger, so there is nothing to reverse";
    await queueUnposted(tx, {
      businessId: input.businessId,
      branchId: input.branchId,
      kind: "REFUND",
      sourceId: input.refundId,
      reference,
      reason,
      amount: money(input.totalAmount),
      currency: input.currency,
      payload: {
        saleId: input.saleId,
        totalAmount: money(input.totalAmount).toFixed(),
        cogsAmount: money(input.cogsAmount).toFixed(),
      },
    });
    return { status: "UNPOSTED", reason };
  }

  const sale = await tx.sale.findUnique({
    where: { id: input.saleId },
    select: { financialAccountId: true, paidAmount: true, totalAmount: true },
  });
  if (!sale) throw new FinancialError("Original sale not found", 404);

  const originalWasCredit = new Decimal(sale.paidAmount.toString()).lt(
    new Decimal(sale.totalAmount.toString()),
  );

  const chart = await chartOfAccounts(tx, input.businessId);
  const refund = await convert(tx, input.businessId, input.currency, input.totalAmount, input.exchangeRate);
  const cogs = await convert(tx, input.businessId, input.currency, input.cogsAmount, input.exchangeRate);

  const { revenueLines, cogsLines } = buildRefundLines({
    refund,
    cogs,
    originalWasCredit,
    financialAccountId: sale.financialAccountId,
    accounts: {
      salesReturns: chart[LEDGER.SALES_RETURNS],
      receivable: chart[LEDGER.ACCOUNTS_RECEIVABLE],
      cogs: chart[LEDGER.COGS],
      inventory: chart[LEDGER.INVENTORY],
    },
  });

  if (!revenueLines.length) {
    const reason = "The original sale has no resolved financial account to refund from";
    await queueUnposted(tx, {
      businessId: input.businessId,
      branchId: input.branchId,
      kind: "REFUND",
      sourceId: input.refundId,
      reference,
      reason,
      amount: money(input.totalAmount),
      currency: input.currency,
      payload: { saleId: input.saleId, totalAmount: money(input.totalAmount).toFixed() },
    });
    return { status: "UNPOSTED", reason };
  }

  await postOnce(tx, {
    businessId: input.businessId,
    branchId: input.branchId,
    reference,
    source: "REFUND",
    description: "Sale refund",
    occurredAt: input.occurredAt,
    createdById: input.createdById,
    saleId: input.saleId,
    lines: revenueLines,
  });

  if (cogsLines.length) {
    await postOnce(tx, {
      businessId: input.businessId,
      branchId: input.branchId,
      reference: `REFUNDCOGS-${input.refundId}`,
      source: "REFUND",
      description: "Cost of goods sold reversed",
      occurredAt: input.occurredAt,
      createdById: input.createdById,
      saleId: input.saleId,
      lines: cogsLines,
    });
  }

  return POSTED;
}

export type { FinancialLineInput };
export { LEDGER };
export { Prisma };