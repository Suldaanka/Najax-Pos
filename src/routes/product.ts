import { Router } from 'express';
import { getProducts, getSharedCatalog, importSharedProduct, createProduct, updateProduct, deleteProduct, adjustStock } from '../controllers/productController';

import { checkAuth, checkRole } from '../middlewares/authMiddleware';

const router = Router();

router.get('/', checkAuth, getProducts);
router.get('/shared-catalog', checkAuth, getSharedCatalog);
router.post('/import-shared', checkAuth, checkRole(['OWNER']), importSharedProduct);
router.post('/', checkAuth, checkRole(['OWNER']), createProduct);
router.put('/:id', checkAuth, checkRole(['OWNER']), updateProduct);
router.patch('/:id/adjust-stock', checkAuth, checkRole(['OWNER']), adjustStock);
router.delete('/:id', checkAuth, checkRole(['OWNER']), deleteProduct);

export default router;
