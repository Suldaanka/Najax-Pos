import { AccountType, AuditAction, Prisma } from "@prisma/client";
import crypto from "node:crypto";
import Decimal from "decimal.js";
import { Response } from "express";
import { prisma } from "../lib/prisma";
import { AuthRequest } from "../middlewares/authMiddleware";
import { can } from "@najax/shared/permissions";
import { AuditService } from "../services/auditService";
import { assertCanCreateAccount, getFinancialScope } from "../services/financialAccess";
import {
  FinancialError,
  getBaseAmount,
  LEDGER,
  postJournalEntry,
  resolveLedgerIds,
} from "../services/financialLedger";
import { postExpensePayment, postSupplierPayment } from "../services/financialPosting";
import { buildFinancialOverview } from "../services/financialReports";

const ACCOUNT_TYPES = new Set<AccountType>(["CASH", "MOBILE_WALLET", "BANK", "OTHER"]);

type Period = { from: Date; to: Date; label: string };

function startOfDay(date: Date): Date {
  const copy = new Date(date);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

function endOfDay(date: Date): Date {
  const copy = new Date(date);
  copy.setHours(23, 59, 59, 999);
  return copy;
}

/**
 * Resolves a range keyword into concrete UTC-safe bounds.
 *
 * Defaults to this month rather than all-time, so the dashboard opens on a
 * figure a business owner can actually reason about.
 */
function parsePeriod(
  range: string,
  custom?: { from?: string; to?: string },
  now = new Date(),
): Period {
  const today = startOfDay(now);

  if (range === "custom" && custom?.from && custom?.to) {
    const from = new Date(custom.from);
    const to = new Date(custom.to);
    if (!Number.isNaN(from.getTime()) && !Number.isNaN(to.getTime()) && from <= to) {
      return { from: startOfDay(from), to: endOfDay(to), label: "Custom range" };
    }
  }

  switch (range) {
    case "today":
      return { from: today, to: endOfDay(now), label: "Today" };
    case "yesterday": {
      const day = new Date(today);
      day.setDate(day.getDate() - 1);
      return { from: startOfDay(day), to: endOfDay(day), label: "Yesterday" };
    }
    case "last7": {
      const from = new Date(today);
      from.setDate(from.getDate() - 6);
      return { from, to: endOfDay(now), label: "Last 7 days" };
    }
    case "last30": {
      const from = new Date(today);
      from.setDate(from.getDate() - 29);
      return { from, to: endOfDay(now), label: "Last 30 days" };
    }
    case "lastMonth": {
      const from = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const to = new Date(now.getFullYear(), now.getMonth(), 0);
      return { from: startOfDay(from), to: endOfDay(to), label: "Last month" };
    }
    case "thisYear":
      return {
        from: new Date(now.getFullYear(), 0, 1),
        to: endOfDay(now),
        label: "This year",
      };
    case "all":
      return {
        from: new Date(2000, 0, 1),
        to: endOfDay(now),
        label: "All time",
      };
    case "thisMonth":
    default: {
      const from = new Date(now.getFullYear(), now.getMonth(), 1);
      return { from: startOfDay(from), to: endOfDay(now), label: "This month" };
    }
  }
}

function parseMoney(value: unknown, label: string) {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new FinancialError(`${label} must be a decimal amount`);
  }
  let amount: Decimal;
  try {
    amount = new Decimal(value);
  } catch {
    throw new FinancialError(`${label} must be a valid decimal amount`);
  }
  if (!amount.isFinite()) throw new FinancialError(`${label} must be finite`);
  return amount;
}

function reportError(res: Response, error: unknown, label: string) {
  if (error instanceof FinancialError) {
    return res.status(error.status).json({ error: error.message });
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
    return res.status(409).json({ error: "A financial record with this reference or name already exists" });
  }
  console.error(`${label}:`, error);
  return res.status(500).json({ error: "Financial operation failed" });
}

