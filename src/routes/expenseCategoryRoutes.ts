import { Router } from 'express';
import { ExpenseCategoryController } from '../controllers/expenseCategoryController';
import { checkAuth, checkPermission } from '../middlewares/authMiddleware';

const router = Router();

router.use(checkAuth);
router.get('/', ExpenseCategoryController.list);
router.post('/', checkPermission('expenseCategories.write'), ExpenseCategoryController.create);
router.delete('/:id', checkPermission('expenseCategories.delete'), ExpenseCategoryController.remove);

export default router;
