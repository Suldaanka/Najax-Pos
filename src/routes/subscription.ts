import { Router } from 'express';
import { SubscriptionController } from '../controllers/subscriptionController';
import { checkAuth, checkPermission } from '../middlewares/authMiddleware';

const router = Router();

// Get current subscription status
router.get('/status', checkAuth, SubscriptionController.getStatus);

// Get real-time usage metrics and limits
router.get('/usage', checkAuth, SubscriptionController.getUsage as any);

// The payment that was started but never confirmed
router.get('/pending', checkAuth, SubscriptionController.getPending as any);

// Initiate a payment (Owner only)
router.post('/pay', checkAuth, checkPermission('subscription.manage'), SubscriptionController.initiatePayment as any);

// Change plan directly (Owner only)
router.post('/change-plan', checkAuth, checkPermission('subscription.manage'), SubscriptionController.changePlan as any);

// Verify a pending payment (Owner only)
router.get('/verify/:id', checkAuth, checkPermission('subscription.manage'), SubscriptionController.verifyStatus as any);

export default router;
