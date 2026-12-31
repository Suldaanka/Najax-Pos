import Decimal from 'decimal.js';

export type CostChangeSummary = {
  productId: string;
  productName: string;
  unitName: string;
  unitMultiplier: string;
  previousCostPerBase: string;
  newCostPerBase: string;
  previousUnitCost: string;
  newUnitCost: string;
  currentSellingPrice: string;
  newMarginPercent: string;
  belowCost: boolean;
};

/**
 * Weighted average cost per base unit using exact Decimal arithmetic:
 *   (currentStock * currentCost + receivedQty * newCost) / (currentStock + receivedQty)
 *
 * When current stock is zero or negative, or received quantity is non-positive,
 * uses the new unit cost directly so negative/empty inventory never distorts
 * the average.
 */
export function computeWeightedAverageCost(
  currentStock: Decimal.Value,
  currentCostPerBase: Decimal.Value,
  receivedQty: Decimal.Value,
  newCostPerBase: Decimal.Value,
): Decimal {
  const prevQty = new Decimal(currentStock || 0);
  const prevCost = new Decimal(currentCostPerBase || 0);
  const addQty = new Decimal(receivedQty || 0);
  const incomingCost = new Decimal(newCostPerBase || 0);

  if (prevQty.lte(0) || addQty.lte(0)) {
    return incomingCost.toDecimalPlaces(6);
  }

  return prevQty
    .times(prevCost)
    .plus(addQty.times(incomingCost))
    .div(prevQty.plus(addQty))
    .toDecimalPlaces(6);
}

/**
 * Builds a cost-change notification payload for the purchase response when a
 * product's weighted-average cost changed. Never mutates selling price.
 */
export function buildCostChangeSummary(args: {
  productId: string;
  productName: string;
  unitName: string;
  unitMultiplier: Decimal.Value;
  previousCostPerBase: Decimal.Value;
  newCostPerBase: Decimal.Value;
  currentUnitSellingPrice: Decimal.Value;
}): CostChangeSummary | null {
  const mult = new Decimal(args.unitMultiplier || 1);
  const prevBase = new Decimal(args.previousCostPerBase || 0);
  const nextBase = new Decimal(args.newCostPerBase || 0);

  const prevUnit = prevBase.times(mult).toDecimalPlaces(2);
  const nextUnit = nextBase.times(mult).toDecimalPlaces(2);
  if (prevUnit.eq(nextUnit) && prevBase.toDecimalPlaces(6).eq(nextBase.toDecimalPlaces(6))) {
    return null;
  }

  const selling = new Decimal(args.currentUnitSellingPrice || 0).toDecimalPlaces(2);
  const marginPct = selling.gt(0)
    ? selling.minus(nextUnit).div(selling).times(100).toDecimalPlaces(1)
    : new Decimal(0);

  return {
    productId: args.productId,
    productName: args.productName,
    unitName: args.unitName,
    unitMultiplier: mult.toString(),
    previousCostPerBase: prevBase.toDecimalPlaces(6).toString(),
    newCostPerBase: nextBase.toDecimalPlaces(6).toString(),
    previousUnitCost: prevUnit.toFixed(2),
    newUnitCost: nextUnit.toFixed(2),
    currentSellingPrice: selling.toFixed(2),
    newMarginPercent: marginPct.toFixed(1),
    belowCost: selling.lt(nextUnit),
  };
}
