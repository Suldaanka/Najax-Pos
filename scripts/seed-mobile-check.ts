/**
 * Seeds the throwaway `mobilecheck+*@example.com` workspace created by
 * shot-mobile.cjs so the phone screenshots render real records instead of
 * empty states.
 *
 * Writes go through Prisma rather than the REST API because a brand-new
 * business sits on the FREE plan, and the API deliberately rejects server-side
 * writes for those (`LOCAL_STORAGE_REQUIRED`). Going direct also lets us put
 * the business on a paid plan so the app renders its cloud path.
 *
 * Safe to re-run: every insert is keyed and cleared first.
 */

import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

const EMAIL_PREFIX = "mobilecheck+";

async function main() {
    const user = await prisma.user.findFirst({
        where: { email: { startsWith: EMAIL_PREFIX } },
        orderBy: { createdAt: "desc" },
        include: { businesses: { include: { business: true } } },
    });

    if (!user) {
        console.error("No mobilecheck+ user found — run shot-mobile.cjs first.");
        process.exit(1);
    }

    let membership = user.businesses[0];
    let businessId: string | undefined = membership?.businessId;

    // The account is created by the auth API, which does not provision a
    // workspace. Create one here (plus the OWNER membership) if needed.
    if (!businessId) {
        const created = await prisma.business.create({
            data: {
                name: "Sabar Mobile Mart",
                type: "SHOP",
                address: "Hargeisa, Somaliland",
                phone: "+252 63 000 0000",
            },
        });
        await prisma.businessMember.create({
            data: {
                userId: user.id,
                businessId: created.id,
                role: "OWNER",
                status: "ACTIVE",
            },
        });
        await prisma.user.update({
            where: { id: user.id },
            data: { activeBusinessId: created.id },
        });
        businessId = created.id;
        console.log(`[seed] created business + OWNER membership`);
    }

    const business = await prisma.business.update({
        where: { id: businessId },
        data: {
            name: "Sabar Mobile Mart",
            type: "SHOP",
            address: "Hargeisa, Somaliland",
            phone: "+252 63 000 0000",
            subscriptionStatus: "ACTIVE",
            subscriptionExpiry: new Date(Date.now() + 60 * 24 * 3600 * 1000),
        },
    });
    console.log(`[seed] business ${business.id} (${business.name})`);

    // Paid plan => storageMode CLOUD, so pages fetch from the server.
    await prisma.subscription.deleteMany({ where: { businessId } });
    await prisma.subscription.create({
        data: {
            businessId,
            plan: "PREMIUM",
            status: "ACTIVE",
            amount: 49,
            startDate: new Date(),
            endDate: new Date(Date.now() + 60 * 24 * 3600 * 1000),
        },
    });
    console.log("[seed] subscription PREMIUM/ACTIVE");

    let branch = await prisma.branch.findFirst({ where: { businessId } });
    if (!branch) {
        branch = await prisma.branch.create({
            data: { businessId, name: "Main Branch", code: "MAIN", isMain: true },
        });
    }
    await prisma.branch.update({ where: { id: branch.id }, data: { isMain: true } });
    // Pin the owner to the main branch so branch-scoped queries resolve.
    await prisma.businessMember.updateMany({
        where: { userId: user.id, businessId },
        data: { branchId: branch.id },
    });
    const branchId = branch.id;
    console.log(`[seed] branch ${branchId}`);

    // ---- Reset seeded collections ------------------------------------------
    await prisma.expense.deleteMany({ where: { businessId } });
    await prisma.customer.deleteMany({ where: { businessId } });
    await prisma.inventoryLevel.deleteMany({ where: { product: { businessId } } });
    await prisma.product.deleteMany({ where: { businessId } });
    await prisma.category.deleteMany({ where: { businessId } });

    // ---- Categories ---------------------------------------------------------
    const mkCategory = (name: string) =>
        prisma.category.create({ data: { businessId, name } });

    const [drinks, snacks, household] = await Promise.all([
        mkCategory("Drinks"),
        mkCategory("Snacks"),
        mkCategory("Household"),
    ]);

    // ---- Products -----------------------------------------------------------
    const PRODUCTS: Array<{
        name: string; categoryId: string; barcode: string;
        price: number; stock: number;
    }> = [
        { name: "Lipton Tea 25s", categoryId: drinks.id, barcode: "LT-0025", price: 1.25, stock: 140 },
        { name: "Coca-Cola 500ml", categoryId: drinks.id, barcode: "CC-0500", price: 0.75, stock: 320 },
        { name: "Water Bottle 1.5L", categoryId: drinks.id, barcode: "WB-1500", price: 0.6, stock: 88 },
        { name: "Nexus Cables 2m", categoryId: snacks.id, barcode: "NX-2M", price: 4.5, stock: 26 },
        { name: "Chocolates Gift Box", categoryId: snacks.id, barcode: "CH-BOX", price: 6.0, stock: 9 },
        { name: "Samosa (per kg)", categoryId: snacks.id, barcode: "SM-KG", price: 3.0, stock: 0 },
        { name: "Dish Soap 1L", categoryId: household.id, barcode: "DS-1L", price: 2.2, stock: 54 },
        { name: "Toothpaste 100ml", categoryId: household.id, barcode: "TP-100", price: 3.4, stock: 3 },
    ];

    for (const p of PRODUCTS) {
        const created = await prisma.product.create({
            data: {
                businessId,
                branchId,
                name: p.name,
                categoryId: p.categoryId,
                barcode: p.barcode,
                costPrice: p.price * 0.7,
                sellingPrice: p.price,
                stockQuantity: p.stock,
                lowStockThreshold: 10,
                unit: "pcs",
            },
        });
        await prisma.inventoryLevel.create({
            data: {
                productId: created.id,
                branchId,
                stockQuantity: p.stock,
            },
        });
    }
    console.log(`[seed] ${PRODUCTS.length} products`);

    // ---- Customers ----------------------------------------------------------
    const CUSTOMERS: Array<[string, string, number]> = [
        ["Amina Warsame", "+252 63 111 2223", 120],
        ["Khadar Ali", "+252 63 444 5556", 40],
        ["Fatuma Osman", "+252 63 777 8889", 0],
        ["Mohamed Abdi", "+252 63 222 3344", 75],
    ];
    for (const [name, phone, points] of CUSTOMERS) {
        await prisma.customer.create({
            data: { businessId, branchId, name, phone, loyaltyPoints: points },
        });
    }
    console.log(`[seed] ${CUSTOMERS.length} customers`);

    // ---- Expenses -----------------------------------------------------------
    const EXPENSES: Array<[string, number, string]> = [
        ["Shop rent — October", 180, "RENT"],
        ["Diesel for generator", 45, "UTILITIES"],
        ["Packaging bags", 12.5, "SUPPLIES"],
    ];
    for (const [description, amount, category] of EXPENSES) {
        await prisma.expense.create({
            data: {
                businessId,
                branchId,
                userId: user.id,
                description,
                amount,
                category,
                currency: "USD",
            },
        });
    }
    console.log(`[seed] ${EXPENSES.length} expenses`);

    console.log("\nSEED_COMPLETE");
}

main()
    .catch((e) => {
        console.error("SEED FAILED", e);
        process.exit(1);
    })
    .finally(async () => {
        await prisma.$disconnect();
    });