import { Router } from 'express';
import { getCategories, createCategory, updateCategory, deleteCategory } from '../controllers/categoryController';
import { checkAuth, checkPermission } from '../middlewares/authMiddleware';

const router = Router();

router.get('/', checkAuth, getCategories);
router.post('/', checkAuth, checkPermission('categories.write'), createCategory);
router.put('/:id', checkAuth, checkPermission('categories.write'), updateCategory);
router.delete('/:id', checkAuth, checkPermission('categories.write'), deleteCategory);

export default router;
