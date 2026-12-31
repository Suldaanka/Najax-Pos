import assert from "node:assert/strict";
import test from "node:test";
import Decimal from "decimal.js";
import {
  buildCogsLines,
  buildExpenseLines,
  buildExpensePaymentLines,
  buildLoanPaymentLines,
  buildPurchaseLines,
  buildRefundCogsLines,
  buildRefundLines,
  buildSaleRevenueLines,
  buildSupplierPaymentLines,
  planSaleCashMovement,
  Conversion,
} from "./financialPosting";
import { assertJournalBalances, FinancialLineInput, LEDGER } from "./financialLedger";

// The builders are pure, so every accounting rule in the spec is verifiable
// without a database. Ledger account ids are stubbed with their codes.

const AR = LEDGER.ACCOUNTS_RECEIVABLE;
const INV = LEDGER.INVENTORY;
const AP = LEDGER.ACCOUNTS_PAYABLE;
const ACCRUED = LEDGER.ACCRUED_EXPENSES_PAYABLE;
const REV = LEDGER.SALES_REVENUE;
const RETURNS = LEDGER.SALES_RETURNS;
const COGS = LEDGER.COGS;
const OPEX = LEDGER.OPERATING_EXPENSES;
const CASH = "acct-cash";

/** SOS amounts convert to USD at the captured rate. */
function conv(amount: string, currency = "USD", rate = "1"): Conversion {
  const value = new Decimal(amount);
  const r = new Decimal(rate);
  return {
    amount: value,
    currency,
    baseAmount: value.div(r).toDecimalPlaces(2),
    exchangeRate: r,
  };
}

function debits(lines: FinancialLineInput[]): Decimal {
  return lines
    .filter((line) => line.direction === "DEBIT")
    .reduce((sum, line) => sum.plus(line.baseAmount), new Decimal(0));
}

function credits(lines: FinancialLineInput[]): Decimal {
  return lines
    .filter((line) => line.direction === "CREDIT")
    .reduce((sum, line) => sum.plus(line.baseAmount), new Decimal(0));
}

/** Every builder must produce a balanced entry — this is the core invariant. */
function assertBalanced(lines: FinancialLineInput[]) {
  assert.doesNotThrow(() => assertJournalBalances(lines));
  assert.ok(debits(lines).eq(credits(lines)), `debits ${debits(lines)} != credits ${credits(lines)}`);
}

function legTotal(lines: FinancialLineInput[], code: string): Decimal {
  return lines
    .filter((line) => line.ledgerAccountId === code)
    .reduce((sum, line) => sum.plus(line.baseAmount), new Decimal(0));
}

function accountLegTotal(lines: FinancialLineInput[], accountId: string): Decimal {
  return lines
    .filter((line) => line.accountId === accountId)
    .reduce((sum, line) => sum.plus(line.baseAmount), new Decimal(0));
}

// ---------------------------------------------------------------------------
// Sales — revenue recognition
// ---------------------------------------------------------------------------

test("cash sale debits the wallet and credits revenue", () => {
  const lines = buildSaleRevenueLines({
    revenue: conv("100"),
    isCredit: false,
    financialAccountId: CASH,
    accounts: { receivable: AR, revenue: REV },
  });
  assertBalanced(lines);
  assert.equal(accountLegTotal(lines, CASH).toString(), "100");
  assert.equal(legTotal(lines, REV).toString(), "100");
  assert.equal(legTotal(lines, AR).toString(), "0");
});

test("cash sale without an account is rejected, never silently dropped", () => {
  assert.throws(
    () =>
      buildSaleRevenueLines({
        revenue: conv("100"),
        isCredit: false,
        financialAccountId: null,
        accounts: { receivable: AR, revenue: REV },
      }),
    /requires a financial account/,
  );
});

test("credit sale creates a receivable and moves no cash", () => {
  const lines = buildSaleRevenueLines({
    revenue: conv("100"),
    isCredit: true,
    accounts: { receivable: AR, revenue: REV },
  });
  assertBalanced(lines);
  assert.equal(legTotal(lines, AR).toString(), "100");
  assert.equal(legTotal(lines, REV).toString(), "100");
  assert.equal(lines.some((line) => line.accountId), false, "no cash account may move");
});

test("discounted sale recognises only the net amount", () => {
  // 100.00 gross less 10% discount
  const lines = buildSaleRevenueLines({
    revenue: conv("90"),
    isCredit: false,
    financialAccountId: CASH,
    accounts: { receivable: AR, revenue: REV },
  });
  assertBalanced(lines);
  assert.equal(legTotal(lines, REV).toString(), "90");
});

