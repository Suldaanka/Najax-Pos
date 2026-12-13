import { prisma } from '../lib/prisma';
import Decimal from 'decimal.js';
import { quantityToBase, resolveProductUnit, validateQuantity, formatStockBreakdown, looseUnit, toBaseQuantity, purchaseUnitRow, ProductPolicy } from '@najax/shared/unit-policy';
export type ProductForConversion = ProductPolicy & { id: string; businessId?: string; branchId?: string | null; baseUnit?: string | null };
// A line may name one of the product's own selling units, or a loose amount
// typed at the till — 1.5 kg of sugar, 750 ml of oil.
export function resolveSaleUnit(product: ProductForConversion, key?: string | null) {
    try {
        return resolveProductUnit(product, key);
    } catch (error) {
        try {
            return looseUnit(product, String(key || ''));
        } catch {
            throw error;
        }
    }
}
export function toBaseUnit(product: ProductForConversion, quantity: number | string, unitName?: string | null): number { return quantityToBase(product, quantity, unitName).toNumber(); }
export const addBaseQty = toBaseUnit;
export function fromBaseUnit(product: ProductForConversion, quantity: number | string, unitName?: string | null): number { return new Decimal(quantity).div(resolveProductUnit(product, unitName).baseUnitQty).toNumber(); }
export function findUnit(product: ProductForConversion, unitName?: string | null) { return resolveProductUnit(product, unitName); }
// The unit stock is received in — a sack of 50 kg — is not a selling unit,
// but goods can be received in it.
export function findReceivingUnit(product: ProductForConversion, key?: string | null) {
    try {
        return resolveProductUnit(product, key);
    } catch (error) {
        const purchase = purchaseUnitRow(product as any);
        const requested = String(key || '').trim().toLowerCase();
        if (purchase && (requested === purchase.name.toLowerCase() || requested === String(purchase.abbreviation || '').toLowerCase())) return purchase;
        throw error;
    }
}
// Stock reads the way a shopkeeper says it: "2 sacks + 14.5 kg".
export function formatBaseStock(product: ProductForConversion, baseQty: number | string): string {
    return formatStockBreakdown(product as any, baseQty);
}
export function convertPurchaseLine(input: { product: ProductForConversion; quantity: number | string; unit?: any; unitName?: string | null; costPerUnit: number | string }) {
    const unit = input.unit || resolveProductUnit(input.product, input.unitName);
    const baseQty = toBaseQuantity(input.product, unit, input.quantity);
    const cost = new Decimal(input.costPerUnit);
    if (!cost.isFinite() || cost.lt(0)) throw new Error('Purchase cost must be zero or positive');
    return { baseQty: baseQty.toString(), unitPricePerBaseUnit: cost.div(unit.baseUnitQty).toString(), unitPrice: cost.toString() };
}
export async function loadProductsForConversion(productIds: string[], tx: any = prisma): Promise<Map<string, any>> {
    if (!productIds.length) return new Map();
    const rows = await tx.product.findMany({ where: { id: { in: productIds } }, include: { units: true } });
    return new Map(rows.map((row: any) => [row.id, row]));
}
