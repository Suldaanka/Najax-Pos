import { Router } from 'express';
import {
    getProducts,
    getSharedCatalog,
    importSharedProduct,
    createProduct,
    updateProduct,
    deleteProduct,
    adjustStock,
    getProductById,
    getProductByBarcode,
    getProductInventory,
} from '../controllers/productController';

import { checkAuth, checkRole } from '../middlewares/authMiddleware';

const router = Router();

// IMPORTANT: `/barcode/:code` must come BEFORE `/:id` so Express doesn't
// match "barcode" as a product id.
router.get('/barcode/:code', checkAuth, getProductByBarcode);
router.get('/:id/inventory', checkAuth, getProductInventory);
router.get('/shared-catalog', checkAuth, getSharedCatalog);
router.get('/:id', checkAuth, getProductById);
router.get('/', checkAuth, getProducts);
router.post('/import-shared', checkAuth, checkRole(['OWNER', 'PLATFORM_ADMIN', 'MANAGER', 'INVENTORY_MANAGER', 'BRANCH_MANAGER']), importSharedProduct);
router.post('/', checkAuth, checkRole(['OWNER', 'PLATFORM_ADMIN', 'MANAGER', 'INVENTORY_MANAGER', 'BRANCH_MANAGER']), createProduct);
router.put('/:id', checkAuth, checkRole(['OWNER', 'PLATFORM_ADMIN', 'MANAGER', 'INVENTORY_MANAGER', 'BRANCH_MANAGER']), updateProduct);
router.patch('/:id/adjust-stock', checkAuth, checkRole(['OWNER', 'PLATFORM_ADMIN', 'MANAGER', 'INVENTORY_MANAGER', 'BRANCH_MANAGER']), adjustStock);
router.delete('/:id', checkAuth, checkRole(['OWNER', 'PLATFORM_ADMIN', 'MANAGER', 'INVENTORY_MANAGER', 'BRANCH_MANAGER']), deleteProduct);

export default router;