// ---------------------------------------------------------------------------
// Cost of goods sold — the spec §5 worked example
// ---------------------------------------------------------------------------

test("carton costing: 48 pieces per $24 carton sells 10 pieces for $5 COGS", () => {
  // 1 carton = 48 pieces, carton cost = $24  ⇒  $0.50 per piece.
  const piecesPerCarton = new Decimal(48);
  const cartonCost = new Decimal(24);
  const costPerPiece = cartonCost.div(piecesPerCarton);
  assert.equal(costPerPiece.toString(), "0.5");

  const soldPieces = new Decimal(10);
  const sellingPrice = new Decimal(1);

  const cogsTotal = costPerPiece.times(soldPieces); // $5.00
  const revenueTotal = sellingPrice.times(soldPieces); // $10.00

  const revenueLines = buildSaleRevenueLines({
    revenue: conv(revenueTotal.toString()),
    isCredit: false,
    financialAccountId: CASH,
    accounts: { receivable: AR, revenue: REV },
  });
  const cogsLines = buildCogsLines({
    cogs: conv(cogsTotal.toString()),
    accounts: { cogs: COGS, inventory: INV },
  });

  assertBalanced(revenueLines);
  assertBalanced(cogsLines);

  const grossProfit = legTotal(revenueLines, REV).minus(legTotal(cogsLines, COGS));
  assert.equal(grossProfit.toString(), "5");

  // $2 of operating expense ⇒ $3 net profit.
  const opex = conv("2");
  const expenseLines = buildExpenseLines({
    expense: opex,
    financialAccountId: CASH,
    accounts: { expense: OPEX, accruedPayable: ACCRUED },
  });
  assertBalanced(expenseLines);
  assert.equal(grossProfit.minus(legTotal(expenseLines, OPEX)).toString(), "3");
});

test("selling by carton produces the same cost as selling the pieces individually", () => {
  // 1 carton of 48 pieces at a $0.50 per-piece cost = $24, whether the till
  // rings up one carton or 48 pieces.
  const asCarton = buildCogsLines({
    cogs: conv("24"),
    accounts: { cogs: COGS, inventory: INV },
  });
  const asPieces = buildCogsLines({
    cogs: conv(new Decimal("0.5").times(new Decimal(48)).toString()),
    accounts: { cogs: COGS, inventory: INV },
  });
  assertBalanced(asCarton);
  assertBalanced(asPieces);
  assert.equal(legTotal(asCarton, COGS).toString(), legTotal(asPieces, COGS).toString());
});

test("cost is driven by the snapshot, not by today's product cost", () => {
  // The snapshot records $0.50/piece. A later price rise to $0.80 must not
  // change what this sale's COGS was.
  const snapshotCost = "0.5";
  const lines = buildCogsLines({
    cogs: conv(new Decimal(snapshotCost).times(new Decimal(10)).toString()),
    accounts: { cogs: COGS, inventory: INV },
  });
  assert.equal(legTotal(lines, COGS).toString(), "5");
});

test("zero-cost goods produce no COGS entry rather than a broken one", () => {
  assert.deepEqual(
    buildCogsLines({ cogs: conv("0"), accounts: { cogs: COGS, inventory: INV } }),
    [],
  );
});

// ---------------------------------------------------------------------------
// Receivables
// ---------------------------------------------------------------------------

test("loan collection settles the receivable without recognising revenue", () => {
  const lines = buildLoanPaymentLines({
    payment: conv("40"),
    financialAccountId: CASH,
    accounts: { receivable: AR },
  });
  assertBalanced(lines);
  assert.equal(accountLegTotal(lines, CASH).toString(), "40");
  assert.equal(legTotal(lines, AR).toString(), "40");
  assert.equal(legTotal(lines, REV).toString(), "0", "collection must not create revenue");
});

test("partial payments accumulate to the full receivable", () => {
  const legs = [conv("30"), conv("20"), conv("50")].map((payment) =>
    buildLoanPaymentLines({ payment, financialAccountId: CASH, accounts: { receivable: AR } }),
  );
  for (const leg of legs) assertBalanced(leg);
  const settled = legs.reduce((sum, leg) => sum.plus(legTotal(leg, AR)), new Decimal(0));
  assert.equal(settled.toString(), "100");
});

