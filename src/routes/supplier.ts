import { Router } from 'express';
import { SupplierController } from '../controllers/supplierController';
import { checkAuth, checkPermission } from '../middlewares/authMiddleware';

const router = Router();

router.get('/', checkAuth, SupplierController.getSuppliers);
router.post('/', checkAuth, checkPermission('suppliers.write'), SupplierController.createSupplier);
router.put('/:id', checkAuth, checkPermission('suppliers.write'), SupplierController.updateSupplier);
router.delete('/:id', checkAuth, checkPermission('suppliers.write'), SupplierController.deleteSupplier);

export default router;
