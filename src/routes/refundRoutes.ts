import { Router } from 'express';
import { RefundController } from '../controllers/refundController';
import { checkAuth, checkPermission, checkRole } from '../middlewares/authMiddleware';

const router = Router();

router.post('/', checkAuth, checkPermission('refunds.write'), RefundController.processRefund);
router.get('/', checkAuth, RefundController.getRefunds);
router.delete('/:id', checkAuth, checkRole(['OWNER']), RefundController.deleteRefund);

export default router;
