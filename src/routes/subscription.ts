import { Router } from 'express';
import { SubscriptionController } from '../controllers/subscriptionController';
import { checkAuth, checkRole } from '../middlewares/authMiddleware';

const router = Router();

// Get current subscription status
router.get('/status', checkAuth, SubscriptionController.getStatus);

// Get real-time usage metrics and limits
router.get('/usage', checkAuth, SubscriptionController.getUsage as any);

// Initiate a payment (Owner only)
router.post('/pay', checkAuth, checkRole(['OWNER']), SubscriptionController.initiatePayment as any);

// Change plan directly (Owner only)
router.post('/change-plan', checkAuth, checkRole(['OWNER']), SubscriptionController.changePlan as any);

// Verify a pending payment (Owner only)
router.get('/verify/:id', checkAuth, checkRole(['OWNER']), SubscriptionController.verifyStatus as any);

export default router;
