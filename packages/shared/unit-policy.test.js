const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  stockEntryToBase, resolveUnitDrafts, quantityToBase, saleLine, measuredQuantityPresets,
  formatStockBreakdown, productKind, baseUnitDraft, costPerBaseUnit, pricePerBaseUnit,
  looseUnit, toBaseQuantity, resolveProductUnit, resolveReceivingUnit, purchaseUnitRow,
  stockUnitRow, productUnitLabel, defaultSellingUnit, quickSellTarget, configuredPrice,
  resolveSellingUnits,
} = require('./unit-policy');

const piece = { name: 'Piece', abbreviation: 'pcs', baseUnitQty: 1, quantityKind: 'COUNT' };
const carton = { name: 'Carton', abbreviation: 'ctn', baseUnitQty: 96, quantityKind: 'COUNT', priceMode: 'AUTO' };

test('tracking cartons saves pieces and divides carton cost before pricing selling units', () => {
  const entry = stockEntryToBase(piece, carton, 5, 24);
  assert.deepEqual(entry, { stock: '480', costPrice: '0.25' });
  const units = resolveUnitDrafts({ ...piece, costPrice: entry.costPrice, sellingPrice: entry.costPrice }, [
    carton,
    { name: 'Box', abbreviation: 'box', baseUnitQty: 24, quantityKind: 'COUNT', priceMode: 'AUTO' },
    { name: 'Dozen', abbreviation: 'doz', baseUnitQty: 12, quantityKind: 'COUNT', priceMode: 'AUTO' },
  ]);
  assert.equal(units[1].sellingPrice, '24');
  assert.equal(units[2].sellingPrice, '6');
  assert.equal(units[3].sellingPrice, '3');
  assert.equal(quantityToBase({ units }, 3, 'doz').toString(), '36');
  assert.equal(saleLine(units[3], 3).total.toString(), '9');
  assert.equal(Number(entry.stock) - 36, 444);
});

test('carton sizes and loose pieces are product-specific, including zero stock', () => {
  assert.deepEqual(stockEntryToBase(piece, { ...carton, baseUnitQty: 48 }, 5, 12, 7), { stock: '247', costPrice: '0.25' });
  assert.equal(stockEntryToBase(piece, carton, 0, 24).stock, '0');
  assert.equal(stockEntryToBase(piece, piece, 5, '0.25').stock, '5');
  assert.throws(() => stockEntryToBase(piece, carton, '0.5', 24), /whole-number/);
  assert.throws(() => stockEntryToBase(piece, { ...carton, baseUnitQty: '' }, 5, 24), /required/);
  assert.throws(() => stockEntryToBase(piece, { ...carton, baseUnitQty: 0 }, 5, 24), /positive/);
});

test('measured stock and packaged stock use their explicit measurement policy', () => {
  const gram = { name: 'Gram', abbreviation: 'g', baseUnitQty: 1, quantityKind: 'WEIGHT' };
  const millilitre = { name: 'Millilitre', abbreviation: 'ml', baseUnitQty: 1, quantityKind: 'VOLUME' };
  assert.deepEqual(stockEntryToBase(gram, gram, '0.5', 2), { stock: '0.5', costPrice: '2' });
  assert.deepEqual(stockEntryToBase(millilitre, millilitre, '0.25', 4), { stock: '0.25', costPrice: '4' });
  assert.equal(stockEntryToBase(gram, { ...carton, name: 'Bag', baseUnitQty: 50 }, 2, 100, '0.5').stock, '100.5');
  assert.throws(() => stockEntryToBase(millilitre, { ...carton, name: 'Bottle', baseUnitQty: 1 }, '0.25', 4), /whole-number/);
});

test('automatic prices recalculate while custom prices remain independent', () => {  const result = resolveUnitDrafts({ ...piece, costPrice: '0.25', sellingPrice: '0.5' }, [
    { ...carton, conversionQuantity: 8, conversionUnitCode: 'box' },
    { name: 'Box', abbreviation: 'box', baseUnitQty: 12, quantityKind: 'COUNT', priceMode: 'AUTO' },
    { name: 'Dozen', abbreviation: 'doz', baseUnitQty: 12, quantityKind: 'COUNT', priceMode: 'MANUAL', costPrice: 3, sellingPrice: 5 },
  ]);
  assert.equal(result[1].baseUnitQty, '96');
  assert.equal(result[1].sellingPrice, '48');
  assert.equal(result[2].sellingPrice, '6');
  assert.equal(result[3].sellingPrice, 5);
  assert.throws(() => saleLine({ ...result[1], sellingPrice: null }, 1), /required/);
});