export class FinancialController {
  static async getAccounts(req: AuthRequest, res: Response) {
    try {
      const businessId = req.user?.activeBusinessId as string | undefined;
      if (!businessId) throw new FinancialError("No active business selected", 401);

      const rawBranchId = String(req.query.branchId ?? "").trim();
      const branchId = rawBranchId && rawBranchId.toUpperCase() !== "ALL" ? rawBranchId : undefined;
      const canReadFinancials = can(req.user?.role, "financials.read");

      if (!canReadFinancials) {
        const memberBranchId = (req.user as any)?.memberBranchId as string | null | undefined;
        const where: Prisma.FinancialAccountWhereInput = {
          businessId,
          isActive: true,
          ...(memberBranchId
            ? { OR: [{ branchId: null }, { branchId: memberBranchId }] }
            : {}),
        };
        const accounts = await prisma.financialAccount.findMany({
          where,
          select: {
            id: true,
            businessId: true,
            branchId: true,
            name: true,
            type: true,
            currency: true,
            isActive: true,
            branch: { select: { id: true, name: true } },
          },
          orderBy: [{ name: "asc" }],
        });
        return res.json({ accounts });
      }

      const scope = await getFinancialScope(req, branchId);
      const where: Prisma.FinancialAccountWhereInput = { businessId: scope.businessId };
      if (scope.requestedBranchId) {
        where.branchId = scope.requestedBranchId;
      } else if (scope.branchIds) {
        where.OR = [
          { branchId: null },
          { branchId: { in: scope.branchIds } },
        ];
      }
      const accounts = await prisma.financialAccount.findMany({
        where,
        include: { branch: { select: { id: true, name: true } } },
        orderBy: [{ isActive: "desc" }, { name: "asc" }],
      });
      return res.json({ accounts });
    } catch (error) {
      return reportError(res, error, "Get financial accounts error");
    }
  }

  static async createAccount(req: AuthRequest, res: Response) {
    try {
      const businessId = req.user?.activeBusinessId as string | undefined;
      if (!businessId) throw new FinancialError("No active business selected", 401);

      const name = typeof req.body.name === "string" ? req.body.name.trim() : "";
      const type = req.body.type as AccountType;
      const currency = typeof req.body.currency === "string"
        ? req.body.currency.trim().toUpperCase()
        : "USD";
      const branchId = typeof req.body.branchId === "string" && req.body.branchId
        ? req.body.branchId
        : null;
      const openingBalance = parseMoney(req.body.openingBalance ?? "0", "Opening balance");
      const allowNegative = req.body.allowNegative === true;

      if (!name) throw new FinancialError("Account name is required");
      if (!ACCOUNT_TYPES.has(type)) throw new FinancialError("Unsupported financial account type");
      if (currency !== "USD" && currency !== "SOS") {
        throw new FinancialError("Only USD and SOS accounts are supported for now");
      }
      if (openingBalance.lt(0) && !allowNegative) {
        throw new FinancialError("A negative opening balance requires the allow-negative policy");
      }
      await assertCanCreateAccount(req, branchId, businessId);

      const account = await prisma.$transaction(async (tx) => {
        if (branchId) {
          const branch = await tx.branch.findFirst({ where: { id: branchId, businessId } });
          if (!branch) throw new FinancialError("Branch not found in this business", 404);
        }

        const created = await tx.financialAccount.create({
          data: {
            businessId,
            branchId,
            name,
            type,
            currency,
            openingBalance: openingBalance.toFixed(),
            currentBalance: "0",
            description: typeof req.body.description === "string" ? req.body.description.trim() || null : null,
            allowNegative,
            isWallet: req.body.isWallet === true,
            walletCode: typeof req.body.walletCode === "string" ? req.body.walletCode.trim() || null : null,
          },
        });

        if (!openingBalance.isZero()) {
          const absoluteAmount = openingBalance.abs();
          const conversion = await getBaseAmount(tx, businessId, currency, absoluteAmount);
          const ledgerIds = await resolveLedgerIds(tx, businessId, [LEDGER.OPENING_BALANCE_EQUITY]);
          const equityId = ledgerIds.get(LEDGER.OPENING_BALANCE_EQUITY)!;
          const cashDirection = openingBalance.isPositive() ? "DEBIT" : "CREDIT";
          const equityDirection = cashDirection === "DEBIT" ? "CREDIT" : "DEBIT";

          await postJournalEntry(tx, {
            businessId,
            branchId,
            reference: `OPEN-${created.id}`,
            source: "OPENING",
            description: `Opening balance for ${created.name}`,
            createdById: req.user.id,
            lines: [
              {
                accountId: created.id,
                direction: cashDirection,
                amount: absoluteAmount,
                currency,
                baseAmount: conversion.baseAmount,
                baseCurrency: "USD",
                exchangeRate: conversion.exchangeRate,
                description: `Opening balance for ${created.name}`,
              },
              {
                ledgerAccountId: equityId,
                direction: equityDirection,
                amount: conversion.baseAmount,
                currency: "USD",
                baseAmount: conversion.baseAmount,
                baseCurrency: "USD",
                exchangeRate: new Decimal(1),
                description: "Opening balance equity",
              },
            ],
          });
        }

        return tx.financialAccount.findUniqueOrThrow({
          where: { id: created.id },
          include: { branch: { select: { id: true, name: true } } },
        });
      }, { timeout: 20_000, maxWait: 10_000 });

      await AuditService.logAction(
        businessId,
        req.user.id,
        AuditAction.CREATE,
        "FINANCIAL_ACCOUNT",
        account.id,
        { name, type, currency, branchId, openingBalance: openingBalance.toFixed() },
      );
      return res.status(201).json({ account });
    } catch (error) {
      return reportError(res, error, "Create financial account error");
    }
  }

