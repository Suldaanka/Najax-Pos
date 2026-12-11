import { Router } from 'express';
import { ExpenseCategoryController } from '../controllers/expenseCategoryController';
import { checkAuth, checkRole } from '../middlewares/authMiddleware';

const router = Router();

router.use(checkAuth);
router.get('/', ExpenseCategoryController.list);
router.post('/', checkRole(['OWNER', 'MANAGER', 'ACCOUNTANT']), ExpenseCategoryController.create);
router.delete('/:id', checkRole(['OWNER']), ExpenseCategoryController.remove);

export default router;