// A weight product is priced per BASE unit — per gram — and the kilogram
// carries its own price: $1.00 a kilogram, not $0.001 and certainly not
// $1 000. The till charges the unit's own price times the quantity.
test('a weight product is priced per gram and sold by the kilogram', () => {
  const gram = baseUnitDraft('WEIGHT', { costPrice: '0.0008', sellingPrice: '0.001' });
  const units = resolveUnitDrafts(gram, [
    { name: 'Kilogram', abbreviation: 'kg', unitCode: 'kg', quantity: '1', quantityKind: 'WEIGHT', priceMode: 'AUTO' },
  ], { kind: 'WEIGHT' });
  const kilo = units.find(u => u.abbreviation === 'kg');
  assert.equal(units[0].sellingPrice, '0.001');
  assert.equal(kilo.baseUnitQty, '1000');
  // The kilogram's price is the price of ONE kilogram.
  assert.equal(kilo.sellingPrice, '1');
  assert.equal(kilo.costPrice, '0.8');
  // One kilogram is $1.00, half a kilogram is $0.50 — the unit price is
  // never multiplied by the conversion again.
  assert.equal(saleLine(kilo, 1).total.toString(), '1');
  assert.equal(saleLine(kilo, 0.5).total.toString(), '0.5');
  assert.equal(saleLine(units[0], 500).total.toString(), '0.5');
});

test('a volume product is priced per millilitre and sold by the litre', () => {
  const millilitre = baseUnitDraft('VOLUME', { costPrice: '0.002', sellingPrice: '0.0025' });
  const units = resolveUnitDrafts(millilitre, [
    { name: 'Litre', abbreviation: 'L', unitCode: 'L', quantity: '1', quantityKind: 'VOLUME', priceMode: 'AUTO' },
  ], { kind: 'VOLUME' });
  const litre = units.find(u => u.abbreviation === 'L');
  assert.equal(litre.sellingPrice, '2.5');
  assert.equal(saleLine(litre, 1).total.toString(), '2.5');
  assert.equal(saleLine(litre, 0.25).total.toString(), '0.625');
});

// The rows a product is saved with carry their own price: a kilogram is
// priced per kilogram. The prices come from the price per BASE unit.
test('saving a product prices each unit in its own unit', () => {
  const rows = resolveSellingUnits('WEIGHT', [
    { name: 'Kilogram', abbreviation: 'kg', unitCode: 'kg', quantity: '1', quantityKind: 'WEIGHT', priceMode: 'AUTO' },
  ], '0.0008', '0.001');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'Kilogram');
  assert.equal(rows[0].baseUnitQty, '1000');
  assert.equal(rows[0].sellingPrice, '1');
  assert.equal(rows[0].costPrice, '0.8');
  // A package that has no size yet cannot be saved.
  assert.throws(() => resolveSellingUnits('WEIGHT', [
    { name: 'Sack', abbreviation: 'sack', unitCode: 'sack', quantity: '', baseQuantity: '', quantityKind: 'WEIGHT', priceMode: 'AUTO' },
  ], '0.0008', '0.001'), /how many sacks one unit holds/);
});

// A product is measured in the smallest unit of its kind: pieces, grams or
// millilitres. Anything else is rejected before it reaches the database.
test('the base unit follows the measurement kind', () => {
  assert.equal(baseUnitDraft('COUNT').abbreviation, 'pcs');
  assert.equal(baseUnitDraft('WEIGHT').abbreviation, 'g');
  assert.equal(baseUnitDraft('VOLUME').abbreviation, 'ml');
  assert.throws(() => resolveUnitDrafts({ ...piece, abbreviation: 'kg', quantityKind: 'WEIGHT' }, []), /measured in g/);
  assert.throws(() => resolveUnitDrafts({ ...piece, abbreviation: 'ctn', quantityKind: 'COUNT' }, []), /measured in pcs/);
});

