import { Router } from 'express';
import { getCustomers, getCustomer, createCustomer, updateCustomer, deleteCustomer } from '../controllers/customerController';
import { checkAuth, checkRole } from '../middlewares/authMiddleware';

const router = Router();

router.use(checkAuth);

router.get('/', getCustomers);
router.get('/:id', getCustomer);
router.post('/', createCustomer);
router.put('/:id', updateCustomer);
router.delete('/:id', checkRole(['OWNER', 'PLATFORM_ADMIN', 'MANAGER', 'INVENTORY_MANAGER', 'BRANCH_MANAGER']), deleteCustomer);

export default router;
