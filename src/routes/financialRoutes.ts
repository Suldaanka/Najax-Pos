import { Router } from "express";
import { FinancialController } from "../controllers/financialController";
import { checkAuth, checkPermission, checkRole } from "../middlewares/authMiddleware";

const router = Router();

router.use(checkAuth);
router.get(
  "/overview",
  checkPermission("financials.read"),
  FinancialController.getOverview,
);
// Any business member who can ring up a sale needs the list of active payment
// accounts at checkout; non-financial roles receive account options without balances.
router.get(
  "/accounts",
  checkPermission("sales.write"),
  FinancialController.getAccounts,
);
router.post(
  "/accounts",
  checkPermission("financials.write"),
  FinancialController.createAccount,
);
router.put(
  "/accounts/:id",
  checkPermission("financials.write"),
  FinancialController.updateAccount,
);
router.post(
  "/adjustments",
  checkPermission("financials.write"),
  FinancialController.adjustAccountBalance,
);
router.delete(
  "/accounts/:id",
  checkRole(["OWNER"]),
  FinancialController.deleteAccount,
);
router.get(
  "/transactions",
  checkPermission("financials.read"),
  FinancialController.getTransactions,
);
router.delete(
  "/transactions/:id",
  checkRole(["OWNER"]),
  FinancialController.deleteTransaction,
);
// Financial events that could not be posted because no account matched.
router.get(
  "/unposted",
  checkPermission("financials.read"),
  FinancialController.getUnpostedOperations,
);
// Settling an accrued expense or a supplier payable is a cash movement, so it
// is restricted to the roles that own the money.
router.post(
  "/expenses/:id/pay",
  checkPermission("financials.write"),
  FinancialController.payExpense,
);
router.post(
  "/purchases/:id/pay",
  checkPermission("financials.write"),
  FinancialController.paySupplier,
);

export default router;
