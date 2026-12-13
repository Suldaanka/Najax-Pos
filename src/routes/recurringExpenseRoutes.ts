import { Router } from 'express';
import { RecurringExpenseController } from '../controllers/recurringExpenseController';
import { checkAuth, checkPermission } from '../middlewares/authMiddleware';

const router = Router();

router.use(checkAuth);

router.get('/', RecurringExpenseController.getRecurringExpenses);
router.post('/', checkPermission('recurringExpenses.write'), RecurringExpenseController.createRecurringExpense);
router.put('/:id', checkPermission('recurringExpenses.write'), RecurringExpenseController.updateRecurringExpense);
router.delete('/:id', checkPermission('recurringExpenses.write'), RecurringExpenseController.deleteRecurringExpense);

export default router;
