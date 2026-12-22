import { Router } from 'express';
import { StockTransferController } from '../controllers/stockTransferController';
import { checkAuth, checkPermission, checkRole } from '../middlewares/authMiddleware';

const router = Router();

router.use(checkAuth);
router.get('/', StockTransferController.list);
router.post('/', checkPermission('stockTransfers.create'), StockTransferController.create);
router.post('/:id/approve', checkPermission('stockTransfers.approve'), StockTransferController.approve);
router.post('/:id/complete', checkPermission('stockTransfers.approve'), StockTransferController.complete);
router.post('/:id/cancel', checkPermission('stockTransfers.approve'), StockTransferController.cancel);
router.delete('/:id', checkRole(['OWNER']), StockTransferController.remove);

export default router;
