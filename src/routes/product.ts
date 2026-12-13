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

import { checkAuth, checkPermission } from '../middlewares/authMiddleware';

const router = Router();

// IMPORTANT: `/barcode/:code` must come BEFORE `/:id` so Express doesn't
// match "barcode" as a product id.
router.get('/barcode/:code', checkAuth, getProductByBarcode);
router.get('/:id/inventory', checkAuth, getProductInventory);
router.get('/shared-catalog', checkAuth, getSharedCatalog);
router.get('/:id', checkAuth, getProductById);
router.get('/', checkAuth, getProducts);
router.post('/import-shared', checkAuth, checkPermission('products.write'), importSharedProduct);
router.post('/', checkAuth, checkPermission('products.write'), createProduct);
router.put('/:id', checkAuth, checkPermission('products.write'), updateProduct);
router.patch('/:id/adjust-stock', checkAuth, checkPermission('products.write'), adjustStock);
router.delete('/:id', checkAuth, checkPermission('products.write'), deleteProduct);

export default router;
