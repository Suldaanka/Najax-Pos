import { prisma } from '../src/lib/prisma';

async function main() {
    console.log('Starting full database wipe for fresh tables...');

    // Delete child records first to respect foreign key constraints
    console.log('Deleting refund items & refunds...');
    await prisma.refundItem.deleteMany({});
    await prisma.refund.deleteMany({});

    console.log('Deleting held carts...');
    await prisma.heldCartItem.deleteMany({});
    await prisma.heldCart.deleteMany({});

    console.log('Deleting stock transfers...');
    await prisma.stockTransferItem.deleteMany({});
    await prisma.stockTransfer.deleteMany({});

    console.log('Deleting stock logs...');
    await prisma.stockLog.deleteMany({});

    console.log('Deleting sales and loans...');
    await prisma.loanItem.deleteMany({});
    await prisma.loan.deleteMany({});
    await prisma.saleItem.deleteMany({});
    await prisma.sale.deleteMany({});

    console.log('Deleting purchases...');
    await prisma.purchaseItem.deleteMany({});
    await prisma.purchase.deleteMany({});

    console.log('Deleting inventory levels...');
    await prisma.inventoryLevel.deleteMany({});

    console.log('Deleting product images & product units...');
    await prisma.productImage.deleteMany({});
    await prisma.productUnit.deleteMany({});

    console.log('Deleting products...');
    await prisma.product.deleteMany({});

    console.log('Deleting units, brands, categories...');
    await prisma.unit.deleteMany({});
    await prisma.brand.deleteMany({});
    await prisma.category.deleteMany({});

    console.log('Deleting expenses and categories...');
    await prisma.expense.deleteMany({});
    await prisma.expenseCategory.deleteMany({});
    await prisma.recurringExpense.deleteMany({});

    console.log('Deleting customers, suppliers, exchange rates...');
    await prisma.customer.deleteMany({});
    await prisma.supplier.deleteMany({});
    await prisma.exchangeRate.deleteMany({});

    console.log('Deleting notifications, audit logs...');
    await prisma.notification.deleteMany({});
    await prisma.auditLog.deleteMany({});

    console.log('Deleting subscriptions and invitations...');
    await prisma.subscription.deleteMany({});
    await prisma.invitation.deleteMany({});

    console.log('Deleting branches...');
    await prisma.branch.deleteMany({});

    console.log('Deleting business memberships...');
    await prisma.businessMember.deleteMany({});

    console.log('Deleting businesses...');
    await prisma.business.deleteMany({});

    console.log('Deleting sessions, verifications, accounts, users...');
    await prisma.session.deleteMany({});
    await prisma.verification.deleteMany({});
    await prisma.account.deleteMany({});
    await prisma.user.deleteMany({});

    console.log('Database wipe completed successfully! All tables are now fresh and empty.');
}

main()
    .catch((e) => {
        console.error('Error wiping database:', e);
        process.exit(1);
    })
    .finally(async () => {
        await prisma.$disconnect();
    });
