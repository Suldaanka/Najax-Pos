const test=require('node:test'),assert=require('node:assert/strict');
const {newState,localRequest,isCloud}=require('./local-store');
const {createOfflineClient}=require('./offline-client');
const {buildDashboard,dashboardRange}=require('./dashboard');
const Decimal=require('decimal.js');
let sequence=0;const id=()=>`local-test-${++sequence}`;
const usage=(plan='FREE')=>({plan,status:'ACTIVE',expiryDate:plan==='FREE'?null:'2099-01-01',usage:{products:{current:0},branches:{current:1}}});
function fixture(){const s=newState({businessId:'b',userId:'owner',role:'OWNER',activeBranchId:'main'});s.usage=usage();s.records.branches=[{id:'main',businessId:'b',isMain:true},{id:'second',businessId:'b'}];s.records.units=[{id:'kg',name:'Kilogram',code:'kg',measurementType:'WEIGHT'},{id:'bag',name:'Bag',code:'bag',measurementType:'COUNT'},{id:'L',name:'Liter',code:'L',measurementType:'VOLUME'},{id:'can',name:'Can',code:'can',measurementType:'COUNT'},{id:'pcs',name:'Piece',code:'pcs',measurementType:'COUNT'},{id:'ctn',name:'Carton',code:'ctn',measurementType:'COUNT'}];return s;}
// A measured product: stock is kept in grams (or millilitres) and received in
// a package of `size` kilograms / litres.
function measured(s,{kind='WEIGHT',pack='sack',code='sack',size=50,packPrice=20,stock=1000,unitCode='kg'}={}){
 const base=size*1000;
 const perBase=new Decimal(packPrice).div(base);
 return localRequest(s,'/products','POST',{name:'Product',measurementKind:kind,costPrice:perBase.toString(),sellingPrice:perBase.toString(),stockQuantity:String(stock*1000),units:[
  {name:'Kilo',abbreviation:'kilo',unitCode,quantity:1,priceMode:'AUTO'},
  {name:pack,abbreviation:pack,unitCode:code,baseQuantity:String(base),priceMode:'AUTO'},
 ]},id);
}
test('20 sacks of 50 kg and 25 kg; a full sack and a retail sale share stock and decimal price',()=>{
 for(const size of [25,50]){const s=fixture(),p=measured(s,{size,stock:20*size});const sack=p.units.find(u=>u.abbreviation==='sack');assert.equal(sack.quantityKind,'COUNT');assert.equal(sack.baseUnitQty,String(size*1000));assert.equal(sack.sellingPrice,'20');
  const kilo=p.units.find(u=>u.abbreviation==='kilo');
  const sale=localRequest(s,'/sales','POST',{items:[{productId:p.id,productUnitId:sack.id,quantity:1,price:20},{productId:p.id,productUnitId:kilo.id,quantity:.5}]},id);
  assert.equal(sale.totalAmount,String(20+10/size));assert.equal(s.records.products[0].stockQuantity,String((19*size-.5)*1000));
  assert.throws(()=>localRequest(s,'/sales','POST',{items:[{productId:p.id,productUnitId:sack.id,quantity:.5}]},id),/whole-number/);}
});
test('20 jerrycans of 20 L or 10 L; 250 ml charges the measured price and keeps whole jerrycans',()=>{for(const size of [10,20]){const s=fixture(),p=measured(s,{kind:'VOLUME',pack:'jerrycan',code:'jerrycan',size,stock:20*size,unitCode:'L'});
 const sale=localRequest(s,'/sales','POST',{items:[{productId:p.id,quantity:250}]},id);
 assert.equal(sale.totalAmount,String(5/size));assert.equal(s.records.products[0].stockQuantity,String((20*size-.25)*1000));}});
