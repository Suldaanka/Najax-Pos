import { Router } from "express";
import { FinancialController } from "../controllers/financialController";
import { checkAuth, checkRole } from "../middlewares/authMiddleware";

const router = Router();

router.use(checkAuth);
router.get(
  "/overview",
  checkRole(["OWNER", "MANAGER", "BRANCH_MANAGER", "ACCOUNTANT"]),
  FinancialController.getOverview,
);
router.get(
  "/accounts",
  checkRole(["OWNER", "MANAGER", "BRANCH_MANAGER", "ACCOUNTANT"]),
  FinancialController.getAccounts,
);
router.post(
  "/accounts",
  checkRole(["OWNER", "MANAGER"]),
  FinancialController.createAccount,
);
router.get(
  "/transactions",
  checkRole(["OWNER", "MANAGER", "BRANCH_MANAGER", "ACCOUNTANT"]),
  FinancialController.getTransactions,
);
// Financial events that could not be posted because no account matched.
router.get(
  "/unposted",
  checkRole(["OWNER", "MANAGER", "ACCOUNTANT"]),
  FinancialController.getUnpostedOperations,
);
// Settling an accrued expense or a supplier payable is a cash movement, so it
// is restricted to the roles that own the money.
router.post(
  "/expenses/:id/pay",
  checkRole(["OWNER", "MANAGER", "ACCOUNTANT"]),
  FinancialController.payExpense,
);
router.post(
  "/purchases/:id/pay",
  checkRole(["OWNER", "MANAGER", "ACCOUNTANT"]),
  FinancialController.paySupplier,
);

export default router;
