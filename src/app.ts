import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { toNodeHandler } from 'better-auth/node';
import { auth } from './lib/auth';

// Routes
import authRoutes from './routes/auth';
import { AuthController } from './controllers/authController';
import { PasswordResetController } from './controllers/passwordResetController';
import businessRoutes from './routes/business';
import productRoutes from './routes/product';
import staffRoutes from './routes/staff';
import expenseRoutes from './routes/expense';
import recurringExpenseRoutes from './routes/recurringExpenseRoutes';
import customerRoutes from './routes/customer';
import categoryRoutes from './routes/category';
import loanRoutes from './routes/loan';
import saleRoutes from './routes/sale';
import invitationRoutes from './routes/invitation';
import dashboardRoutes from './routes/dashboard';
import inventoryRoutes from './routes/inventory';
import roleRoutes from './routes/role';
import subscriptionRoutes from './routes/subscription';
import auditRoutes from './routes/auditRoutes';
import branchRoutes from './routes/branchRoutes';
import refundRoutes from './routes/refundRoutes';
import supplierRoutes from './routes/supplier';
import expenseCategoryRoutes from './routes/expenseCategoryRoutes';
import heldCartRoutes from './routes/heldCartRoutes';
import stockTransferRoutes from './routes/stockTransferRoutes';
import notificationRoutes from './routes/notificationRoutes';
import unitRoutes from './routes/unitRoutes';
import uploadRoutes from './routes/uploadRoutes';
import offlineRoutes from './routes/offline';
import financialRoutes from './routes/financialRoutes';
import { offlineWrites } from './middlewares/offlineMiddleware';

const app = express();

// Request logging
app.use((req, res, next) => {
    console.log(`${new Date().toISOString()} - ${req.method} ${req.path}`);
    next();
});

// Trust proxy for Railway/Production to handle HTTPS/Cookies correctly
app.set('trust proxy', true);

// CORS must come before Better Auth handler
const allowedOrigins = (process.env.CORS_ORIGINS || process.env.FRONTEND_URL || '')
    .split(',').map((origin) => origin.trim()).filter(Boolean);
app.use(cors({
    origin: (origin, callback) => {
        // Requests without an Origin are native/mobile or same-origin calls.
        // Credentialed browser requests must be from an explicitly configured UI.
        if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
        callback(new Error('Origin is not allowed by CORS'));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Cookie', 'x-session-token', 'x-najax-operation', 'x-najax-business'],
    exposedHeaders: ['Set-Cookie'],
}));

// Better Auth handler MUST be mounted before express.json()
// These custom verification-code endpoints must be parsed and handled first;
// otherwise Better Auth's catch-all consumes them before the custom routes run.
app.post('/api/auth/verify-email/send-code', express.json(), AuthController.sendVerificationCode);
app.post('/api/auth/verify-email/code', express.json(), AuthController.verifyCode);
// These must be registered before Better Auth's /api/auth catch-all.
app.post('/api/auth/password-reset/request', express.json(), PasswordResetController.requestPasswordReset);
app.post('/api/auth/password-reset/verify', express.json(), PasswordResetController.verifyResetToken);
app.post('/api/auth/password-reset/reset', express.json(), PasswordResetController.resetPassword);
app.use('/api/auth', (req, res) => toNodeHandler(auth)(req, res));

app.use(helmet());
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

// Mount Routes
app.use('/api/offline', offlineRoutes);
app.use(offlineWrites);
app.use('/api/finance', financialRoutes);
app.use('/api/units', unitRoutes);
app.use('/api/upload', uploadRoutes);
app.use('/api/business', businessRoutes);
app.use('/api/products', productRoutes);
app.use('/api/staff', staffRoutes);
app.use('/api/expenses', expenseRoutes);
app.use('/api/recurring-expenses', recurringExpenseRoutes);
app.use('/api/customers', customerRoutes);
app.use('/api/categories', categoryRoutes);
app.use('/api/loans', loanRoutes);
app.use('/api/sales', saleRoutes);
app.use('/api/invitations', invitationRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/inventory', inventoryRoutes);
app.use('/api/role', roleRoutes);
app.use('/api/subscriptions', subscriptionRoutes);
app.use('/api/audit-logs', auditRoutes);
app.use('/api/branches', branchRoutes);
app.use('/api/refunds', refundRoutes);
app.use('/api/suppliers', supplierRoutes);
app.use('/api/expense-categories', expenseCategoryRoutes);
app.use('/api/held-carts', heldCartRoutes);
app.use('/api/stock-transfers', stockTransferRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api', authRoutes); // Custom auth routes

// Error handling middleware
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    console.error(`[ERROR] ${new Date().toISOString()} - ${req.method} ${req.path}`);
    console.error(err);
    res.status(err.status || 500).json({
        error: "Internal Server Error",
        message: err.message,
        path: req.path
    });
});

app.get('/health', (req, res) => {
    res.status(200).json({ status: 'OK', timestamp: new Date() });
});

export default app;
