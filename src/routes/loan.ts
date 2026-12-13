import { Router } from 'express';
import { LoanController } from '../controllers/loanController';
import { checkAuth, checkPermission } from '../middlewares/authMiddleware';

const router = Router();

router.use(checkAuth);

router.post('/', checkPermission('loans.write'), LoanController.createLoan);
router.get('/', LoanController.getLoans);
router.post('/:id/payments', checkPermission('loans.write'), LoanController.recordPayment);
router.put('/:id/status', checkPermission('loans.write'), LoanController.updateStatus);
router.delete('/:id', checkPermission('loans.write'), LoanController.deleteLoan);

export default router;
