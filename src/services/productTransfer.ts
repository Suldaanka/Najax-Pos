import { Prisma } from '@prisma/client';
import Decimal from 'decimal.js';
import { quantityToBase, resolveProductUnit, validateQuantity } from '@najax/shared/unit-policy';
import { assertBranch, assertProductBranch } from './unitScope';
import { applyStockMovement } from './stockMovement';

export async function createTransfer(tx: Prisma.TransactionClient, user: any, body: any) {
    await assertBranch(tx, user, body.fromBranchId);
    if (body.fromBranchId === body.toBranchId || !await tx.branch.findFirst({ where: { id: body.toBranchId, businessId: user.activeBusinessId } })) throw new Error('Choose a different destination branch in this business');
    if (!Array.isArray(body.items) || !body.items.length) throw new Error('Select transfer items');
    const lines = [];
    for (const line of body.items) {
        const product = await tx.product.findUnique({ where: { id: line.productId }, include: { units: true } });
        assertProductBranch(product, user.activeBusinessId, body.fromBranchId);
        const unit = resolveProductUnit(product!, line.productUnitId || line.unitName);
        lines.push({ productId: product!.id, productUnitId: unit.id, unitName: unit.name, quantity: String(line.quantity), baseQty: quantityToBase(product!, line.quantity, unit.id).toString(), unitMultiplier: String(unit.baseUnitQty), quantityKind: unit.quantityKind || 'COUNT', baseUnitName: product!.baseUnit });
    }
    return tx.stockTransfer.create({ data: { businessId: user.activeBusinessId, fromBranchId: body.fromBranchId, toBranchId: body.toBranchId, requestedById: user.id, note: body.note, status: 'PENDING', items: { create: lines } }, include: { items: true } });
}

export async function completeTransfer(tx: Prisma.TransactionClient, user: any, id: string) {
    await tx.$queryRaw`SELECT id FROM "StockTransfer" WHERE id = ${id} FOR UPDATE`;
    const transfer = await tx.stockTransfer.findFirst({ where: { id, businessId: user.activeBusinessId }, include: { items: true } });
    if (!transfer || !['PENDING', 'APPROVED', 'IN_TRANSIT'].includes(transfer.status)) throw new Error('Transfer cannot be completed');
    await assertBranch(tx, user, transfer.fromBranchId);
    if (!await tx.branch.findFirst({ where: { id: transfer.toBranchId, businessId: user.activeBusinessId } })) throw new Error('Invalid destination branch');
    const ids = [...new Set(transfer.items.map(i => i.productId))].sort();
    await tx.$queryRaw(Prisma.sql`SELECT id FROM "Product" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`);
    for (const item of transfer.items) {
        const source = await tx.product.findUniqueOrThrow({ where: { id: item.productId }, include: { units: true } });
        assertProductBranch(source, user.activeBusinessId, transfer.fromBranchId);
        if (source.unitConfigIssue || !item.baseUnitName || item.baseUnitName !== source.baseUnit) throw new Error('Review the source unit configuration and recreate this transfer');
        validateQuantity(item.quantity, { name: item.unitName, quantityKind: item.quantityKind || 'COUNT' });
        const factor = new Decimal(item.unitMultiplier ?? new Decimal(item.baseQty).div(item.quantity));
        const baseQty = new Decimal(item.quantity).times(factor);
        let target = await tx.product.findFirst({
            where: {
                businessId: user.activeBusinessId,
                branchId: transfer.toBranchId,
                OR: [
                    { sourceProductId: source.id },
                    ...(source.sourceProductId
                        ? [{ id: source.sourceProductId }, { sourceProductId: source.sourceProductId }]
                        : []),
                ],
            },
            include: { units: true },
        });
        if (!target) target = await tx.product.create({ data: {
            businessId: source.businessId, branchId: transfer.toBranchId, sourceProductId: source.id, sourceBranchId: source.branchId,
            name: source.name, categoryId: source.categoryId, brandId: source.brandId,
            measurementKind: source.measurementKind, baseUnit: source.baseUnit,
            purchaseUnitName: source.purchaseUnitName, purchaseUnitQuantity: source.purchaseUnitQuantity,
            unitId: source.unitId,
            costPrice: source.costPrice, sellingPrice: source.sellingPrice, imageUrl: source.imageUrl, stockQuantity: 0,
            units: { create: source.units.map(({ id, productId, barcode, ...u }) => ({ ...u, barcode: null })) },
        }, include: { units: true } });
        if (target.unitConfigIssue || target.baseUnit !== source.baseUnit || target.units.find(u => u.isBaseUnit)?.quantityKind !== source.units.find(u => u.isBaseUnit)?.quantityKind) throw new Error('Destination base unit does not match the source; review configuration');
        const metadata = { selectedQuantity: item.quantity, unitMultiplier: factor, unitName: item.unitName, quantityKind: item.quantityKind || 'COUNT', baseUnitName: item.baseUnitName };
        await applyStockMovement(tx, { ...metadata, businessId: source.businessId, branchId: transfer.fromBranchId, productId: source.id, quantity: baseQty.negated(), type: 'TRANSFER', reference: transfer.id, note: 'Transfer out' });
        await applyStockMovement(tx, { ...metadata, businessId: source.businessId, branchId: transfer.toBranchId, productId: target.id, quantity: baseQty, type: 'TRANSFER', reference: transfer.id, note: 'Transfer in' });
    }
    return tx.stockTransfer.update({ where: { id }, data: { status: 'COMPLETED', completedById: user.id, completedAt: new Date() }, include: { items: true } });
}
