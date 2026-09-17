import { Router } from 'express';
import { StockTransferController } from '../controllers/stockTransferController';
import { checkAuth, checkRole } from '../middlewares/authMiddleware';

const router = Router();

router.use(checkAuth);
router.get('/', StockTransferController.list);
router.post('/', checkRole(['OWNER', 'STAFF']), StockTransferController.create);
router.post('/:id/approve', checkRole(['OWNER']), StockTransferController.approve);
router.post('/:id/complete', checkRole(['OWNER']), StockTransferController.complete);
router.post('/:id/cancel', checkRole(['OWNER']), StockTransferController.cancel);

export default router;
