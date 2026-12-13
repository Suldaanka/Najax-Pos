import { Router } from 'express';
import { AuditController } from '../controllers/auditController';
import { checkAuth, checkPermission } from '../middlewares/authMiddleware';

const router = Router();

// Only OWNERS can view the audit logs for their business
router.get('/', checkAuth, checkPermission('audit.read'), AuditController.getLogs);

export default router;
