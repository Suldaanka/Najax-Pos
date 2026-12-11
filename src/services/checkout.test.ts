// Cart-level checkout math: the subtotal, the discount, the payable amount,
// and the stock a sale takes. These run against the same shared helpers the
// till and the server use, so a change in one place cannot quietly break the
// other.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import Decimal from 'decimal.js';
import { cartTotal } from '@najax/shared';
import {
  resolveUnitDrafts, resolveSaleUnit, resolveProductUnit, toBaseQuantity,
  configuredPrice, saleLine, baseUnitDraft, defaultSellingUnit, quantityToBase,
  measuredQuantityPresets, quickSellTarget, stockAfterSale,
} from '@najax/shared/unit-policy';

const sokor = () => {
  const units = resolveUnitDrafts(baseUnitDraft('WEIGHT', { costPrice: '1', sellingPrice: '1' }), [], { kind: 'WEIGHT' });
  const product: any = { units, measurementKind: 'WEIGHT', baseUnit: 'g', sellingPrice: '1' };
  const kilo: any = units.find((u: any) => u.name === 'Kilogram');
  return { product, units, kilo };
};

// A cart line as the till keeps it.
const line = (product: any, unit: any, quantity: number, price?: number) => ({
  price: price ?? Number(configuredPrice(unit).toString()),
  quantity,
});

test('the subtotal is the sum of the lines', () => {
  const { kilo } = sokor();
  const cart = [line({}, kilo, 1), line({}, kilo, 0.5)];
  assert.equal(cartTotal(cart), 1500);
});

test('the discount updates the payable amount', () => {
  const { kilo } = sokor();
  const cart = [line({}, kilo, 1), line({}, kilo, 0.5)];
  assert.equal(cartTotal(cart, 10), 1350);
  assert.equal(cartTotal(cart, 0), 1500);
  assert.equal(cartTotal(cart, 100), 0);
});

test('removing an item recalculates the subtotal', () => {
  const { kilo } = sokor();
  const cart = [line({}, kilo, 1), line({}, kilo, 0.5)];
  assert.equal(cartTotal(cart), 1500);
  assert.equal(cartTotal([cart[0]]), 1000);
  assert.equal(cartTotal([]), 0);
});

test('each product is priced on its own', () => {
  const { kilo } = sokor();
  const units = resolveUnitDrafts(baseUnitDraft('COUNT', { costPrice: '0.25', sellingPrice: '0.5' }), [], { kind: 'COUNT' });
  const piece: any = units.find((u: any) => u.isBaseUnit);
  const cart = [line({}, kilo, 1), line({}, piece, 2)];
  assert.equal(cartTotal(cart), 1001);
});

test('switching selling units recalculates the price of the line', () => {
  const { product, kilo } = sokor();
  const gram: any = product.units.find((u: any) => u.isBaseUnit);
  assert.equal(Number(configuredPrice(kilo).toString()), 1000);
  assert.equal(Number(configuredPrice(gram).toString()), 1);
  // The same amount of goods, priced in the unit it is sold in.
  assert.equal(saleLine(kilo, 0.5).total.toString(), '500');
  assert.equal(saleLine(gram, 500).total.toString(), '500');
});

test('updating the quantity recalculates the totals', () => {
  const { kilo } = sokor();
  const cart = [line({}, kilo, 1)];
  assert.equal(cartTotal(cart), 1000);
  cart[0].quantity = 0.5;
  assert.equal(cartTotal(cart), 500);
  cart[0].quantity = 2;
  assert.equal(cartTotal(cart), 2000);
});

test('a quick weight button sells the amount it names', () => {
  const { product, kilo } = sokor();
  const target = quickSellTarget(product, kilo, measuredQuantityPresets(kilo)[1]);
  const cart = [line(product, target.unit!, target.quantity, Number(configuredPrice(target.unit!).toString()))];
  assert.equal(target.quantity, 0.5);
  assert.equal(cartTotal(cart), 500);
});

test('the unit and its conversion survive being held and restored', () => {
  const { product, kilo } = sokor();
  // Held: the line is stored with its unit, its conversion and its price.
  const held = {
    productId: product.id ?? 'sokor',
    productUnitId: kilo.id,
    unitName: kilo.name,
    unitMultiplier: String(kilo.baseUnitQty),
    quantity: 0.5,
    unitPrice: Number(configuredPrice(kilo).toString()),
    baseQty: toBaseQuantity(product, kilo, 0.5).toString(),
  };
  // Restored: the same unit is resolved again and must give the same numbers.
  const unit = resolveSaleUnit(product, held.productUnitId || held.unitName);
  assert.equal(unit.name, kilo.name);
  assert.equal(Number(unit.baseUnitQty), Number(held.unitMultiplier));
  assert.equal(configuredPrice(unit).eq(held.unitPrice), true);
  assert.equal(toBaseQuantity(product, unit, held.quantity).toString(), held.baseQty);
  assert.equal(cartTotal([{ price: held.unitPrice, quantity: held.quantity }]), 500);
});

test('checkout deducts the base quantity, not the selling quantity', () => {
  const { product, kilo } = sokor();
  const baseQty = toBaseQuantity(product, kilo, 0.5).toString();
  assert.equal(baseQty, '500', 'half a kilo is 500 g off the shelf');
  const changes = stockAfterSale([{ productId: 'sokor', baseQty }], { sokor: 49000 });
  assert.equal(changes[0].baseQty.toString(), '500');
  assert.equal(changes[0].stockQuantity.toString(), '48500');
  assert.equal(changes[0].sufficient, true);
});

test('a branch without the stock cannot sell it', () => {
  const changes = stockAfterSale([{ productId: 'sokor', baseQty: '500' }], { sokor: 100 });
  assert.equal(changes[0].sufficient, false);
  assert.equal(changes[0].stockQuantity.toString(), '-400');
});

test('two lines of the same product are added up before the stock is checked', () => {
  const { product, kilo } = sokor();
  const lines = [
    { productId: 'sokor', baseQty: toBaseQuantity(product, kilo, 0.5).toString() },
    { productId: 'sokor', baseQty: toBaseQuantity(product, kilo, 0.5).toString() },
  ];
  const changes = stockAfterSale(lines, { sokor: 900 });
  assert.equal(changes.length, 1, 'one product, one deduction');
  assert.equal(changes[0].baseQty.toString(), '1000');
  assert.equal(changes[0].sufficient, false);
});

test('a product with no unit picked is sold in the unit the shop counts in', () => {
  const { product, kilo } = sokor();
  const sold = defaultSellingUnit(product);
  assert.equal(sold!.name, 'Kilogram');
  assert.equal(Number(configuredPrice(sold!).toString()), 1000);
});

test('the money the customer pays is the sum of the lines, to the cent', () => {
  const { kilo } = sokor();
  const cart = [line({}, kilo, 0.125), line({}, kilo, 0.125), line({}, kilo, 0.125)];
  assert.equal(cartTotal(cart), 375);
  assert.equal(new Decimal(cartTotal(cart)).toDecimalPlaces(2).toString(), '375');
});
