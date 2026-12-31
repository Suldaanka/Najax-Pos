import test from 'node:test';
import assert from 'node:assert/strict';
import Decimal from 'decimal.js';
import { buildCostChangeSummary, computeWeightedAverageCost } from './costing';

test('weighted average cost: 2 cartons @ $8 + 3 cartons @ $8.50 = $8.30 per carton', () => {
  // 24 pieces per carton:
  // 2 cartons = 48 pcs @ ($8 / 24) per piece
  // 3 cartons = 72 pcs @ ($8.50 / 24) per piece
  const pcsPerCarton = new Decimal(24);
  const currentCostPerBase = new Decimal(8).div(pcsPerCarton);
  const incomingCostPerBase = new Decimal('8.50').div(pcsPerCarton);

  const nextCostPerBase = computeWeightedAverageCost(48, currentCostPerBase, 72, incomingCostPerBase);
  const nextCartonCost = nextCostPerBase.times(pcsPerCarton).toDecimalPlaces(2);

  assert.equal(nextCartonCost.toFixed(2), '8.30');
});

test('weighted average cost uses new cost directly when current stock is zero or negative', () => {
  const fromZero = computeWeightedAverageCost(0, '8.00', 10, '8.50');
  assert.equal(fromZero.toFixed(2), '8.50');

  const fromNegative = computeWeightedAverageCost(-5, '8.00', 10, '9.25');
  assert.equal(fromNegative.toFixed(2), '9.25');
});

test('buildCostChangeSummary reports margin and warns when selling price is below new cost', () => {
  const normal = buildCostChangeSummary({
    productId: 'p1',
    productName: 'Water',
    unitName: 'Carton',
    unitMultiplier: 24,
    previousCostPerBase: new Decimal(8).div(24),
    newCostPerBase: new Decimal('8.30').div(24),
    currentUnitSellingPrice: '10.00',
  });
  assert.ok(normal);
  assert.equal(normal.previousUnitCost, '8.00');
  assert.equal(normal.newUnitCost, '8.30');
  assert.equal(normal.currentSellingPrice, '10.00');
  assert.equal(normal.newMarginPercent, '17.0');
  assert.equal(normal.belowCost, false);

  const below = buildCostChangeSummary({
    productId: 'p1',
    productName: 'Water',
    unitName: 'Carton',
    unitMultiplier: 24,
    previousCostPerBase: new Decimal(8).div(24),
    newCostPerBase: new Decimal('11.00').div(24),
    currentUnitSellingPrice: '10.00',
  });
  assert.ok(below);
  assert.equal(below.belowCost, true);

  const unchanged = buildCostChangeSummary({
    productId: 'p1',
    productName: 'Water',
    unitName: 'Carton',
    unitMultiplier: 1,
    previousCostPerBase: '8.00',
    newCostPerBase: '8.00',
    currentUnitSellingPrice: '10.00',
  });
  assert.equal(unchanged, null);
});
