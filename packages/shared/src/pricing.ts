// Single source of truth for product pricing math.
// Replaces duplicates in web cart-context.tsx and mobile cart-store.ts.

import type { Product, ProductUnit } from './types';

function toNum(value: unknown): number {
  if (value === null || value === undefined || value === '') return 0;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

import { configuredPrice, quantityToBase, resolveProductUnit, productUnitLabel } from '../unit-policy';
import Decimal from 'decimal.js';
export function calculateAppliedPrice(product: Pick<Product, 'sellingPrice' | 'wholesalePrice' | 'minWholesaleQty'>, quantity: number, unit?: Partial<ProductUnit> | null): number {
  return configuredPrice(unit as any).toNumber();
}
export function cartTotal(items: Array<{price?: number | string; appliedPrice?: number; quantity: number | string}>, discount = 0): number {
  return items.reduce((sum, item) => sum.plus(new Decimal(item.price ?? item.appliedPrice ?? 0).times(item.quantity)), new Decimal(0)).times(new Decimal(1).minus(new Decimal(discount).div(100))).toDecimalPlaces(2).toNumber();
}
const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: '$',
  SOS: 'SOS',
  EUR: '€',
  KES: 'KSh',
};

/**
 * Format money for display. Always shows a numeric value (never blank for 0).
 * Format: "$24.00" / "SOS 24.00" — always two decimals.
 */
export function formatMoney(value: unknown, currency: string = 'USD'): string {
  const n = toNum(value);
  const symbol = CURRENCY_SYMBOLS[currency?.toUpperCase()] ?? (currency ? `${currency} ` : '$');
  const formatted = n.toFixed(2);
  if (symbol.length <= 2 && /^[A-Z]{2,3}$/.test(symbol)) {
    // ISO currency code: "USD 24.00" (USD/SOS-style code goes before number)
    return `${symbol} ${formatted}`;
  }
  return `${symbol}${formatted}`;
}

/**
 * Human label for a unit. "Carton (24 Pieces)" etc.
 */
export function unitLabel(unit?: Pick<ProductUnit, 'name' | 'abbreviation' | 'baseUnitQty' | 'isBaseUnit'> | null, base?: ProductUnit): string {
  if (!unit) return 'unit';
  const qty = toNum(unit.baseUnitQty);
  if (unit.isBaseUnit || qty === 1) return unit.name;
  return productUnitLabel(unit, base);
}

/**
 * Mirror of backend convertPurchaseLine.
 * Converts a POS sale line to (baseQty, pricePerBaseUnit).
 * Web uses this for client-side preview; backend reconciles on POST.
 */
export function convertSaleLine(input: {
  product: Pick<Product, 'units' | 'sellingPrice'>;
  quantity: number | string;
  unitName?: string | null;
  price: number | string;
}): { baseQty: number; pricePerBaseUnit: number; unitPrice: number } {
  const unit = resolveProductUnit(input.product, input.unitName);
  return { baseQty: quantityToBase(input.product, input.quantity, unit.id || unit.name).toNumber(), pricePerBaseUnit: new Decimal(input.price).div(unit.baseUnitQty).toNumber(), unitPrice: Number(input.price) };
}