  static async updateAccount(req: AuthRequest, res: Response) {
    try {
      const businessId = req.user?.activeBusinessId as string | undefined;
      if (!businessId) throw new FinancialError("No active business selected", 401);

      const id = String(req.params.id ?? "").trim();
      if (!id) throw new FinancialError("Account id is required");

      const account = await prisma.financialAccount.findFirst({ where: { id, businessId } });
      if (!account) throw new FinancialError("Financial account not found in this business", 404);
      const scope = await getFinancialScope(req, account.branchId ?? undefined);
      if (scope.branchIds && account.branchId && !scope.branchIds.includes(account.branchId)) {
        throw new FinancialError("You do not have access to this account's branch", 403);
      }

      const nextName = req.body.name !== undefined ? String(req.body.name ?? "").trim() : undefined;
      const nextType = req.body.type !== undefined ? String(req.body.type ?? "").toUpperCase() : undefined;
      const reason = typeof req.body.reason === "string" && req.body.reason.trim()
        ? req.body.reason.trim()
        : "Balance correction";
      const hasBalanceUpdate = req.body.currentBalance !== undefined && req.body.currentBalance !== "";
      const targetBalance = hasBalanceUpdate ? parseMoney(req.body.currentBalance, "Balance") : null;

      if (nextName !== undefined && !nextName) {
        throw new FinancialError("Account name is required");
      }
      if (nextType !== undefined && !ACCOUNT_TYPES.has(nextType as AccountType)) {
        throw new FinancialError("Choose Cash, Bank, Mobile wallet, or Other");
      }

      const updated = await prisma.$transaction(async (tx) => {
        if (nextName !== undefined || nextType !== undefined) {
          await tx.financialAccount.update({
            where: { id: account.id },
            data: {
              ...(nextName !== undefined ? { name: nextName } : {}),
              ...(nextType !== undefined ? { type: nextType as AccountType } : {}),
            },
          });
        }

        if (targetBalance !== null) {
          const current = new Decimal(account.currentBalance.toString());
          const diff = targetBalance.minus(current);
          if (!diff.isZero()) {
            const add = diff.gt(0);
            const absDiff = diff.abs();
            const currency = account.currency.toUpperCase();
            const conversion = await getBaseAmount(tx, businessId, currency, absDiff);
            const ledgerIds = await resolveLedgerIds(tx, businessId, [LEDGER.OPENING_BALANCE_EQUITY]);
            const equityId = ledgerIds.get(LEDGER.OPENING_BALANCE_EQUITY)!;

            const adjustment = await tx.financialAdjustment.create({
              data: {
                businessId,
                branchId: account.branchId,
                accountId: account.id,
                amount: diff.toFixed(),
                currency,
                baseAmount: conversion.baseAmount.toFixed(),
                reason,
                createdById: req.user!.id,
              },
            });

            const entry = await postJournalEntry(tx, {
              businessId,
              branchId: account.branchId,
              reference: `ADJ-${adjustment.id.slice(-6).toUpperCase()}`,
              source: "ADJUSTMENT",
              description: reason,
              createdById: req.user!.id,
              lines: [
                {
                  accountId: account.id,
                  direction: add ? "DEBIT" : "CREDIT",
                  amount: absDiff,
                  currency,
                  baseAmount: conversion.baseAmount,
                  baseCurrency: "USD",
                  exchangeRate: conversion.exchangeRate,
                  description: reason,
                },
                {
                  ledgerAccountId: equityId,
                  direction: add ? "CREDIT" : "DEBIT",
                  amount: conversion.baseAmount,
                  currency: "USD",
                  baseAmount: conversion.baseAmount,
                  baseCurrency: "USD",
                  exchangeRate: new Decimal(1),
                  description: "Balance correction",
                },
              ],
            });
            await tx.financialAdjustment.update({
              where: { id: adjustment.id },
              data: { journalEntryId: entry.id },
            });
          }
        }

        return tx.financialAccount.findUniqueOrThrow({
          where: { id: account.id },
          include: { branch: { select: { id: true, name: true } } },
        });
      }, { timeout: 20_000, maxWait: 10_000 });

      await AuditService.logAction(businessId, req.user.id, AuditAction.UPDATE, "FINANCIAL_ACCOUNT", account.id, {
        name: updated.name,
        type: updated.type,
        currentBalance: updated.currentBalance.toString(),
      });
      return res.json({ account: updated });
    } catch (error) {
      return reportError(res, error, "Update financial account error");
    }
  }