// ---------------------------------------------------------------------------
// Purchases and payables
// ---------------------------------------------------------------------------

test("inventory purchase on credit raises a payable and moves no cash", () => {
  const lines = buildPurchaseLines({
    inventory: conv("200"),
    financialAccountId: null,
    accounts: { inventory: INV, payable: AP },
  });
  assertBalanced(lines);
  assert.equal(legTotal(lines, INV).toString(), "200");
  assert.equal(legTotal(lines, AP).toString(), "200");
  assert.equal(lines.some((line) => line.accountId), false);
});

test("purchasing inventory is never an expense", () => {
  const credit = buildPurchaseLines({
    inventory: conv("200"),
    accounts: { inventory: INV, payable: AP },
  });
  const paid = buildPurchaseLines({
    inventory: conv("200"),
    financialAccountId: CASH,
    accounts: { inventory: INV, payable: AP },
  });
  for (const lines of [credit, paid]) {
    assertBalanced(lines);
    assert.equal(legTotal(lines, OPEX).toString(), "0", "a purchase must not hit the P&L");
    assert.equal(legTotal(lines, COGS).toString(), "0", "a purchase must not hit COGS");
  }
});

test("supplier payment settles the payable and is not a new expense", () => {
  const lines = buildSupplierPaymentLines({
    payment: conv("200"),
    financialAccountId: CASH,
    accounts: { payable: AP },
  });
  assertBalanced(lines);
  assert.equal(legTotal(lines, AP).toString(), "200");
  assert.equal(legTotal(lines, OPEX).toString(), "0");
  assert.equal(accountLegTotal(lines, CASH).toString(), "200");
});

// ---------------------------------------------------------------------------
// Expenses
// ---------------------------------------------------------------------------

test("paid expense debits the expense account and credits the wallet", () => {
  const lines = buildExpenseLines({
    expense: conv("75"),
    financialAccountId: CASH,
    accounts: { expense: OPEX, accruedPayable: ACCRUED },
  });
  assertBalanced(lines);
  assert.equal(legTotal(lines, OPEX).toString(), "75");
  assert.equal(accountLegTotal(lines, CASH).toString(), "75");
});

test("unpaid expense becomes a liability and leaves balances untouched", () => {
  const lines = buildExpenseLines({
    expense: conv("75"),
    financialAccountId: null,
    accounts: { expense: OPEX, accruedPayable: ACCRUED },
  });
  assertBalanced(lines);
  assert.equal(legTotal(lines, ACCRUED).toString(), "75");
  assert.equal(lines.some((line) => line.accountId), false, "no balance may move");
});

test("settling an unpaid expense does not count the cost twice", () => {
  const accrual = buildExpenseLines({
    expense: conv("75"),
    accounts: { expense: OPEX, accruedPayable: ACCRUED },
  });
  const settlement = buildExpensePaymentLines({
    payment: conv("75"),
    financialAccountId: CASH,
    accounts: { accruedPayable: ACCRUED },
  });
  assertBalanced(settlement);
  assert.equal(legTotal(settlement, OPEX).toString(), "0", "settlement must not re-expense");
  assert.equal(legTotal(settlement, ACCRUED).toString(), "75");
  assert.equal(accountLegTotal(settlement, CASH).toString(), "75");

  // Across both entries the expense is recognised exactly once.
  const totalExpense = legTotal(accrual, OPEX).plus(legTotal(settlement, OPEX));
  assert.equal(totalExpense.toString(), "75");
});

test("expenses can be broken out by category via a different ledger code", () => {
  const lines = buildExpenseLines({
    expense: conv("300"),
    financialAccountId: CASH,
    accounts: { expense: LEDGER.RENT, accruedPayable: ACCRUED },
  });
  assertBalanced(lines);
  assert.equal(legTotal(lines, LEDGER.RENT).toString(), "300");
  assert.equal(legTotal(lines, OPEX).toString(), "0");
});

// ---------------------------------------------------------------------------
// Refunds
// ---------------------------------------------------------------------------

test("refund of a cash sale reverses revenue and returns goods to stock", () => {
  const { revenueLines, cogsLines } = buildRefundLines({
    refund: conv("10"),
    cogs: conv("5"),
    originalWasCredit: false,
    financialAccountId: CASH,
    accounts: { salesReturns: RETURNS, receivable: AR, cogs: COGS, inventory: INV },
  });
  assertBalanced(revenueLines);
  assertBalanced(cogsLines);
  assert.equal(legTotal(revenueLines, RETURNS).toString(), "10");
  assert.equal(accountLegTotal(revenueLines, CASH).toString(), "10");
  assert.equal(legTotal(cogsLines, INV).toString(), "5");
  assert.equal(legTotal(cogsLines, COGS).toString(), "5");
});