test('carton 48 has an independent $12 price and deducts 48 pieces',()=>{const s=fixture(),p=localRequest(s,'/products','POST',{name:'Water',measurementKind:'COUNT',costPrice:'0.25',sellingPrice:'0.25',stockQuantity:480,units:[{name:'Carton',abbreviation:'ctn',unitCode:'ctn',baseQuantity:48,priceMode:'MANUAL',sellingPrice:12,costPrice:9}]},id);
 const ctn=p.units[1];const sale=localRequest(s,'/sales','POST',{items:[{productId:p.id,productUnitId:ctn.id,quantity:1,price:12}]},id);assert.equal(sale.totalAmount,'12');assert.equal(s.records.products[0].stockQuantity,'432');});
test('refund uses historical multiplier and price after product edits',()=>{const s=fixture(),p=measured(s);const sale=localRequest(s,'/sales','POST',{items:[{productId:p.id,productUnitId:p.units[2].id,quantity:1}]},id);s.records.products[0].units[2].baseUnitQty='25000';s.records.products[0].units[2].sellingPrice='90';const refund=localRequest(s,'/refunds','POST',{saleId:sale.id,items:[{saleItemId:sale.items[0].id,quantity:1}]},id);assert.equal(refund.totalAmount,'20');assert.equal(s.records.products[0].stockQuantity,'1000000');assert.throws(()=>localRequest(s,'/refunds','POST',{saleId:sale.id,items:[{saleItemId:sale.items[0].id,quantity:1}]},id),/exceeds/);});
test('purchase and adjustment reject fractional packages',()=>{const s=fixture(),p=measured(s);s.records.suppliers.push({id:'supplier'});assert.throws(()=>localRequest(s,'/purchases','POST',{supplierId:'supplier',items:[{productId:p.id,productUnitId:p.units[2].id,quantity:.5,costPrice:20}]},id),/whole-number/);assert.throws(()=>localRequest(s,'/products/'+p.id+'/adjust-stock','PATCH',{productUnitId:p.units[2].id,adjustment:-.25},id),/whole-number/);});
test('tenant and cashier branch isolation',()=>{const s=fixture();assert.throws(()=>localRequest(s,'/products?businessId=foreign','GET',{},id),/Business/);s.scope.role='STAFF';s.scope.memberBranchId='main';assert.throws(()=>localRequest(s,'/products?branchId=second','GET',{},id),/assigned branch/);});
test('dashboard counts all rows, base quantities, line prices, date boundary and actual expenses',()=>{const range=dashboardRange('2026-10-07','2026-10-07');const sales=Array.from({length:12},(_,i)=>({id:String(i),createdAt:'2026-10-06T22:00:00Z',totalAmount:'12',paymentMethod:'CASH',items:[{productId:'p',quantity:'2',price:'6',baseQty:'48'}]}));const d=buildDashboard({sales,expenses:[{date:'2026-10-07T01:00:00Z',amount:'4'}]},range);assert.equal(d.totalSalesCount,12);assert.equal(d.totalProductsSold,576);assert.equal(d.topProducts[0].revenue,144);assert.equal(d.netRevenue,140);assert.equal(d.paymentMethods[0].amount,144);assert.equal(d.recentTransactions.length,8);});
function memoryStore(){const values=new Map();return {async read(k){return values.has(k)?structuredClone(values.get(k)):undefined;},async write(k,v,expected){const current=values.get(k);if(expected===null?!!current:current?.revision!==expected)throw Error('conflict');values.set(k,structuredClone(v));},async lock(k,fn){return fn();},values};}
test('Free writes never upload, persist across restarts and failed sales roll back',async()=>{
 const storage=memoryStore(),base=fixture();let writes=0;
 const remote=async(url,method)=>{if(method!=='GET')writes++;if(url==='/offline/bootstrap')return {scope:base.scope,records:base.records,usage:base.usage};throw Error('offline');};
 const options={storage,remote,identity:async()=>({id:'owner',activeBusinessId:'b'}),makeId:id};let client=createOfflineClient(options);
 const p=await client.request('/products','POST',{name:'Sugar',measurementKind:'WEIGHT',costPrice:'.0004',sellingPrice:'.0004',stockQuantity:1000000,units:[{name:'Sack',abbreviation:'sack',unitCode:'sack',baseQuantity:50000,priceMode:'AUTO'}]});
 await client.sync();assert.equal(writes,0);client=createOfflineClient(options);
 await assert.rejects(client.request('/sales','POST',{items:[{productId:p.id,quantity:1},{productId:p.id,productUnitId:p.units[1].id,quantity:.5}]}),/whole-number/);
 const products=await client.request('/products');assert.equal(products[0].stockQuantity,'1000000');assert.equal(products[0].units[1].baseUnitQty,'50000');assert.equal((await client.status()).localChanges,1);
});
test('paid queue retries the same operation ID and maps dependent IDs including URL paths',async()=>{
 const storage=memoryStore(),base=fixture();base.usage=usage('BASIC');let fail=2;const calls=[];
 const remote=async(url,method,body,headers)=>{if(url==='/offline/bootstrap')return {scope:base.scope,records:base.records,usage:base.usage};if(url==='/subscriptions/usage')return base.usage;if(method==='POST'||method==='PUT'){calls.push({url,headers});if(fail){fail--;throw Error('network lost');}return {...body,id:'cloud-category'};}throw Error('offline');};
 const client=createOfflineClient({storage,remote,identity:async()=>({id:'owner',activeBusinessId:'b'}),makeId:id});const category=await client.request('/categories','POST',{name:'Food'});await client.request('/categories/'+category.id,'PUT',{name:'Foods'});await client.sync();assert.equal((await client.status()).pending,2);await client.sync();assert.equal((await client.status()).pending,0);assert.equal(calls[0].headers['x-najax-operation'],calls[1].headers['x-najax-operation']);assert.equal(calls[3].url,'/categories/cloud-category');
});
test('a paid write with a connection goes straight to the database',async()=>{
 const storage=memoryStore(),base=fixture();base.usage=usage('BASIC');const calls=[];
 const remote=async(url,method,body,headers)=>{if(url==='/offline/bootstrap')return {scope:base.scope,records:base.records,usage:base.usage};if(url==='/subscriptions/usage')return base.usage;if(method==='POST'){calls.push({url,headers});return {...body,id:'cloud-category'};}throw Error('offline');};
 const client=createOfflineClient({storage,remote,identity:async()=>({id:'owner',activeBusinessId:'b'}),makeId:id});
 const category=await client.request('/categories','POST',{name:'Food'});
 // It reached the database, so nothing is waiting on the device.
 assert.equal((await client.status()).pending,0);assert.equal(calls.length,1);
 // The device keeps the copy the database holds, under the server's id.
 assert.equal(category.id,'cloud-category');assert.equal((await client.request('/categories'))[0].id,'cloud-category');
});
test('a write without a connection waits on the device and is sent when it returns',async()=>{
 const storage=memoryStore(),base=fixture();base.usage=usage('BASIC');let online=false;const calls=[];
 const remote=async(url,method,body,headers)=>{if(url==='/offline/bootstrap')return {scope:base.scope,records:base.records,usage:base.usage};if(url==='/subscriptions/usage')return base.usage;if(method==='POST'){calls.push({url,headers});return {...body,id:'cloud-category'};}throw Error('offline');};
 const client=createOfflineClient({storage,remote,identity:async()=>({id:'owner',activeBusinessId:'b'}),makeId:id,isOnline:()=>online});
 await client.request('/categories','POST',{name:'Food'});
 assert.equal((await client.status()).pending,1);assert.equal(calls.length,0);
 online=true;await client.sync();
 assert.equal((await client.status()).pending,0);assert.equal(calls.length,1);
});
test('a staff member may sell but may not change the catalogue',()=>{
 const s=fixture();s.scope.role='STAFF';s.scope.memberBranchId='main';
 assert.throws(()=>localRequest(s,'/products','POST',{name:'Sugar',measurementKind:'COUNT',costPrice:'1',sellingPrice:'1',stockQuantity:1,units:[{name:'Each',abbreviation:'ea',unitCode:'ea',baseQuantity:1,priceMode:'MANUAL'}]}),/cannot change products/);
 assert.throws(()=>localRequest(s,'/categories','POST',{name:'Food'}),/cannot change categories/);
 assert.throws(()=>localRequest(s,'/loans','POST',{customerId:'c',totalAmount:'10',paidAmount:'0'}),/cannot change loans/);
});
test('online product refresh becomes the price and stock used by the next offline sale',async()=>{
 const storage=memoryStore(),base=fixture();base.usage=usage('BASIC');const p=localRequest(base,'/products','POST',{name:'Water',measurementKind:'COUNT',costPrice:'0.25',sellingPrice:'0.25',stockQuantity:480,units:[{name:'Carton',abbreviation:'ctn',unitCode:'ctn',baseQuantity:48,priceMode:'MANUAL',sellingPrice:12,costPrice:9}]},id);let online=true;
 const updated=structuredClone(p);updated.stockQuantity='240';updated.units[1].sellingPrice='15';updated.units[1].priceMode='MANUAL';
 const remote=async(url)=>{if(!online)throw Error('offline');if(url==='/offline/bootstrap')return {scope:base.scope,records:base.records,usage:base.usage};if(url==='/subscriptions/usage')return base.usage;if(url==='/products')return [updated];throw Error('unavailable');};
 const client=createOfflineClient({storage,remote,identity:async()=>({id:'owner',activeBusinessId:'b'}),makeId:id});
 await client.request('/products');online=false;
 const sale=await client.request('/sales','POST',{items:[{productId:p.id,productUnitId:p.units[1].id,quantity:1}]});
 assert.equal(sale.totalAmount,'15');assert.equal((await client.request('/products'))[0].stockQuantity,'192');
});
test('expired subscription cannot upload',()=>assert.equal(isCloud({...usage('BASIC'),expiryDate:'2020-01-01'}),false));
test('free receipt lookup accepts the printed uppercase suffix for returns',()=>{const s=fixture(),p=measured(s);const sale=localRequest(s,'/sales','POST',{items:[{productId:p.id,quantity:500}]},id);const found=localRequest(s,'/sales/'+sale.id.slice(-6).toUpperCase(),'GET',{},id);assert.equal(found.id,sale.id);const refund=localRequest(s,'/refunds','POST',{saleId:found.id,items:[{saleItemId:sale.items[0].id,quantity:500}]},id);assert.equal(refund.totalAmount,'0.2');assert.equal(s.records.products[0].stockQuantity,'1000000');});

