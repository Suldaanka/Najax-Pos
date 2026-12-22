// Inventory valuation — the one rule every screen uses to say what stock is worth.
//
// The rule: the value of the stock on the shelf is the cost of ONE base unit
// multiplied by the stock on hand IN BASE UNITS.
//
//   48 pieces to a carton, 5 cartons bought at $8 a carton
//   cost of one piece      $8 ÷ 48 = $0.1666667
//   pieces on the shelf    5 × 48  = 240
//   value of the stock     240 × $0.1666667 = $40.00
//
// Both sides of that multiplication have to be in base units. Mixing them is
// what made a $40 delivery read as $0.83: five cartons (a purchase unit)
// multiplied by $0.1666667 (a price per piece). The conversion factor was
// applied to the cost and forgotten on the quantity.
//
// The cost is looked for in the product's own unit rows first, because a unit
// row carries the price of THAT unit — a carton priced at $8 for 48 pieces is
// $0.1666667 a piece. Only then are the product's own fields used, which the
// backend keeps per base unit.

const Decimal = require('decimal.js');

/** What the books keep for a price: six decimal places. */
const COST_DECIMALS = 6;
/** What a person reads: two decimal places. */
const MONEY_DECIMALS = 2;

const dec = (value) => new Decimal(value === null || value === undefined || value === '' ? 0 : String(value));
const has = (value) => value !== null && value !== undefined && value !== '';

function unitRows(product) {
  return Array.isArray(product && product.units) ? product.units.filter(Boolean) : [];
}

/**
 * The cost of ONE base unit — a piece, a gram, a millilitre.
 *
 * A carton that holds 48 pieces and costs $8 is $0.1666667 a piece. The
 * conversion is applied once, here, and never again.
 */
function baseUnitCost(product) {
  if (!product) return new Decimal(0);
  const units = unitRows(product);
  const base = units.find((unit) => unit.isBaseUnit);
  // The base unit row carries the price of one base unit.
  if (base && has(base.costPrice)) return dec(base.costPrice).toDecimalPlaces(COST_DECIMALS);
  // The product's own cost is kept per base unit.
  if (has(product.costPrice)) return dec(product.costPrice).toDecimalPlaces(COST_DECIMALS);
  // The app reads the cost of the unit the product is sold in: $8 a carton of
  // 48 pieces is $0.1666667 a piece.
  if (has(product.cost)) {
    const size = dec(product.unitBaseQty ?? 1);
    if (size.gt(0)) return dec(product.cost).div(size).toDecimalPlaces(COST_DECIMALS);
  }
  // A packaging unit knows what it is worth and how much it holds.
  const pack = units
    .filter((unit) => !unit.isBaseUnit && has(unit.costPrice) && dec(unit.baseUnitQty ?? 0).gt(1))
    .sort((a, b) => dec(b.baseUnitQty ?? 0).cmp(dec(a.baseUnitQty ?? 0)))[0];
  if (pack) return dec(pack.costPrice).div(dec(pack.baseUnitQty)).toDecimalPlaces(COST_DECIMALS);
  return new Decimal(0);
}

/**
 * The stock on hand, IN BASE UNITS.
 *
 * The count may be given in base units (baseStock, stockQuantity) or in the
 * unit the product is counted in (stock, purchaseStock). A count of cartons
 * is converted with the carton's size — it is never taken for a count of
 * pieces.
 */
function baseStockQuantity(product) {
  if (!product) return new Decimal(0);
  if (has(product.baseStock)) return dec(product.baseStock);
  if (has(product.stockQuantity)) return dec(product.stockQuantity);
  if (has(product.purchaseStock)) return dec(product.purchaseStock).times(purchaseUnitFactor(product));
  if (has(product.stock)) {
    // `stock` counts the product in the unit it is sold in.
    return dec(product.stock).times(dec(product.unitBaseQty ?? 1));
  }
  return new Decimal(0);
}

/**
 * The unit stock is RECEIVED in — the shop's own carton — and how many base
 * units one of it holds.
 *
 * A product says "48 pieces to a carton" in two places: the unit it is bought
 * in (`purchaseUnitName` and `purchaseUnitQuantity`) and the unit rows it
 * sells in. Whichever is there, the answer is the same.
 */