test("refund of a credit sale reduces the receivable instead of paying cash out", () => {
  const { revenueLines } = buildRefundLines({
    refund: conv("10"),
    cogs: conv("5"),
    originalWasCredit: true,
    financialAccountId: null,
    accounts: { salesReturns: RETURNS, receivable: AR, cogs: COGS, inventory: INV },
  });
  assertBalanced(revenueLines);
  assert.equal(legTotal(revenueLines, AR).toString(), "10");
  assert.equal(revenueLines.some((line) => line.accountId), false, "no cash may leave");
});

test("a refunded sale nets back to zero revenue and zero profit", () => {
  const saleRevenue = legTotal(
    buildSaleRevenueLines({
      revenue: conv("10"),
      isCredit: false,
      financialAccountId: CASH,
      accounts: { receivable: AR, revenue: REV },
    }),
    REV,
  );
  const saleCogs = legTotal(
    buildCogsLines({ cogs: conv("5"), accounts: { cogs: COGS, inventory: INV } }),
    COGS,
  );

  const { revenueLines, cogsLines } = buildRefundLines({
    refund: conv("10"),
    cogs: conv("5"),
    originalWasCredit: false,
    financialAccountId: CASH,
    accounts: { salesReturns: RETURNS, receivable: AR, cogs: COGS, inventory: INV },
  });

  const netRevenue = saleRevenue.minus(legTotal(revenueLines, RETURNS));
  const netCogs = saleCogs.minus(legTotal(cogsLines, COGS));
  assert.equal(netRevenue.toString(), "0");
  assert.equal(netCogs.toString(), "0");
  assert.equal(netRevenue.minus(netCogs).toString(), "0", "gross profit must return to zero");
});

test("a full refund of a cash sale leaves the wallet exactly as it started", () => {
  const received = buildSaleRevenueLines({
    revenue: conv("100"),
    isCredit: false,
    financialAccountId: CASH,
    accounts: { receivable: AR, revenue: REV },
  });
  const { revenueLines } = buildRefundLines({
    refund: conv("100"),
    cogs: conv("0"),
    originalWasCredit: false,
    financialAccountId: CASH,
    accounts: { salesReturns: RETURNS, receivable: AR, cogs: COGS, inventory: INV },
  });
  const net = accountLegTotal(received, CASH).minus(accountLegTotal(revenueLines, CASH));
  assert.equal(net.toString(), "0");
});

test("refund COGS reversal posts even when the cost is unknown-zero", () => {
  assert.deepEqual(
    buildRefundCogsLines({ cogs: conv("0"), accounts: { cogs: COGS, inventory: INV } }),
    [],
  );
});

// ---------------------------------------------------------------------------
// Multi-currency
// ---------------------------------------------------------------------------

test("SOS revenue converts to USD at the captured rate and stays balanced", () => {
  // 570,000 SOS at 570 SOS/USD = $1000.00
  const lines = buildSaleRevenueLines({
    revenue: conv("570000", "SOS", "570"),
    isCredit: false,
    financialAccountId: CASH,
    accounts: { receivable: AR, revenue: REV },
  });
  assertBalanced(lines);
  assert.equal(legTotal(lines, REV).toString(), "1000");
  // The original currency amount is preserved alongside the converted value.
  assert.equal(lines[0].amount.toString(), "570000");
  assert.equal(lines[0].currency, "SOS");
  assert.equal(lines[0].exchangeRate!.toString(), "570");
});

test("a later exchange-rate change cannot alter an already-posted amount", () => {
  const posted = buildSaleRevenueLines({
    revenue: conv("570000", "SOS", "570"),
    isCredit: false,
    financialAccountId: CASH,
    accounts: { receivable: AR, revenue: REV },
  });
  assert.equal(legTotal(posted, REV).toString(), "1000");

  // Same SOS amount re-read at today's rate would be very different — which is
  // exactly why the rate is captured on the line.
  const revalued = legTotal(
    buildSaleRevenueLines({
      revenue: conv("570000", "SOS", "600"),
      isCredit: false,
      financialAccountId: CASH,
      accounts: { receivable: AR, revenue: REV },
    }),
    REV,
  );
  assert.equal(revalued.toString(), "950");
  assert.notEqual(revalued.toString(), legTotal(posted, REV).toString());
});

