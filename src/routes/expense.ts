import { Router } from 'express';
import { getExpenses, createExpense, updateExpense, deleteExpense } from '../controllers/expenseController';
import { checkAuth, checkPermission } from '../middlewares/authMiddleware';

const router = Router();

router.use(checkAuth);

router.get('/', getExpenses);
router.post('/', checkPermission('expenses.write'), createExpense);
router.put('/:id', checkPermission('expenses.update'), updateExpense);
router.delete('/:id', checkPermission('expenses.delete'), deleteExpense);

export default router;
