import { Router } from 'express';
import { BranchController } from '../controllers/branchController';
import { checkAuth, checkRole } from '../middlewares/authMiddleware';

const router = Router();

router.use(checkAuth);

// list branches for active business
router.get('/', BranchController.getBranches);

// create new branch (non-main)
router.post('/', checkRole(['OWNER']), BranchController.createBranch);

// list products in the catalog not yet available in this branch — §4, §5
router.get('/:id/available-products', BranchController.availableProducts);

// import products into a branch — spec §1.3, §4
// Owner-only because it changes branch inventory availability.
router.post('/:id/import-products', checkRole(['OWNER']), BranchController.importProducts);

// transfer stock between branches (existing flow, spec §8)
router.post('/transfer', checkRole(['OWNER']), BranchController.transferStock);

// promote a branch to "main"
router.patch('/:id/set-main', checkRole(['OWNER']), BranchController.setMainBranch);

export default router;