test('a product cannot mix count, weight and volume units', () => {
  const gram = baseUnitDraft('WEIGHT', { costPrice: '0.03', sellingPrice: '0.03' });
  assert.throws(() => resolveUnitDrafts(gram, [
    { name: 'Litre', abbreviation: 'litre', unitCode: 'L', quantity: 1, quantityKind: 'VOLUME', priceMode: 'AUTO' },
  ], { kind: 'WEIGHT' }), /cannot use the L unit/);
  assert.throws(() => resolveUnitDrafts(baseUnitDraft('COUNT'), [
    { name: 'Kilo', abbreviation: 'kilo', unitCode: 'kg', quantity: 1, quantityKind: 'WEIGHT', priceMode: 'AUTO' },
  ], { kind: 'COUNT' }), /cannot use the kg unit/);
});

test('sugar: a 50 kg sack is 50,000 grams and costs 0.03 per gram', () => {
  const gram = baseUnitDraft('WEIGHT', { costPrice: '0.03', sellingPrice: '0.03' });
  const units = resolveUnitDrafts(gram, [
    { name: 'Kilo', abbreviation: 'kilo', unitCode: 'kg', quantity: 1, priceMode: 'AUTO' },
    { name: 'Half kilo', abbreviation: 'halfkilo', unitCode: 'g', quantity: 500, priceMode: 'AUTO' },
    { name: 'Sack', abbreviation: 'sack', unitCode: 'sack', baseQuantity: 50000, priceMode: 'AUTO' },
  ], { kind: 'WEIGHT' });
  const product = { units, measurementKind: 'WEIGHT', baseUnit: 'g', purchaseUnitName: 'Sack', purchaseUnitQuantity: 50000 };
  // 1 kg = 1000 g, 500 g = 500 g, 1 sack = 50 000 g.
  assert.equal(units[1].baseUnitQty, '1000');
  assert.equal(units[2].baseUnitQty, '500');
  assert.equal(units[3].baseUnitQty, '50000');
  // Every selling unit price is its base quantity times the price per gram.
  assert.equal(units[1].sellingPrice, '30');
  assert.equal(units[2].sellingPrice, '15');
  assert.equal(units[3].sellingPrice, '1500');
  // A sack of 50 kg for 1,500 is 0.03 per gram and 30 per kilogram.
  assert.equal(costPerBaseUnit(1500, 50000).toString(), '0.03');
  assert.equal(pricePerBaseUnit(30, 'kg', 'WEIGHT').toString(), '0.03');
  // Receiving 3 sacks adds 150 000 grams of stock.
  const received = stockEntryToBase(gram, units[3], 3, 1500);
  assert.deepEqual(received, { stock: '150000', costPrice: '0.03' });
  assert.throws(() => stockEntryToBase(gram, units[3], 0.5, 1500), /whole-number/);
  // Loose sale of 1.5 kg.
  assert.equal(quantityToBase(product, 1.5, 'kilo').toString(), '1500');
  assert.equal(saleLine(units[1], 1.5).total.toString(), '45');
  assert.equal(saleLine(units[1], 0.5).total.toString(), '15');
});

test('oil: a 20 litre jerrycan is 20,000 millilitres', () => {
  const millilitre = baseUnitDraft('VOLUME', { costPrice: '0.4', sellingPrice: '0.5' });
  const units = resolveUnitDrafts(millilitre, [
    { name: 'Litre', abbreviation: 'litre', unitCode: 'L', quantity: 1, priceMode: 'AUTO' },
    { name: 'Cup', abbreviation: 'cup', unitCode: 'ml', quantity: 250, priceMode: 'AUTO' },
    { name: 'Jerrycan', abbreviation: 'jerrycan', unitCode: 'jerrycan', baseQuantity: 20000, priceMode: 'AUTO' },
  ], { kind: 'VOLUME' });
  const product = { units, measurementKind: 'VOLUME', baseUnit: 'ml', purchaseUnitName: 'Jerrycan', purchaseUnitQuantity: 20000 };
  assert.equal(units[1].baseUnitQty, '1000');
  assert.equal(units[2].baseUnitQty, '250');
  assert.equal(units[3].baseUnitQty, '20000');
  assert.equal(units[1].sellingPrice, '500');
  assert.equal(units[3].sellingPrice, '10000');
  assert.equal(quantityToBase(product, 750, 'ml').toString(), '750');
  assert.equal(quantityToBase(product, 0.75, 'litre').toString(), '750');
  assert.equal(saleLine(units[2], 3).total.toString(), '375');
});