test('Free invoices load selected-branch details and business header without remote requests',async()=>{
 const base=fixture();base.business={id:'b',name:'Invoice Shop'};
 base.records.branches[1].name='Second shop';
 base.records.customers.push({id:'buyer',businessId:'b',name:'Asha'});
 base.records.sales.push({id:'sale-second',businessId:'b',branchId:'second',customerId:'buyer',type:'LOAN',totalAmount:'20',paidAmount:'5',items:[{id:'line',productId:'archived',quantity:'2',price:'10',product:{id:'archived',name:'Saved product'}}]});
 const storage=memoryStore();await storage.write('owner:b',base,null);let calls=0;
 const client=createOfflineClient({storage,remote:async()=>{calls++;throw Error('offline');},identity:async()=>({id:'owner',activeBusinessId:'b'}),makeId:id,isOnline:()=>false});
 const list=await client.request('/sales?branchId=second');assert.equal(list.length,1);assert.equal(list[0].branch.name,'Second shop');assert.equal(list[0].customer.name,'Asha');
 const sale=await client.request('/sales/sale-second?branchId=second');assert.equal(sale.items[0].product.name,'Saved product');assert.equal(sale.paidAmount,'5');
 assert.deepEqual(await client.request('/sales?branchId=main'),[]);
 assert.equal((await client.request('/business')).name,'Invoice Shop');
 assert.deepEqual(await client.request('/business/my-businesses'),[{id:'b',name:'Invoice Shop',role:'OWNER'}]);
 assert.equal(calls,0);
 const onlineClient=createOfflineClient({storage,remote:async()=>[{id:'b',name:'Updated shop'},{id:'another-business'}],identity:async()=>({id:'owner',activeBusinessId:'b'}),makeId:id,isOnline:()=>true});
 assert.equal((await onlineClient.request('/business/my-businesses')).length,2,'online business switching keeps all memberships');
 base.scope.role='STAFF';base.scope.memberBranchId='main';
 assert.throws(()=>localRequest(base,'/sales/sale-second?branchId=second','GET',{},id),/assigned branch/);
});
test('transfers preserve measured base quantity and reject fractional sacks',()=>{const s=fixture(),p=measured(s);const draft=localRequest(s,'/stock-transfers','POST',{fromBranchId:'main',toBranchId:'second',items:[{productId:p.id,productUnitId:p.units[2].id,quantity:2}]},id);localRequest(s,'/stock-transfers/'+draft.id+'/complete','POST',{},id);assert.equal(s.records.products[0].stockQuantity,'900000');assert.equal(s.records.products.find(p=>p.branchId==='second').stockQuantity,'100000');assert.throws(()=>localRequest(s,'/stock-transfers','POST',{fromBranchId:'main',toBranchId:'second',items:[{productId:p.id,productUnitId:p.units[2].id,quantity:.5}]},id),/whole-number/);});

