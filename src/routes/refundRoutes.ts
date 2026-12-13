import { Router } from 'express';
import { RefundController } from '../controllers/refundController';
import { checkAuth, checkPermission } from '../middlewares/authMiddleware';

const router = Router();

router.post('/', checkAuth, checkPermission('refunds.write'), RefundController.processRefund);
router.get('/', checkAuth, RefundController.getRefunds);

export default router;