function purchaseUnitFactor(product) {
  if (!product) return new Decimal(1);
  const quantity = dec(product.purchaseUnitQuantity);
  if (quantity.gt(1)) return quantity;
  const units = unitRows(product);
  const named = unitByName(product, units);
  if (named && dec(named.baseUnitQty ?? 0).gt(1)) return dec(named.baseUnitQty);
  // The largest packaging unit the product has is how it is counted.
  const pack = units
    .filter((unit) => !unit.isBaseUnit && dec(unit.baseUnitQty ?? 0).gt(1))
    .sort((a, b) => dec(b.baseUnitQty ?? 0).cmp(dec(a.baseUnitQty ?? 0)))[0];
  return pack ? dec(pack.baseUnitQty) : new Decimal(1);
}

/** The unit row a product names as the one it is received in. */
function unitByName(product, units) {
  const name = String((product && product.purchaseUnitName) ?? '').trim().toLowerCase();
  if (!name) return null;
  return units.find((unit) => String(unit.name ?? '').trim().toLowerCase() === name
    || String(unit.abbreviation ?? '').trim().toLowerCase() === name) || null;
}

/**
 * The name of the unit stock is received in, or null when the product is
 * counted in its base unit alone.
 */
function purchaseUnitName(product) {
  const name = String((product && product.purchaseUnitName) ?? '').trim();
  if (name) return name;
  const factor = purchaseUnitFactor(product);
  if (factor.lte(1)) return null;
  const pack = unitRows(product)
    .filter((unit) => !unit.isBaseUnit && dec(unit.baseUnitQty ?? 0).eq(factor))
    .sort((a, b) => dec(b.baseUnitQty ?? 0).cmp(dec(a.baseUnitQty ?? 0)))[0];
  return pack ? pack.name ?? null : null;
}

/**
 * How many purchase units are on the shelf: five cartons of 48 pieces.
 */
function stockInPurchaseUnits(product) {
  const factor = purchaseUnitFactor(product);
  if (factor.lte(1)) return baseStockQuantity(product);
  return baseStockQuantity(product).div(factor);
}

/**
 * What one purchase unit costs: $8 a carton.
 */
function costPerPurchaseUnit(product) {
  const factor = purchaseUnitFactor(product);
  const units = unitRows(product);
  const named = unitByName(product, units);
  // A unit row knows its own price: a carton at $8.
  if (named && has(named.costPrice)) return dec(named.costPrice).toDecimalPlaces(COST_DECIMALS);
  return baseUnitCost(product).times(factor).toDecimalPlaces(COST_DECIMALS);
}

/**
 * What the stock of one product is worth, at what the shop paid for it.
 *
 * The stock is counted in the unit it is bought in and priced with the cost
 * of that unit: five cartons at $8 a carton is $40. Both sides are in the
 * same unit, so a carton count is never priced with a price per piece.
 */
function productStockValue(product) {
  return stockInPurchaseUnits(product).times(costPerPurchaseUnit(product));
}

/**
 * What all the stock on the shelf is worth.
 */
function stockValue(products) {
  const rows = Array.isArray(products) ? products : [];
  return rows.reduce((total, product) => total.plus(productStockValue(product)), new Decimal(0));
}

/**
 * What a purchase line is worth: its own quantity in its own unit, at its
 * own cost. Five cartons at $8 a carton is $40.
 */
function purchaseLineValue(line) {
  if (!line) return new Decimal(0);
  return dec(line.quantity).times(dec(line.costPrice));
}

/**
 * The cost of one base unit a purchase line brings in: $8 a carton of 48
 * pieces is $0.1666667 a piece.
 */
function purchaseLineBaseCost(line) {
  if (!line) return new Decimal(0);
  const size = dec(line.unitMultiplier ?? line.baseUnitQty ?? 1);
  if (!size.gt(0)) return new Decimal(0);
  return dec(line.costPrice).div(size).toDecimalPlaces(COST_DECIMALS);
}

/**
 * The value of the goods a purchase brings in, counted in base units.
 */
function purchaseLineBaseValue(line) {
  if (!line) return new Decimal(0);
  const baseQty = has(line.baseQty) ? dec(line.baseQty) : dec(line.quantity).times(dec(line.unitMultiplier ?? 1));
  return baseQty.times(purchaseLineBaseCost(line));
}

/**
 * Money as a person reads it: $40.00
 */
function formatStockValue(value, currency = '$') {
  return `${currency}${dec(value).toDecimalPlaces(MONEY_DECIMALS).toFixed(MONEY_DECIMALS)}`;
}

module.exports = {
  baseUnitCost,
  baseStockQuantity,
  purchaseUnitFactor,
  purchaseUnitName,
  stockInPurchaseUnits,
  costPerPurchaseUnit,
  productStockValue,
  stockValue,
  purchaseLineValue,
  purchaseLineBaseCost,
  purchaseLineBaseValue,
  formatStockValue,
};