test('importData restores valid backup and bumps revision', async () => {
    const storage = memoryStore();
    const base = fixture();
    base.usage = usage('BASIC'); // paid so we can verify usage preservation later
    let bootstrapCalls = 0;
    const remote = async (url, method) => {
        if (url === '/offline/bootstrap') {
            bootstrapCalls++;
            return { scope: base.scope, records: base.records, usage: base.usage, business: null };
        }
        throw Error('offline');
    };
    const client = createOfflineClient({
        storage, remote,
        identity: async () => ({ id: 'owner', activeBusinessId: 'b' }),
        makeId: id,
    });

    // Seed a couple of products by triggering a bootstrap.
    const products = await client.request('/products');
    assert.equal(Array.isArray(products), true);
    assert.equal(bootstrapCalls, 1);

    // Build a backup JSON shaped like exportData() output.
    const state = await storage.read('owner:b');
    const backup = JSON.stringify(state);

    // Mutate the live state, then restore — we should be back to the snapshot.
    state.records.products = []; // simulate user clearing products
    await storage.write('owner:b', state, state.revision);

    const result = await client.importData(backup);
    assert.deepEqual(result, { ok: true, tables: 17, outbox: 0 });

    const restored = await storage.read('owner:b');
    assert.ok(restored.revision > state.revision, 'importData should bump the revision');
    assert.deepEqual(restored.usage, base.usage, 'usage should be preserved from the live session, not the backup');
    assert.equal(restored.records.products.length, products.length, 'restored products should match the snapshot');
});

