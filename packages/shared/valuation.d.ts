import Decimal from 'decimal.js';

export interface ValuationUnit {
  name?: string | null;
  abbreviation?: string | null;
  /** How many base units one of this unit holds. */
  baseUnitQty?: number | string | null;
  /** True for the base unit of the product — a piece, a gram, a millilitre. */
  isBaseUnit?: boolean;
  /** The price of ONE of this unit. A carton at $8 holds 48 pieces. */
  costPrice?: number | string | null;
  sellingPrice?: number | string | null;
  [key: string]: any;
}

export interface ValuationProduct {
  /** The cost per base unit, as the backend keeps it. */
  costPrice?: number | string | null;
  /** The cost of the unit the product is sold in, as the app reads it. */
  cost?: number | string | null;
  /** How many base units one selling unit holds. */
  unitBaseQty?: number | string | null;
  /** Stock on hand, in base units. */
  baseStock?: number | string | null;
  /** Stock on hand, in base units, as the backend keeps it. */
  stockQuantity?: number | string | null;
  /** Stock on hand, in the unit the product is sold in. */
  stock?: number | string | null;
  /** Stock on hand, in the unit stock is received in — cartons, sacks, boxes. */
  purchaseStock?: number | string | null;
  /** The unit stock is received in, e.g. a crate of 24. */
  purchaseUnitName?: string | null;
  /** How many base units one purchase unit holds. */
  purchaseUnitQuantity?: number | string | null;
  baseUnit?: string | null;
  units?: ValuationUnit[] | null;
  [key: string]: any;
}

export interface ValuationLine {
  /** The quantity, in the unit the line is recorded in. */
  quantity?: number | string | null;
  /** The cost of one of that unit. */
  costPrice?: number | string | null;
  /** How many base units one of that unit holds. */
  unitMultiplier?: number | string | null;
  /** The quantity in base units, when the line already carries it. */
  baseQty?: number | string | null;
  [key: string]: any;
}

/** The cost of ONE base unit — a piece, a gram, a millilitre. */
export function baseUnitCost(product: ValuationProduct | null | undefined): Decimal;
/** The stock on hand, in base units. */
export function baseStockQuantity(product: ValuationProduct | null | undefined): Decimal;
/** How many base units one purchase unit holds — a carton of 48 is 48. */
export function purchaseUnitFactor(product: ValuationProduct | null | undefined): Decimal;
/** The name of the unit stock is received in, or null. */
export function purchaseUnitName(product: ValuationProduct | null | undefined): string | null;
/** How many purchase units are on the shelf — five cartons. */
export function stockInPurchaseUnits(product: ValuationProduct | null | undefined): Decimal;
/** What one purchase unit costs — $8 a carton. */
export function costPerPurchaseUnit(product: ValuationProduct | null | undefined): Decimal;
/** What the stock of one product is worth. */
export function productStockValue(product: ValuationProduct | null | undefined): Decimal;
/** What all the stock on the shelf is worth. */
export function stockValue(products: ValuationProduct[] | null | undefined): Decimal;
/** What a purchase line is worth, in its own unit. */
export function purchaseLineValue(line: ValuationLine | null | undefined): Decimal;
/** The cost of one base unit a purchase line brings in. */
export function purchaseLineBaseCost(line: ValuationLine | null | undefined): Decimal;
/** The value of the goods a purchase brings in, counted in base units. */
export function purchaseLineBaseValue(line: ValuationLine | null | undefined): Decimal;
/** Money as a person reads it: "$40.00". */
export function formatStockValue(value: number | string | Decimal | null | undefined, currency?: string): string;
