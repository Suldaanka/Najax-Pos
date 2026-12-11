import assert from "node:assert/strict";
import test from "node:test";
import Decimal from "decimal.js";
import { assertJournalBalances, FinancialLineInput } from "./financialLedger";

function line(
  direction: FinancialLineInput["direction"],
  amount: string,
  account: Pick<FinancialLineInput, "accountId" | "ledgerAccountId">,
  baseCurrency = "USD",
): FinancialLineInput {
  return {
    ...account,
    direction,
    amount: new Decimal(amount),
    currency: "USD",
    baseAmount: new Decimal(amount),
    baseCurrency,
  };
}

test("accepts balanced journal lines using exact decimal arithmetic", () => {
  assert.doesNotThrow(() =>
    assertJournalBalances([
      line("DEBIT", "100.10", { accountId: "cash-1" }),
      line("CREDIT", "100.10", { ledgerAccountId: "revenue-1" }),
    ]),
  );
});

test("rejects unbalanced journal lines", () => {
  assert.throws(
    () =>
      assertJournalBalances([
        line("DEBIT", "100.10", { accountId: "cash-1" }),
        line("CREDIT", "100.09", { ledgerAccountId: "revenue-1" }),
      ]),
    /must balance/,
  );
});

test("rejects journal lines with inconsistent base currencies", () => {
  assert.throws(
    () =>
      assertJournalBalances([
        line("DEBIT", "10", { accountId: "cash-1" }, "USD"),
        line("CREDIT", "10", { ledgerAccountId: "revenue-1" }, "SOS"),
      ]),
    /same base currency/,
  );
});

test("rejects journal lines without exactly one account reference", () => {
  assert.throws(
    () =>
      assertJournalBalances([
        line("DEBIT", "10", { accountId: "cash-1", ledgerAccountId: "cash-ledger" }),
        line("CREDIT", "10", { ledgerAccountId: "revenue-1" }),
      ]),
    /exactly one account/,
  );
});