test('stock reads as packages plus a loose remainder', () => {
  const gram = baseUnitDraft('WEIGHT', { costPrice: '0.03', sellingPrice: '0.03' });
  const units = resolveUnitDrafts(gram, [
    { name: 'Sack', abbreviation: 'sack', unitCode: 'sack', baseQuantity: 50000, priceMode: 'AUTO' },
  ], { kind: 'WEIGHT' });
  const product = { units, measurementKind: 'WEIGHT', baseUnit: 'g', purchaseUnitName: 'Sack', purchaseUnitQuantity: 50000 };
  assert.equal(formatStockBreakdown(product, 114500), '2 Sacks + 14.5 kg');
  assert.equal(formatStockBreakdown(product, 100000), '2 Sacks');
  assert.equal(formatStockBreakdown({ units, measurementKind: 'WEIGHT', baseUnit: 'g' }, 35000), '35 kg');
});

test('presets follow the unit a cashier is selling in', () => {
  const gram = baseUnitDraft('WEIGHT', { costPrice: '0.03', sellingPrice: '0.03' });
  const units = resolveUnitDrafts(gram, [
    { name: 'Kilo', abbreviation: 'kilo', unitCode: 'kg', quantity: 1, priceMode: 'AUTO' },
    { name: 'Sack', abbreviation: 'sack', unitCode: 'sack', baseQuantity: 50000, priceMode: 'AUTO' },
  ], { kind: 'WEIGHT' });
  const presets = measuredQuantityPresets(units[1]);
  assert.equal(presets[1].label, '500 g');
  assert.equal(presets[1].value, 0.5);
  assert.equal(saleLine(units[1], presets[1].value).total.toString(), '15');
  // A package is never sold in fractions.
  assert.deepEqual(measuredQuantityPresets(units[2]), []);
  assert.throws(() => quantityToBase({ units }, 0.5, 'sack'), /whole-number/);
  // The base unit is sold in grams.
  const basePresets = measuredQuantityPresets(units[0]);
  assert.equal(basePresets[0].label, '1000 g');
  assert.equal(basePresets[0].value, 1000);
});

test('the product kind survives a round trip through its units', () => {  assert.equal(productKind({ measurementKind: 'VOLUME', units: [] }), 'VOLUME');
  assert.equal(productKind({ units: [{ isBaseUnit: true, quantityKind: 'WEIGHT' }] }), 'WEIGHT');
  assert.equal(productKind({ units: [] }), 'COUNT');
});

test('a loose amount typed at the till is priced from the price per base unit', () => {
  const gram = baseUnitDraft('WEIGHT', { costPrice: '0.03', sellingPrice: '0.03' });
  const units = resolveUnitDrafts(gram, [
    { name: 'Kilo', abbreviation: 'kilo', unitCode: 'kg', quantity: 1, priceMode: 'AUTO' },
  ], { kind: 'WEIGHT' });
  const product = { units, measurementKind: 'WEIGHT', baseUnit: 'g' };
  const loose = looseUnit(product, 'kg');
  assert.equal(loose.baseUnitQty, '1000', 'a kilogram holds 1000 grams');
  assert.equal(loose.sellingPrice, '30', 'priced from the price per gram');
  assert.equal(toBaseQuantity(product, loose, 1.5).toString(), '1500');
  assert.equal(saleLine(loose, 1.5).total.toString(), '45');
  assert.throws(() => looseUnit(product, 'L'), /not a weight unit/);
  assert.throws(() => looseUnit(product, 'sack'), /not a weight unit/);
});

