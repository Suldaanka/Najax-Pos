import { Router } from 'express';
import { updateUserRole } from '../controllers/roleController';
import { checkAuth, checkPermission } from '../middlewares/authMiddleware';

const router = Router();

// Update role of a user within a business. Only OWNER can perform.
router.put('/:userId', checkAuth, checkPermission('staff.manage'), updateUserRole);

export default router;