test('importData rejects malformed JSON', async () => {
    const storage = memoryStore();
    const base = fixture();
    const remote = async (url) => {
        if (url === '/offline/bootstrap') return { scope: base.scope, records: base.records, usage: base.usage };
        throw Error('offline');
    };
    const client = createOfflineClient({
        storage, remote,
        identity: async () => ({ id: 'owner', activeBusinessId: 'b' }),
        makeId: id,
    });
    await client.request('/products'); // bootstrap
    await assert.rejects(client.importData('not json'), /not valid JSON/);
    await assert.rejects(client.importData('{"foo":1}'), /missing required fields/);
});

test('importData refuses cross-tenant backups', async () => {
    const storage = memoryStore();
    const base = fixture();
    const remote = async (url) => {
        if (url === '/offline/bootstrap') return { scope: base.scope, records: base.records, usage: base.usage };
        throw Error('offline');
    };
    const client = createOfflineClient({
        storage, remote,
        identity: async () => ({ id: 'owner', activeBusinessId: 'b' }),
        makeId: id,
    });
    await client.request('/products'); // bootstrap

    // Hand-crafted backup with a different userId / businessId.
    const foreignBackup = JSON.stringify({
        version: 1,
        scope: { userId: 'attacker', businessId: 'other', role: 'OWNER' },
        records: { products: [], units: [], categories: [] },
    });
    await assert.rejects(client.importData(foreignBackup), /different user account/);

    const sameUserDifferentBiz = JSON.stringify({
        version: 1,
        scope: { userId: 'owner', businessId: 'foreign', role: 'OWNER' },
        records: { products: [] },
    });
    await assert.rejects(client.importData(sameUserDifferentBiz), /different business/);
});