  static async adjustAccountBalance(req: AuthRequest, res: Response) {
    try {
      const businessId = req.user?.activeBusinessId as string | undefined;
      if (!businessId) throw new FinancialError("No active business selected", 401);

      const accountId = typeof req.body.accountId === "string" ? req.body.accountId : "";
      const direction = String(req.body.direction ?? "").toUpperCase();
      const reason = typeof req.body.reason === "string" ? req.body.reason.trim() : "";
      const amount = parseMoney(req.body.amount, "Adjustment amount");
      if (!accountId) throw new FinancialError("Select a financial account");
      if (direction !== "ADD" && direction !== "REMOVE") throw new FinancialError("Choose whether to add or remove balance");
      if (amount.lte(0)) throw new FinancialError("Adjustment amount must be greater than zero");
      if (!reason) throw new FinancialError("A reason is required for the balance adjustment");

      const account = await prisma.financialAccount.findFirst({ where: { id: accountId, businessId } });
      if (!account) throw new FinancialError("Financial account not found in this business", 404);
      const scope = await getFinancialScope(req, account.branchId ?? undefined);
      if (scope.branchIds && account.branchId && !scope.branchIds.includes(account.branchId)) {
        throw new FinancialError("You do not have access to this account's branch", 403);
      }
      if (!account.isActive) throw new FinancialError("This financial account is inactive");
      const currency = account.currency.toUpperCase();

      const result = await prisma.$transaction(async (tx) => {
        const conversion = await getBaseAmount(tx, businessId, currency, amount);
        const ledgerIds = await resolveLedgerIds(tx, businessId, [LEDGER.OPENING_BALANCE_EQUITY]);
        const equityId = ledgerIds.get(LEDGER.OPENING_BALANCE_EQUITY)!;
        const add = direction === "ADD";
        const signedAmount = add ? amount : amount.negated();
        const adjustment = await tx.financialAdjustment.create({
          data: {
            businessId,
            branchId: account.branchId,
            accountId: account.id,
            amount: signedAmount.toFixed(),
            currency,
            baseAmount: conversion.baseAmount.toFixed(),
            reason,
            createdById: req.user!.id,
          },
        });
        const entry = await postJournalEntry(tx, {
          businessId,
          branchId: account.branchId,
          reference: `ADJ-${adjustment.id.slice(-6).toUpperCase()}`,
          source: "ADJUSTMENT",
          description: reason,
          createdById: req.user!.id,
          lines: [
            {
              accountId: account.id,
              direction: add ? "DEBIT" : "CREDIT",
              amount,
              currency,
              baseAmount: conversion.baseAmount,
              baseCurrency: "USD",
              exchangeRate: conversion.exchangeRate,
              description: reason,
            },
            {
              ledgerAccountId: equityId,
              direction: add ? "CREDIT" : "DEBIT",
              amount: conversion.baseAmount,
              currency: "USD",
              baseAmount: conversion.baseAmount,
              baseCurrency: "USD",
              exchangeRate: new Decimal(1),
              description: "Balance adjustment",
            },
          ],
        });
        await tx.financialAdjustment.update({ where: { id: adjustment.id }, data: { journalEntryId: entry.id } });
        return tx.financialAccount.findUniqueOrThrow({
          where: { id: account.id },
          select: { id: true, name: true, currency: true, currentBalance: true },
        });
      }, { timeout: 20_000, maxWait: 10_000 });

      await AuditService.logAction(businessId, req.user.id, AuditAction.UPDATE, "FINANCIAL_ACCOUNT", account.id, {
        adjustment: direction,
        amount: amount.toFixed(),
        currency,
        reason,
      });
      return res.status(201).json({ account: result });
    } catch (error) {
      return reportError(res, error, "Adjust financial account balance error");
    }
  }
  static async getTransactions(req: AuthRequest, res: Response) {
    try {
      const rawBranchId = String(req.query.branchId ?? "").trim();
      const branchId = rawBranchId && rawBranchId.toUpperCase() !== "ALL" ? rawBranchId : undefined;
      const scope = await getFinancialScope(req, branchId);
      const page = Math.max(Number.parseInt(String(req.query.page ?? "1"), 10) || 1, 1);
      const pageSize = Math.min(
        Math.max(Number.parseInt(String(req.query.pageSize ?? "50"), 10) || 50, 1),
        200,
      );
      const where: Prisma.AccountTransactionWhereInput = { businessId: scope.businessId };
      if (scope.requestedBranchId) where.branchId = scope.requestedBranchId;
      else if (scope.branchIds) where.branchId = { in: scope.branchIds };
      if (typeof req.query.accountId === "string") where.accountId = req.query.accountId;
      if (typeof req.query.from === "string" || typeof req.query.to === "string") {
        const occurredAt: Prisma.DateTimeFilter = {};
        if (typeof req.query.from === "string") {
          const from = new Date(req.query.from);
          if (Number.isNaN(from.getTime())) throw new FinancialError("Invalid start date");
          occurredAt.gte = from;
        }
        if (typeof req.query.to === "string") {
          const to = new Date(req.query.to);
          if (Number.isNaN(to.getTime())) throw new FinancialError("Invalid end date");
          to.setHours(23, 59, 59, 999);
          occurredAt.lte = to;
        }
        where.occurredAt = occurredAt;
      }
      const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
      if (query) {
        where.OR = [
          { reference: { contains: query, mode: "insensitive" } },
          { description: { contains: query, mode: "insensitive" } },
        ];
      }

      const [total, transactions] = await prisma.$transaction([
        prisma.accountTransaction.count({ where }),
        prisma.accountTransaction.findMany({
          where,
          include: {
            account: { select: { id: true, name: true, type: true, currency: true } },
            journalEntry: { select: { source: true, status: true } },
          },
          orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
      ]);

      return res.json({
        data: transactions,
        meta: { total, page, pageSize, totalPages: Math.max(Math.ceil(total / pageSize), 1) },
      });
    } catch (error) {
      return reportError(res, error, "Get financial transactions error");
    }
  }

  /**
   * Headline financial metrics for the dashboard.
   *
   * Reads the posted ledger, so it already nets off refunds, settled
   * liabilities and corrections. The previous, equally-sized window is
   * computed alongside it to give each card its trend.
   */
  static async getOverview(req: AuthRequest, res: Response) {
    try {
      const rawBranchId = String(req.query.branchId ?? "").trim();
      const branchId = rawBranchId && rawBranchId.toUpperCase() !== "ALL" ? rawBranchId : undefined;
      const scope = await getFinancialScope(req, branchId);

      const { from, to, label } = parsePeriod(String(req.query.range ?? "thisMonth"), {
        from: typeof req.query.from === "string" ? req.query.from : undefined,
        to: typeof req.query.to === "string" ? req.query.to : undefined,
      });
      const branchIds = scope.requestedBranchId
        ? [scope.requestedBranchId]
        : scope.branchIds;

      const overview = await prisma.$transaction(
        (tx) =>
          buildFinancialOverview(tx, {
            businessId: scope.businessId,
            branchIds: branchIds ?? null,
            from,
            to,
          }),
        { timeout: 30_000, maxWait: 10_000 },
      );

      return res.json({ ...overview, range: { ...overview.range, label } });
    } catch (error) {
      return reportError(res, error, "Get financial overview error");
    }
  }

  /**
   * Financial events that could not be posted because no account matched.
   * Surfaced so a business can see exactly what is missing from its books
   * rather than silently losing it.
   */
  static async getUnpostedOperations(req: AuthRequest, res: Response) {
    try {
      const scope = await getFinancialScope(req);
      const page = Math.max(Number.parseInt(String(req.query.page ?? "1"), 10) || 1, 1);
      const pageSize = Math.min(
        Math.max(Number.parseInt(String(req.query.pageSize ?? "50"), 10) || 50, 1),
        200,
      );
      const where: Prisma.UnpostedOperationWhereInput = {
        businessId: scope.businessId,
        status: "PENDING",
      };
      if (scope.branchIds) where.branchId = { in: scope.branchIds };

      const [total, operations] = await prisma.$transaction([
        prisma.unpostedOperation.count({ where }),
        prisma.unpostedOperation.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
      ]);

      return res.json({
        data: operations,
        meta: { total, page, pageSize, totalPages: Math.max(Math.ceil(total / pageSize), 1) },
      });
    } catch (error) {
      return reportError(res, error, "Get unposted operations error");
    }
  }

  /**
   * Settles a previously accrued (unpaid) expense: reduces the liability and
   * moves the chosen account, without charging the expense a second time.
   */
  static async payExpense(req: AuthRequest, res: Response) {
    try {
      const businessId = req.user?.activeBusinessId as string | undefined;
      if (!businessId) throw new FinancialError("No active business selected", 401);

      const expenseId = String(req.params.id ?? "");
      const amount = parseMoney(req.body.amount, "Payment amount");
      if (amount.lte(0)) throw new FinancialError("Payment amount must be greater than zero");

      const expense = await prisma.expense.findFirst({
        where: { id: expenseId, businessId },
        include: { payments: true },
      });
      if (!expense) throw new FinancialError("Expense not found in this business", 404);

      const accountId = typeof req.body.accountId === "string" ? req.body.accountId : "";
      if (!accountId) throw new FinancialError("Select the account to pay from");

      const alreadyPaid = expense.payments.reduce(
        (sum, payment) => sum.plus(new Decimal(payment.amount.toString())),
        new Decimal(0),
      );
      const outstanding = new Decimal(expense.amount.toString()).minus(alreadyPaid);
      if (amount.gt(outstanding)) {
        throw new FinancialError("Payment exceeds the unpaid balance of this expense");
      }

      const paymentKey = `${expense.id}-${crypto.randomUUID()}`;
      const currency = String(req.body.currency || expense.currency || "USD").toUpperCase();

      const result = await prisma.$transaction(async (tx) => {
        const created = await tx.expensePayment.create({
          data: {
            businessId,
            branchId: expense.branchId,
            expenseId: expense.id,
            accountId,
            amount,
            currency,
            baseAmount: amount,
            paidAt: new Date(),
            note: typeof req.body.note === "string" ? req.body.note.trim() || null : null,
          },
        });

        const posting = await postExpensePayment(tx, {
          businessId,
          branchId: expense.branchId,
          expenseId: expense.id,
          paymentKey,
          amount,
          currency,
          financialAccountId: created.accountId,
          paymentMethod: (req.body.paymentMethod as string) || "CASH",
          createdById: req.user!.id,
        });

        return { created, posting };
      });

      await AuditService.logAction(
        businessId,
        req.user.id,
        AuditAction.CREATE,
        "EXPENSE_PAYMENT",
        result.created.id,
        { expenseId, amount: amount.toFixed(), posted: result.posting.status },
      );

      return res.status(201).json({
        payment: result.created,
        posting: result.posting,
      });
    } catch (error) {
      return reportError(res, error, "Pay expense error");
    }
  }

  /** Settles a supplier payable. Reduces the liability; never a new expense. */
  static async paySupplier(req: AuthRequest, res: Response) {
    try {
      const businessId = req.user?.activeBusinessId as string | undefined;
      if (!businessId) throw new FinancialError("No active business selected", 401);

      const purchaseId = String(req.params.id ?? "");
      const amount = parseMoney(req.body.amount, "Payment amount");
      if (amount.lte(0)) throw new FinancialError("Payment amount must be greater than zero");

      const purchase = await prisma.purchase.findFirst({
        where: { id: purchaseId, businessId },
        include: { payments: true },
      });
      if (!purchase) throw new FinancialError("Purchase not found in this business", 404);

      const accountId = typeof req.body.accountId === "string" ? req.body.accountId : "";
      if (!accountId) throw new FinancialError("Select the account to pay from");

      const alreadyPaid = purchase.payments.reduce(
        (sum, payment) => sum.plus(new Decimal(payment.amount.toString())),
        new Decimal(0),
      );
      const outstanding = new Decimal(purchase.totalAmount.toString()).minus(alreadyPaid);
      if (amount.gt(outstanding)) {
        throw new FinancialError("Payment exceeds the outstanding balance of this purchase");
      }

      const paymentKey = `${purchase.id}-${crypto.randomUUID()}`;
      const currency = String(req.body.currency || purchase.currency || "USD").toUpperCase();

      const result = await prisma.$transaction(async (tx) => {
        const created = await tx.supplierPayment.create({
          data: {
            businessId,
            branchId: purchase.branchId,
            purchaseId: purchase.id,
            accountId,
            amount,
            currency,
            baseAmount: amount,
            paidAt: new Date(),
            note: typeof req.body.note === "string" ? req.body.note.trim() || null : null,
          },
        });

        const posting = await postSupplierPayment(tx, {
          businessId,
          branchId: purchase.branchId,
          purchaseId: purchase.id,
          paymentKey,
          amount,
          currency,
          financialAccountId: created.accountId,
          paymentMethod: (req.body.paymentMethod as string) || "CASH",
          createdById: req.user!.id,
        });

        return { created, posting };
      });

      await AuditService.logAction(
        businessId,
        req.user.id,
        AuditAction.CREATE,
        "SUPPLIER_PAYMENT",
        result.created.id,
        { purchaseId, amount: amount.toFixed(), posted: result.posting.status },
      );

      return res.status(201).json({
        payment: result.created,
        posting: result.posting,
      });
    } catch (error) {
      return reportError(res, error, "Pay supplier error");
    }
  }

  static async deleteAccount(req: AuthRequest, res: Response) {
    try {
      const { id } = req.params as { id: string };
      const businessId = req.user?.activeBusinessId;
      if (!businessId) {
        return res.status(400).json({ error: "No active business selected" });
      }
      const account = await prisma.financialAccount.findFirst({ where: { id, businessId } });
      if (!account) {
        return res.status(404).json({ error: "Financial account not found" });
      }
      const [txCount, lineCount] = await Promise.all([
        prisma.accountTransaction.count({ where: { accountId: id, businessId } }),
        prisma.journalLine.count({ where: { accountId: id } }),
      ]);
      if (txCount > 0 || lineCount > 0 || Number(account.currentBalance) !== 0) {
        return res.status(409).json({
          error: "This financial account has recorded transactions or a non-zero balance, so it cannot be deleted.",
        });
      }
      await prisma.financialAccount.delete({ where: { id } });
      await AuditService.logAction(
        businessId,
        req.user.id,
        AuditAction.DELETE,
        "FINANCIAL_ACCOUNT",
        account.id,
        { name: account.name },
      );
      return res.status(204).send();
    } catch (error) {
      return reportError(res, error, "Delete financial account error");
    }
  }

  static async deleteTransaction(req: AuthRequest, res: Response) {
    try {
      const { id } = req.params as { id: string };
      const businessId = req.user?.activeBusinessId;
      if (!businessId) {
        return res.status(400).json({ error: "No active business selected" });
      }
      const transaction = await prisma.accountTransaction.findFirst({ where: { id, businessId } });
      if (!transaction) {
        return res.status(404).json({ error: "Transaction not found" });
      }
      return res.status(409).json({
        error: "Posted financial transactions cannot be deleted. Record a reversing adjustment instead.",
      });
    } catch (error) {
      return reportError(res, error, "Delete transaction error");
    }
  }
}