// Goods are received in the unit the shop buys them in — a carton of 48 —
// which is not one of the product's selling units. Receiving has to accept
// it, otherwise the purchase screen says "Selected unit is not configured
// for this product" the moment the shopkeeper picks their own carton.
test('goods can be received in the unit stock arrives in', () => {
  const units = resolveUnitDrafts(baseUnitDraft('COUNT', { costPrice: '0.25', sellingPrice: '0.5' }), [
    { name: 'Dozen', abbreviation: 'doz', unitCode: 'doz', quantity: 1, priceMode: 'AUTO' },
  ], { kind: 'COUNT' });
  const product = {
    units,
    measurementKind: 'COUNT',
    baseUnit: 'pcs',
    purchaseUnitName: 'Carton',
    purchaseUnitQuantity: 48,
  };

  // The purchase unit is offered as a receiving unit…
  const purchase = purchaseUnitRow(product);
  assert.equal(purchase.name, 'Carton');
  assert.equal(purchase.baseUnitQty, '48');

  // …and resolving it must not fail the way a selling unit lookup does.
  assert.throws(() => resolveProductUnit(product, 'Carton'), /not configured for this product/);
  const received = resolveReceivingUnit(product, 'Carton');
  assert.equal(received.name, 'Carton');
  assert.equal(received.baseUnitQty, '48');
  assert.equal(resolveReceivingUnit(product, 'carton').name, 'Carton');

  // The product's own units still resolve as they always did.
  assert.equal(resolveReceivingUnit(product, 'Dozen').name, 'Dozen');
  assert.equal(resolveReceivingUnit(product).name, 'Piece');

  // A unit that belongs to neither is still rejected.
  assert.throws(() => resolveReceivingUnit(product, 'Sack'), /not configured for this product/);
});

test('a selling unit wins over a purchase unit of the same name', () => {
  const units = resolveUnitDrafts(baseUnitDraft('COUNT', { costPrice: '0.25', sellingPrice: '0.5' }), [
    { name: 'Carton', abbreviation: 'ctn', unitCode: 'ctn', quantity: 48, baseQuantity: 48, priceMode: 'AUTO' },
  ], { kind: 'COUNT' });
  const product = {
    units,
    measurementKind: 'COUNT',
    baseUnit: 'pcs',
    purchaseUnitName: 'Carton',
    purchaseUnitQuantity: 48,
  };
  const received = resolveReceivingUnit(product, 'Carton');
  assert.equal(received.id, units[1].id, 'the saved selling unit is used, not the purchase placeholder');
  assert.equal(received.baseUnitQty, '48');
});

test('a product without a purchase unit still rejects unknown receiving units', () => {
  const units = resolveUnitDrafts(baseUnitDraft('COUNT', { costPrice: '0.25', sellingPrice: '0.5' }), [], { kind: 'COUNT' });
  const product = { units, measurementKind: 'COUNT', baseUnit: 'pcs' };
  assert.equal(resolveReceivingUnit(product, 'Piece').name, 'Piece');
  assert.throws(() => resolveReceivingUnit(product, 'Carton'), /not configured for this product/);
});

// A shopkeeper counts a weight product in kilograms and a volume product in
// litres — never in grams. Those units are part of every such product, so
// goods can always be received in them and the till can always sell them.
test('a weight product is sold by the kilogram and a volume product by the litre', () => {
  const weight = resolveUnitDrafts(baseUnitDraft('WEIGHT', { costPrice: '0.0009', sellingPrice: '0.0009' }), [], { kind: 'WEIGHT' });
  assert.equal(weight.length, 2);
  assert.equal(weight[1].name, 'Kilogram');
  assert.equal(weight[1].baseUnitQty, '1000');
  assert.equal(weight[1].sellingPrice, '0.9', 'the kilogram is priced from the gram');

  const volume = resolveUnitDrafts(baseUnitDraft('VOLUME', { costPrice: '0.002', sellingPrice: '0.003' }), [], { kind: 'VOLUME' });
  assert.equal(volume.length, 2);
  assert.equal(volume[1].name, 'Litre');
  assert.equal(volume[1].baseUnitQty, '1000');
  assert.equal(volume[1].sellingPrice, '3');

  // A count product is counted in pieces — its base unit already is that.
  const count = resolveUnitDrafts(baseUnitDraft('COUNT', { costPrice: '0.25', sellingPrice: '0.5' }), [], { kind: 'COUNT' });
  assert.equal(count.length, 1);
});

