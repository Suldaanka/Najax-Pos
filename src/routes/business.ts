import { Router } from 'express';
import { BusinessController } from '../controllers/businessController';
import { InvitationController } from '../controllers/invitationController';
import { checkAuth, checkPermission } from '../middlewares/authMiddleware';

const router = Router();

// All business routes require authentication
router.use(checkAuth);

// Business management
router.post('/', BusinessController.createBusiness);
router.get('/', BusinessController.getBusiness);
router.get('/my-businesses', BusinessController.listMemberBusinesses);
router.post('/switch-business', BusinessController.switchBusiness);
router.put('/', checkPermission('business.edit'), BusinessController.updateBusiness);

// User Management
router.get('/users', BusinessController.listUsers);
router.put('/users/:userId/role', checkPermission('staff.manage'), BusinessController.updateUserRole);
router.put('/users/:userId/branch', checkPermission('staff.manage'), BusinessController.updateUserBranch);
router.delete('/users/:userId', checkPermission('staff.manage'), BusinessController.removeUser);

// Staff Invitation System
router.post('/invite', checkPermission('staff.manage'), InvitationController.inviteStaff);
router.post('/invite/accept', InvitationController.acceptInvitation);
router.get('/invitations', checkPermission('staff.manage'), InvitationController.listInvitations);
router.delete('/invite/:id', checkPermission('staff.manage'), InvitationController.revokeInvitation);

export default router;
