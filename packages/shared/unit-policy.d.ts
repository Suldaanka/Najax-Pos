import Decimal from 'decimal.js';
export type QuantityKind = 'COUNT' | 'WEIGHT' | 'VOLUME';
export interface UnitPolicy { id?: string; name: string; abbreviation?: string | null; isBaseUnit?: boolean; baseUnitQty: any; quantityKind?: string | null; sellingPrice?: any; costPrice?: any; conversionQuantity?: any; conversionUnitCode?: string | null; unitCode?: string | null; isPackaging?: boolean; [key: string]: any }
export interface ProductPolicy { name?: string; unitConfigIssue?: string | null; measurementKind?: string | null; purchaseUnitName?: string | null; purchaseUnitQuantity?: any; units: UnitPolicy[]; [key: string]: any }
export class UnitConfigurationError extends Error {}
export function allowsFraction(unit: Pick<UnitPolicy, 'quantityKind'> | null | undefined): boolean;
export function validateQuantity(value: any, unit: Pick<UnitPolicy, 'name' | 'quantityKind'>, options?: { signed?: boolean; allowZero?: boolean }): Decimal;
export function resolveProductUnit(product: ProductPolicy, key?: string | null): UnitPolicy;
/**
 * Resolve the unit goods are RECEIVED in. Like resolveProductUnit, but it
 * also accepts the unit stock arrives in (the shop's own carton or sack),
 * which is not one of the product's selling units.
 */
export function resolveReceivingUnit(product: ProductPolicy, key?: string | null): UnitPolicy;
/**
 * The unit a sale line is sold in: one of the product's own selling units, or
 * a loose amount typed at the till.
 */
export function resolveSaleUnit(product: ProductPolicy, key?: string | null): UnitPolicy;
export function quantityToBase(product: ProductPolicy, value: any, key?: string | null, options?: { signed?: boolean; allowZero?: boolean }): Decimal;
export function configuredPrice(unit: UnitPolicy, field?: 'costPrice' | 'sellingPrice'): Decimal;
/**
 * The price of one of a product's units: its own price when it has one,
 * otherwise the price of the base unit times the conversion.
 */
export function unitSellingPrice(unit: UnitPolicy, base?: UnitPolicy | null): Decimal;
/**
 * The units a cashier may sell a product in — never the smaller measured
 * unit (a gram, a millilitre).
 */
export function sellingUnitOptions(product: ProductPolicy | null | undefined): UnitPolicy[];
/** A loose amount at the till, offered only for the unit the shop counts in. */
export function looseUnitOptions(product: ProductPolicy | null | undefined): Array<{ code: string; label: string }>;
/**
 * Moving a cart line to another selling unit: the same goods, counted the new
 * way. A unit sold in whole numbers gets a whole-number quantity.
 */
export function convertLineToUnit(line: { quantity?: any; baseUnitQty?: any; baseUnit?: UnitPolicy | null }, unit: UnitPolicy): { quantity: number; price: number; baseUnitQty: number; rounded: boolean };
export function saleLine(unit: UnitPolicy, value: any, discount?: any): { price: Decimal; listPrice: Decimal; total: Decimal; discountPercentage: Decimal };
export function productUnitLabel(unit: UnitPolicy, base?: UnitPolicy): string;
export function resolveUnitDrafts(base: UnitPolicy, additional: UnitPolicy[], options?: { kind?: string }): UnitPolicy[];
/**
 * The selling-unit rows a product is saved with, each carrying its OWN price
 * (a kilogram is priced per kilogram). `cost` and `price` are per BASE unit.
 */
export function resolveSellingUnits(kind: string, rows: UnitPolicy[], cost: any, price: any): UnitPolicy[];
export function stockEntryToBase(base: UnitPolicy, tracking: UnitPolicy, quantity: any, cost: any, looseQuantity?: any): {stock:string;costPrice:string};
export function measuredQuantityPresets(unit?: UnitPolicy | null): Array<{label:string;value:number;baseQty?:number}>;
/**
 * What a quick weight button does to a cart line: the unit to sell in and how
 * much of it. A configured unit holding exactly that amount is used.
 */
export function quickSellTarget(product: ProductPolicy | null | undefined, selectedUnit: UnitPolicy | null | undefined, preset: { label?: string; value: number; baseQty?: number } | null | undefined): { unit: UnitPolicy | null | undefined; quantity: number };
/**
 * The unit a product is sold in when the cashier does not pick one: the unit
 * the shop counts stock in — kilogram, litre, piece.
 */
export function defaultSellingUnit(product: ProductPolicy | null | undefined): UnitPolicy | null;
export function formatStockBreakdown(product: ProductPolicy, quantity: any): string;
/**
 * The stock a sale takes off the shelf, in base units, and what is left of
 * it. Two lines of the same product add up.
 */
export function stockAfterSale(lines: Array<{ productId: string; baseQty: any }>, stockByProduct: Record<string, any> | Map<string, any>): Array<{ productId: string; baseQty: Decimal; oldStock: Decimal; stockQuantity: Decimal; sufficient: boolean }>;
/** The measurement kind of a product (COUNT | WEIGHT | VOLUME). */
export function productKind(product?: ProductPolicy | null): QuantityKind;
/** The base unit row of a product for a measurement kind. */
export function baseUnitDraft(kind: string, values?: Partial<UnitPolicy>): UnitPolicy;
/** Derive how many base units one selling unit holds. */
export function resolveSellingUnitSize(kind: string, row: UnitPolicy): { baseUnitQty: string; quantityKind: QuantityKind; isPackaging: boolean } | null;
/** Cost of one base unit. */
export function costPerBaseUnit(unitCost: any, baseQuantity: any): Decimal;
/** Price of one base unit, from a price entered in a larger unit. */
export function pricePerBaseUnit(price: any, unitCode: string, kind: string): Decimal;
/** The measured unit of a kind, for a loose amount typed at the till. */
export function looseUnit(product: ProductPolicy, code: string): UnitPolicy;
/** Convert a quantity in a resolved unit — saved or loose — into base units. */
export function toBaseQuantity(product: ProductPolicy, unit: UnitPolicy, value: any, options?: { signed?: boolean; allowZero?: boolean }): Decimal;
/** The unit stock is received in, as a unit row. */
export function purchaseUnitRow(product: ProductPolicy | null | undefined): UnitPolicy | null;
/**
 * The unit the shop counts stock in — the kilogram of a weight product, the
 * litre of a volume product — as a unit row. Derived for products saved
 * before that unit was part of their setup.
 */
export function stockUnitRow(product: ProductPolicy | null | undefined): UnitPolicy | null;
