import { Router } from 'express';
import { SaleController } from '../controllers/saleController';
import { checkAuth, checkPermission } from '../middlewares/authMiddleware';

const router = Router();

router.use(checkAuth);

router.post('/', SaleController.createSale);
router.get('/', SaleController.getSales);
router.get('/:id', SaleController.getSaleById);
router.delete('/:id', checkPermission('sales.delete'), SaleController.deleteSale);

export default router;