test('the kilogram is not added to a product that already has one', () => {
  const units = resolveUnitDrafts(baseUnitDraft('WEIGHT', { costPrice: '0.0009', sellingPrice: '0.0009' }), [
    { name: 'Kilo', abbreviation: 'kilo', unitCode: 'kg', quantity: 1, priceMode: 'AUTO' },
  ], { kind: 'WEIGHT' });
  assert.equal(units.length, 2);
  assert.equal(units[1].name, 'Kilo');
  assert.equal(units[1].baseUnitQty, '1000');
});

test('stock reads in the unit the shop counts it in', () => {
  const units = resolveUnitDrafts(baseUnitDraft('WEIGHT', { costPrice: '0.0009', sellingPrice: '0.0009' }), [], { kind: 'WEIGHT' });
  const product = { units, measurementKind: 'WEIGHT', purchaseUnitName: 'Kilogram', purchaseUnitQuantity: 1000 };
  assert.equal(formatStockBreakdown(product, 49000), '49 kg');
});

test('goods can be received in the kilogram even for a product saved before it had one', () => {
  const product = {
    units: [{ name: 'Gram', abbreviation: 'g', baseUnitQty: 1, quantityKind: 'WEIGHT', isBaseUnit: true, sellingPrice: '0.0009', costPrice: '0.0009' }],
    measurementKind: 'WEIGHT',
    baseUnit: 'g',
  };
  const received = resolveReceivingUnit(product, 'Kilogram');
  assert.equal(received.name, 'Kilogram');
  assert.equal(received.baseUnitQty, '1000');
  assert.equal(received.sellingPrice, '0.9');
  assert.equal(toBaseQuantity(product, received, 2.5).toString(), '2500');
  assert.equal(resolveReceivingUnit(product, 'kg').baseUnitQty, '1000');
  assert.equal(stockUnitRow(product).baseUnitQty, '1000');
  assert.equal(resolveReceivingUnit(product, 'Gram').name, 'Gram', 'the base unit is still the base unit');
  assert.throws(() => resolveReceivingUnit(product, 'Sack'), /not configured for this product/);
});

test('a unit label shows the size the way the shop counts it', () => {
  const base = { name: 'Gram', abbreviation: 'g', baseUnitQty: 1, quantityKind: 'WEIGHT', isBaseUnit: true };
  assert.equal(productUnitLabel({ name: 'Kilogram', baseUnitQty: '1000', quantityKind: 'WEIGHT' }, base), 'Kilogram (1 kg)');
  assert.equal(productUnitLabel({ name: 'Sack', baseUnitQty: '50000', quantityKind: 'WEIGHT' }, base), 'Sack (50 kg)');
  assert.equal(productUnitLabel(base, base), 'Gram');
  const pieces = { name: 'Piece', abbreviation: 'pcs', baseUnitQty: 1, quantityKind: 'COUNT', isBaseUnit: true };
  assert.equal(productUnitLabel({ name: 'Carton', baseUnitQty: '48', quantityKind: 'COUNT' }, pieces), 'Carton (48 pcs)');
});