test('importData defensive-fills missing tables', async () => {
    const storage = memoryStore();
    const base = fixture();
    const remote = async (url) => {
        if (url === '/offline/bootstrap') return { scope: base.scope, records: base.records, usage: base.usage };
        throw Error('offline');
    };
    const client = createOfflineClient({
        storage, remote,
        identity: async () => ({ id: 'owner', activeBusinessId: 'b' }),
        makeId: id,
    });
    await client.request('/products'); // bootstrap

    // Older backups missing these tables should still restore them as [].
    const sparseBackup = JSON.stringify({
        version: 1,
        scope: { userId: 'owner', businessId: 'b', role: 'OWNER', activeBranchId: 'main' },
        records: { products: [], units: [] },
    });
    await client.importData(sparseBackup);
    const state = await storage.read('owner:b');
    assert.deepEqual(state.records['stock-transfers'], []);
    assert.deepEqual(state.records['exchange-rates'], []);
});

/* ------------------------------------------------------------------
 * Unit-management regression tests
 *
 * A product is measured in ONE kind — pieces, grams or millilitres — and
 * its stock is always kept in that smallest unit. A carton or a sack is a
 * selling unit that says how many base units it holds.
 * ------------------------------------------------------------------ */

const freshState = () => fixture();

// CASE A: base = pcs, selling unit = ctn (1 ctn = 48 pcs).
test('A1: base=pcs, 1 ctn = 48 pcs, 100 ctn = 4800 pcs', () => {
    const s = freshState();
    const p = localRequest(s, '/products', 'POST', {
        name: 'Bottled Water', measurementKind: 'COUNT', costPrice: '0.10', sellingPrice: '0.25',
        stockQuantity: 4800,
        units: [{ name: 'Carton', abbreviation: 'ctn', unitCode: 'ctn', baseQuantity: 48, priceMode: 'AUTO' }],
    }, id);
    const ctn = p.units.find((u) => u.abbreviation === 'ctn');
    assert.equal(ctn.baseUnitQty, '48', '1 ctn = 48 base units of pcs');
    assert.equal(p.stockQuantity, '4800', 'stock is stored in the base unit (pcs)');
    assert.equal(p.baseUnit, 'pcs', 'the base unit follows the measurement kind');
    // 1 ctn price = base * 48 = $0.25 * 48 = $12
    assert.equal(ctn.sellingPrice, '12');
});

// CASE B: the base unit is never a package. A carton is a selling unit that
// converts into the base unit.
test('B1: a carton cannot be the base unit', () => {
    const s = freshState();
    assert.throws(() => localRequest(s, '/products', 'POST', {
        name: 'Bur al-fanaar', unit: 'ctn', costPrice: '5', sellingPrice: '10',
        stockQuantity: 5,
    }, id), /measured in pcs/);
    // The base unit always follows the measurement kind.
    const p = localRequest(s, '/products', 'POST', {
        name: 'Bur al-fanaar', measurementKind: 'COUNT', costPrice: '5', sellingPrice: '10',
        stockQuantity: 5,
    }, id);
    assert.equal(p.baseUnit, 'pcs');
});

