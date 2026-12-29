import { Router } from 'express';
import { CentralStoreController } from '../controllers/centralStoreController';
import { checkAuth, checkPermission } from '../middlewares/authMiddleware';

const router = Router();

router.use(checkAuth);

// 1. Central Store Dashboard & Settings
router.get('/dashboard', checkPermission('centralStore.read'), CentralStoreController.getDashboard);
router.put('/settings', checkPermission('centralStore.users'), CentralStoreController.updateSettings);

// 2. Store Inventory & Movements
router.get('/inventory', checkPermission('centralStore.read'), CentralStoreController.listInventory);
router.get('/movements', checkPermission('centralStore.read'), CentralStoreController.listMovements);

// 3 & 4. Stock Receiving & Purchase Receiving Integration
router.post('/receive', checkPermission('centralStore.receive'), CentralStoreController.receiveStock);
router.get('/purchases-pending', checkPermission('centralStore.receive'), CentralStoreController.listPendingPurchases);

// 10. Stock Adjustments
router.post('/adjustments', checkPermission('centralStore.adjust'), CentralStoreController.adjustStock);

// 5 & 6. Branch Stock Requests & Request Approvals
router.get('/requests', checkPermission('centralStore.read'), CentralStoreController.listRequests);
router.post('/requests', checkPermission('centralStore.request'), CentralStoreController.createRequest);
router.post('/requests/:id/review', checkPermission('centralStore.approve'), CentralStoreController.reviewRequest);

// 7, 8, 9, 11. Stock Transfers, Dispatch Management, Branch Goods Receiving & Transfer History
router.get('/transfers', checkPermission('centralStore.read'), CentralStoreController.listTransfers);
router.post('/transfers/:id/dispatch', checkPermission('centralStore.dispatch'), CentralStoreController.dispatch);
router.post('/transfers/:id/receive', checkPermission('centralStore.receiveBranch'), CentralStoreController.receiveAtBranch);

// 12. Store Reports
router.get('/reports', checkPermission('centralStore.reports'), CentralStoreController.getReports);

// 13. Store Manager & Storekeeper Management
router.get('/users', checkPermission('centralStore.users'), CentralStoreController.listUsers);
router.post('/users', checkPermission('centralStore.users'), CentralStoreController.upsertUser);
router.delete('/users/:id', checkPermission('centralStore.users'), CentralStoreController.removeUser);

export default router;
