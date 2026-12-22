import { Router } from 'express';
import { NotificationController } from '../controllers/notificationController';
import { checkAuth } from '../middlewares/authMiddleware';

const router = Router();

router.use(checkAuth);
router.get('/', NotificationController.list);
router.patch('/:id/read', NotificationController.markRead);
router.patch('/read-all', NotificationController.markAllRead);
router.delete('/:id', NotificationController.remove);

export default router;