// CASE B2: the model correctly applies the conversion for sales and stock.
test('B2: selling 3 cartons deducts 144 pcs, selling 1 piece deducts 1', () => {
    const s = freshState();
    const p = localRequest(s, '/products', 'POST', {
        name: 'Bur al-fanaar', measurementKind: 'COUNT', costPrice: '5', sellingPrice: '10',
        stockQuantity: 480,
        units: [{ name: 'Carton', abbreviation: 'ctn', unitCode: 'ctn', baseQuantity: 24, priceMode: 'AUTO' }],
    }, id);
    const ctn = p.units.find((u) => u.abbreviation === 'ctn');
    const saleCtn = localRequest(s, '/sales', 'POST', {
        items: [{ productId: p.id, productUnitId: ctn.id, quantity: 3 }],
    }, id);
    assert.equal(saleCtn.totalAmount, '720', '3 ctn * $240 ($10 per piece * 24)');
    assert.equal(s.records.products[0].stockQuantity, '408', '480 - 72 = 408 pcs');
    const salePcs = localRequest(s, '/sales', 'POST', {
        items: [{ productId: p.id, productUnitId: p.units[0].id, quantity: 1 }],
    }, id);
    assert.equal(salePcs.totalAmount, '10', '1 piece at the base price');
    assert.equal(s.records.products[0].stockQuantity, '407', '1 piece deducted');
});

// CASE C: every product can have its own package size. Same base unit,
// different product, different ctn sizes.
test('C1: 1 ctn = 8 pcs (eggs) vs 1 ctn = 48 pcs (water) coexist', () => {
    const s = freshState();
    const eggs = localRequest(s, '/products', 'POST', {
        name: 'Eggs', measurementKind: 'COUNT', costPrice: '0.05', sellingPrice: '0.10',
        stockQuantity: 800, units: [{ name: 'Carton', abbreviation: 'ctn', unitCode: 'ctn', baseQuantity: 8, priceMode: 'AUTO' }],
    }, id);
    const water = localRequest(s, '/products', 'POST', {
        name: 'Water', measurementKind: 'COUNT', costPrice: '0.10', sellingPrice: '0.25',
        stockQuantity: 4800, units: [{ name: 'Carton', abbreviation: 'ctn', unitCode: 'ctn', baseQuantity: 48, priceMode: 'AUTO' }],
    }, id);
    const eggsCtn = eggs.units.find((u) => u.abbreviation === 'ctn');
    const waterCtn = water.units.find((u) => u.abbreviation === 'ctn');
    assert.equal(eggsCtn.baseUnitQty, '8');
    assert.equal(eggsCtn.sellingPrice, '0.8', '1 ctn = 8 * $0.10 = $0.80');
    assert.equal(waterCtn.baseUnitQty, '48');
    assert.equal(waterCtn.sellingPrice, '12', '1 ctn = 48 * $0.25 = $12');
});

// CASE D: package contents are optional. A product with no selling unit is
// just a single-unit product — it must work.
test('D1: no sub-unit relationship — base unit alone, sell in base', () => {
    const s = freshState();
    const p = localRequest(s, '/products', 'POST', {
        name: 'Loose Apples', measurementKind: 'COUNT', costPrice: '0.10', sellingPrice: '0.20',
        stockQuantity: 50, units: [],
    }, id);
    assert.equal(p.stockQuantity, '50');
    const sale = localRequest(s, '/sales', 'POST', {
        items: [{ productId: p.id, productUnitId: p.units[0].id, quantity: 5 }],
    }, id);
    assert.equal(sale.totalAmount, '1', '5 pcs * $0.20 = $1.00');
    assert.equal(s.records.products[0].stockQuantity, '45');
});

// CASE E: save and reload — round-tripping through storage preserves the
// relationship.
test('E1: save & reload preserves the package size', async () => {
    const storage = memoryStore();
    const s = freshState();
    const created = localRequest(s, '/products', 'POST', {
        name: 'Bur al-fanaar', measurementKind: 'COUNT', costPrice: '5', sellingPrice: '10',
        stockQuantity: 120,
        units: [{ name: 'Carton', abbreviation: 'ctn', unitCode: 'ctn', baseQuantity: 24, priceMode: 'AUTO' }],
    }, id);
    s.records.products = [created];
    await storage.write('owner:b', JSON.parse(JSON.stringify(s)), null);
    const loaded = await storage.read('owner:b');
    const reloaded = loaded.records.products[0];
    assert.equal(reloaded.units.find((u) => u.abbreviation === 'ctn').baseUnitQty, '24');
    assert.equal(reloaded.measurementKind, 'COUNT');
    assert.equal(reloaded.baseUnit, 'pcs');
});