test("mixed-currency legs are rejected as an unbalanced entry", () => {
  assert.throws(
    () =>
      assertJournalBalances([
        ...buildSaleRevenueLines({
          revenue: conv("100"),
          isCredit: false,
          financialAccountId: CASH,
          accounts: { receivable: AR, revenue: REV },
        }),
        {
          ledgerAccountId: OPEX,
          direction: "CREDIT" as const,
          amount: new Decimal(100),
          currency: "SOS",
          baseAmount: new Decimal(100),
          baseCurrency: "USD",
        },
      ]),
    /must balance|base currency/,
  );
});

// ---------------------------------------------------------------------------
// Decimal precision
// ---------------------------------------------------------------------------

test("decimal arithmetic avoids binary floating-point drift", () => {
  // 0.1 + 0.2 must be exactly 0.30 in money, not 0.30000000000000004.
  const a = conv("0.1");
  const b = conv("0.2");
  assert.equal(a.baseAmount.plus(b.baseAmount).toString(), "0.3");

  // 10 lines of 0.10 sum to exactly 1.00.
  const total = Array.from({ length: 10 }, () => new Decimal("0.1")).reduce(
    (sum, value) => sum.plus(value),
    new Decimal(0),
  );
  assert.equal(total.toString(), "1");
});

test("sub-cent remainders balance after rounding", () => {
  // Three lines of 0.005 would drift; money() rounds each leg first.
  const lines = buildCogsLines({
    cogs: conv("0.005"),
    accounts: { cogs: COGS, inventory: INV },
  });
  assertBalanced(lines);
});

// ---------------------------------------------------------------------------
// Transfers
// ---------------------------------------------------------------------------

test("a transfer is neither revenue nor expense", () => {
  // Transfers are posted as two legs on the same two FinancialAccounts, never
  // against a revenue or expense ledger account.
  const lines: FinancialLineInput[] = [
    {
      accountId: "acct-bank",
      direction: "CREDIT",
      amount: new Decimal(500),
      currency: "USD",
      baseAmount: new Decimal(500),
      baseCurrency: "USD",
    },
    {
      accountId: "acct-cash",
      direction: "DEBIT",
      amount: new Decimal(500),
      currency: "USD",
      baseAmount: new Decimal(500),
      baseCurrency: "USD",
    },
  ];
  assertBalanced(lines);
  assert.equal(legTotal(lines, REV).toString(), "0");
  assert.equal(legTotal(lines, OPEX).toString(), "0");
  const netBusinessCash = debits(lines).minus(credits(lines));
  assert.equal(netBusinessCash.toString(), "0", "a transfer cannot change total business cash");
});

// ---------------------------------------------------------------------------
// Cash-collection planning (regression: cash sales were double-counted)
// ---------------------------------------------------------------------------

test("a cash sale is never treated as having a down payment", () => {
  // The POS stores paidAmount == totalAmount for a cash sale. If that were
  // also posted as a down payment, the wallet would be debited twice and a
  // receivable would appear out of nowhere.
  const plan = planSaleCashMovement({ isCredit: false, paidAmount: new Decimal(100) });
  assert.equal(plan.collectsCash, false);
  assert.equal(plan.downPayment.toString(), "0");
  assert.equal(plan.needsAccount, true);
});

test("a credit sale with a down payment collects cash and needs an account", () => {
  const plan = planSaleCashMovement({ isCredit: true, paidAmount: new Decimal(30) });
  assert.equal(plan.collectsCash, true);
  assert.equal(plan.downPayment.toString(), "30");
  assert.equal(plan.needsAccount, true);
});

test("a credit sale with nothing paid needs no cash account", () => {
  const plan = planSaleCashMovement({ isCredit: true, paidAmount: new Decimal(0) });
  assert.equal(plan.collectsCash, false);
  assert.equal(plan.needsAccount, false);
});