// The till is the one place a fraction of a unit is sold: half a kilogram,
// 500 ml, an eighth of a kilo.
test('the till sells half a kilogram and an eighth of a litre', () => {
  const weight = resolveUnitDrafts(baseUnitDraft('WEIGHT', { costPrice: '0.0009', sellingPrice: '0.0009' }), [], { kind: 'WEIGHT' });
  const weightProduct = { units: weight, measurementKind: 'WEIGHT', baseUnit: 'g' };
  const kilo = weight[1];
  assert.equal(kilo.name, 'Kilogram');
  assert.deepEqual(measuredQuantityPresets(kilo).map(preset => preset.label), ['1 kg', '500 g', '250 g', '125 g']);
  assert.equal(measuredQuantityPresets(kilo)[1].value, 0.5, 'half a kilogram');
  assert.equal(measuredQuantityPresets(kilo)[3].value, 0.125, 'an eighth of a kilogram');
  assert.equal(quantityToBase(weightProduct, 0.5, 'Kilogram').toString(), '500');
  assert.equal(saleLine(kilo, 0.5).total.toString(), '0.45');
  assert.equal(saleLine(kilo, 0.125).total.toString(), '0.1125');

  const volume = resolveUnitDrafts(baseUnitDraft('VOLUME', { costPrice: '0.002', sellingPrice: '0.003' }), [], { kind: 'VOLUME' });
  const volumeProduct = { units: volume, measurementKind: 'VOLUME', baseUnit: 'ml' };
  const litre = volume[1];
  assert.equal(litre.name, 'Litre');
  assert.deepEqual(measuredQuantityPresets(litre).map(preset => preset.label), ['1 L', '500 ml', '250 ml', '125 ml']);
  assert.equal(quantityToBase(volumeProduct, 0.5, 'Litre').toString(), '500');
  assert.equal(saleLine(litre, 0.5).total.toString(), '1.5');
});

// The scenario the shopkeeper reported: SOKOR priced at $1,000 a kilogram.
// Tapping the product in the POS must sell a kilogram, not a gram.
test('tapping a weight product in the POS sells the unit the shop counts in', () => {
  const units = resolveUnitDrafts(baseUnitDraft('WEIGHT', { costPrice: '1', sellingPrice: '1' }), [], { kind: 'WEIGHT' });
  const product = { units, measurementKind: 'WEIGHT', baseUnit: 'g', sellingPrice: '1' };

  const sold = defaultSellingUnit(product);
  assert.equal(sold.name, 'Kilogram', 'the kilogram, not the gram');
  assert.equal(configuredPrice(sold).toString(), '1000', '$1 a gram is $1,000 a kilogram');

  // Half a kilogram is half of $1,000.
  const preset = measuredQuantityPresets(sold)[1];
  assert.equal(preset.label, '500 g');
  assert.equal(preset.baseQty, 500);
  const target = quickSellTarget(product, sold, preset);
  assert.equal(target.unit.name, 'Kilogram', 'no 500 g unit is configured, so it stays a fraction of the kilogram');
  assert.equal(target.quantity, 0.5);
  assert.equal(saleLine(sold, target.quantity).total.toString(), '500');
  assert.equal(toBaseQuantity(product, sold, target.quantity).toString(), '500', '500 grams leave the shelf');
});

test('a configured 500 g unit is sold as a 500 g unit', () => {
  const units = resolveUnitDrafts(baseUnitDraft('WEIGHT', { costPrice: '1', sellingPrice: '1' }), [
    { name: '500 g pack', abbreviation: '500g', unitCode: '500g', quantity: 1, baseQuantity: '500', priceMode: 'AUTO' },
  ], { kind: 'WEIGHT' });
  const product = { units, measurementKind: 'WEIGHT', baseUnit: 'g', sellingPrice: '1' };
  const kilo = units.find(u => u.name === 'Kilogram');
  const half = units.find(u => u.name === '500 g pack');
  assert.equal(kilo.baseUnitQty, '1000');
  assert.equal(half.baseUnitQty, '500');

  const preset = measuredQuantityPresets(kilo)[1];
  assert.equal(preset.label, '500 g');
  const target = quickSellTarget(product, kilo, preset);
  assert.equal(target.unit.name, '500 g pack', 'the product has that unit, so it is used');
  assert.equal(target.quantity, 1);
  assert.equal(configuredPrice(target.unit).toString(), '500');
  assert.equal(saleLine(target.unit, target.quantity).total.toString(), '500');
  assert.equal(toBaseQuantity(product, target.unit, target.quantity).toString(), '500');
});

test('a count product is sold by the piece', () => {
  const units = resolveUnitDrafts(baseUnitDraft('COUNT', { costPrice: '0.25', sellingPrice: '0.5' }), [], { kind: 'COUNT' });
  const product = { units, measurementKind: 'COUNT', baseUnit: 'pcs', sellingPrice: '0.5' };
  const sold = defaultSellingUnit(product);
  assert.equal(sold.name, 'Piece');
  assert.equal(configuredPrice(sold).toString(), '0.5');
});