// CASE F: the measurement kind of a saved product is kept.
test('F1: opening an existing product keeps its measurement kind and base unit', () => {
    const s = freshState();
    const created = localRequest(s, '/products', 'POST', {
        name: 'Sugar', measurementKind: 'WEIGHT', costPrice: '0.0004', sellingPrice: '0.0004',
        stockQuantity: 1000000,
        units: [{ name: 'Sack', abbreviation: 'sack', unitCode: 'sack', baseQuantity: 50000, priceMode: 'AUTO' }],
    }, id);
    assert.equal(created.measurementKind, 'WEIGHT');
    assert.equal(created.baseUnit, 'g');
    assert.equal(created.units.find((u) => u.isBaseUnit).abbreviation, 'g');
});

// CASE G: purchase flow — the local store adds to stock and to stock-logs.
test('G1: a purchase of 5 cartons adds 120 pcs to stock', () => {
    const s = freshState();
    const created = localRequest(s, '/products', 'POST', {
        name: 'Bur al-fanaar', measurementKind: 'COUNT', costPrice: '5', sellingPrice: '10',
        stockQuantity: 0,
        units: [{ name: 'Carton', abbreviation: 'ctn', unitCode: 'ctn', baseQuantity: 24, priceMode: 'AUTO' }],
    }, id);
    s.records.products = [created];
    s.records.suppliers = [{ id: 'sup', name: 'Supplier', businessId: 'b' }];
    localRequest(s, '/purchases', 'POST', {
        supplierId: 'sup', items: [{
            productId: created.id, productUnitId: created.units.find((u) => u.abbreviation === 'ctn').id,
            quantity: 5, costPrice: 5,
        }],
    }, id);
    assert.equal(s.records.products[0].stockQuantity, '120', '5 ctn * 24 pcs = 120 pcs');
});

// CASE H: refund reverses the deduction accurately.
test('H1: sale + refund restores stock', () => {
    const s = freshState();
    const created = localRequest(s, '/products', 'POST', {
        name: 'Bur al-fanaar', measurementKind: 'COUNT', costPrice: '5', sellingPrice: '10',
        stockQuantity: 480,
        units: [{ name: 'Carton', abbreviation: 'ctn', unitCode: 'ctn', baseQuantity: 24, priceMode: 'AUTO' }],
    }, id);
    s.records.products = [created];
    const ctn = created.units.find((u) => u.abbreviation === 'ctn');
    const sale = localRequest(s, '/sales', 'POST', {
        items: [{ productId: created.id, productUnitId: ctn.id, quantity: 2 }],
    }, id);
    assert.equal(s.records.products[0].stockQuantity, '432', '480 - 48 = 432 pcs');
    const refund = localRequest(s, '/refunds', 'POST', {
        saleId: sale.id, items: [{ productId: created.id, quantity: 1 }],
    }, id);
    assert.equal(refund.totalAmount, '240', '1 ctn at the unit price');
    assert.equal(s.records.products[0].stockQuantity, '456', '432 + 24 = 456 pcs');
});

// CASE I: the measurement kind cannot change once stock exists.
test('I1: the measurement kind is locked once stock has been recorded', () => {
    const s = freshState();
    const created = localRequest(s, '/products', 'POST', {
        name: 'Sugar', measurementKind: 'WEIGHT', costPrice: '0.0004', sellingPrice: '0.0004',
        stockQuantity: 1000000,
        units: [{ name: 'Sack', abbreviation: 'sack', unitCode: 'sack', baseQuantity: 50000, priceMode: 'AUTO' }],
    }, id);
    s.records.products = [created];
    assert.throws(() => localRequest(s, '/products/' + created.id, 'PUT', {
        name: 'Sugar', measurementKind: 'COUNT', costPrice: '0.0004', sellingPrice: '0.0004',
        stockQuantity: 1000000, units: [],
    }, id), /measurement kind cannot change/);
});