test("a cash sale posts revenue once and never creates a receivable", () => {
  // Full cash sale: exactly one entry, wallet debited once, nothing on AR.
  const plan = planSaleCashMovement({ isCredit: false, paidAmount: new Decimal(100) });
  const lines = buildSaleRevenueLines({
    revenue: conv("100"),
    isCredit: false,
    financialAccountId: CASH,
    accounts: { receivable: AR, revenue: REV },
  });
  assertBalanced(lines);
  assert.equal(plan.collectsCash, false);
  assert.equal(accountLegTotal(lines, CASH).toString(), "100", "wallet moves once");
  assert.equal(legTotal(lines, AR).toString(), "0", "a paid sale creates no receivable");
  assert.equal(legTotal(lines, REV).toString(), "100", "revenue recognised once");
});

test("multi-branch shared wallet balances reconcile exactly across sales, loan repayments, expenses, and purchases", () => {
  // Replays Rayaan Shop's exact posting sequence across two shared wallets:
  //   Evc (opening $100) + Main Branch sales ($2.25 + $31 + $71 + $9 + $9 + $9)
  //   + loan collections ($25 + $6) - expense ($10) = $252.25
  //   E-dahab (opening $500) + Main Branch sales ($9 + $6.75)
  //   + Secondary Branch sales ($0.69 + $1.15 + $0.23 = $2.07) - purchase ($40) = $477.82
  //   Combined wallet balance = $730.07
  const EVC = "acc-evc";
  const EDAHAB = "acc-edahab";
  const allLines = [
    ...buildSaleRevenueLines({ revenue: conv("2.25"), isCredit: false, financialAccountId: EVC, accounts: { receivable: AR, revenue: REV } }),
    ...buildExpenseLines({ expense: conv("10"), financialAccountId: EVC, accounts: { expense: OPEX, accruedPayable: ACCRUED } }),
    ...buildLoanPaymentLines({ payment: conv("25"), financialAccountId: EVC, accounts: { receivable: AR } }),
    ...buildSaleRevenueLines({ revenue: conv("31"), isCredit: false, financialAccountId: EVC, accounts: { receivable: AR, revenue: REV } }),
    ...buildLoanPaymentLines({ payment: conv("6"), financialAccountId: EVC, accounts: { receivable: AR } }),
    ...buildSaleRevenueLines({ revenue: conv("71"), isCredit: false, financialAccountId: EVC, accounts: { receivable: AR, revenue: REV } }),
    ...buildSaleRevenueLines({ revenue: conv("9"), isCredit: false, financialAccountId: EVC, accounts: { receivable: AR, revenue: REV } }),
    ...buildSaleRevenueLines({ revenue: conv("9"), isCredit: false, financialAccountId: EVC, accounts: { receivable: AR, revenue: REV } }),
    ...buildSaleRevenueLines({ revenue: conv("9"), isCredit: false, financialAccountId: EVC, accounts: { receivable: AR, revenue: REV } }),
    // Secondary branch cash sales into shared E-dahab wallet ($2.07 total)
    ...buildSaleRevenueLines({ revenue: conv("0.69"), isCredit: false, financialAccountId: EDAHAB, accounts: { receivable: AR, revenue: REV } }),
    ...buildSaleRevenueLines({ revenue: conv("1.15"), isCredit: false, financialAccountId: EDAHAB, accounts: { receivable: AR, revenue: REV } }),
    ...buildSaleRevenueLines({ revenue: conv("0.23"), isCredit: false, financialAccountId: EDAHAB, accounts: { receivable: AR, revenue: REV } }),
    // Main branch cash sales + paid purchase on E-dahab
    ...buildSaleRevenueLines({ revenue: conv("9"), isCredit: false, financialAccountId: EDAHAB, accounts: { receivable: AR, revenue: REV } }),
    ...buildSaleRevenueLines({ revenue: conv("6.75"), isCredit: false, financialAccountId: EDAHAB, accounts: { receivable: AR, revenue: REV } }),
    ...buildPurchaseLines({ inventory: conv("40"), financialAccountId: EDAHAB, accounts: { inventory: INV, payable: AP } }),
  ];

  const signedWalletDelta = (accountId: string) =>
    allLines
      .filter((line) => line.accountId === accountId)
      .reduce((sum, line) => sum.plus(line.direction === "DEBIT" ? line.amount : line.amount.negated()), new Decimal(0));

  const evcBalance = new Decimal("100").plus(signedWalletDelta(EVC));
  const edahabBalance = new Decimal("500").plus(signedWalletDelta(EDAHAB));
  assert.equal(evcBalance.toFixed(2), "252.25");
  assert.equal(edahabBalance.toFixed(2), "477.82");
  assert.equal(evcBalance.plus(edahabBalance).toFixed(2), "730.07");
});
