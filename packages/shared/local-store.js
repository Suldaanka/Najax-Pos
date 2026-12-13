const Decimal = require('decimal.js');
const {resolveUnitDrafts,resolveProductUnit,validateQuantity,quantityToBase,toBaseQuantity,saleLine,productKind,baseUnitDraft,costPerBaseUnit,looseUnit,purchaseUnitRow} = require('./unit-policy');
const {measurementKind,baseUnitForKind,unitForCode,kindForUnitCode} = require('./measurement');
const {buildDashboard,dashboardRange} = require('./dashboard');
const {PLAN_LIMITS} = require('./plans');
const {normalizeLoan} = require('./loan-history');
const {can,capabilityFor,seesAllBranches,deniedMessage} = require('./permissions');
const dec = value => new Decimal(value == null ? 0 : String(value));
// A line may name one of the product's own units, or a loose amount typed at
// the till — 1.5 kg of sugar, 750 ml of oil.
const resolveSaleUnit=(product,key)=>{try{return resolveProductUnit(product,key);}catch(error){const purchase=purchaseUnitRow(product);const requested=String(key||'').trim().toLowerCase();if(purchase&&(requested===purchase.name.toLowerCase()||requested===purchase.abbreviation.toLowerCase()))return purchase;try{return looseUnit(product,String(key||''));}catch{throw error;}}};
const clone = value => JSON.parse(JSON.stringify(value));
const tables = ['products','units','categories','customers','suppliers','expenses','expense-categories','recurring-expenses','sales','purchases','refunds','loans','stock-logs','held-carts','branches','stock-transfers','exchange-rates'];
function newState(scope) { return {version:1,scope,records:Object.fromEntries(tables.map(t=>[t,[]])),outbox:[],cache:{},revision:0}; }
function route(url) { const [path,query=''] = url.replace(/^\/api(?=\/)/,'').split('?');return {parts:path.split('/').filter(Boolean).map(decodeURIComponent),query:new URLSearchParams(query)}; }
function isLocalRoute(url) { const {parts} = route(url); return tables.includes(parts[0]) || ['inventory','dashboard','upload','offline'].includes(parts[0]); }
function isCloud(usage, now=Date.now()) {
  if(!usage)return false;
  // The server states the entitlement directly. Trust it — deriving it a second
  // time here is how a business on a paid plan ended up keeping every record
  // on the device instead of in the database.
  if(typeof usage.cloudStorage==='boolean')return usage.cloudStorage;
  if(typeof usage.storageMode==='string')return usage.storageMode==='CLOUD';
  if(!usage.plan||usage.plan==='FREE')return false;
  if(usage.status&&usage.status!=='ACTIVE')return false;
  // A paid plan with no end date is still paid. The server owns the dates.
  if(!usage.expiryDate)return true;
  return new Date(usage.expiryDate).getTime()>now;
}
function localRequest(state, url, method='GET', input={}, makeId) {
  method=method.toUpperCase(); const data=clone(input||{}), {parts,query}=route(url), scope=state.scope;
  let table=parts[0], id=parts[1], action=parts[2];
  if(table==='inventory'){table=parts[1];id=parts[2];action=parts[3];}
  // The roles that see every branch. Everyone else works in their own branch.
  const admin=seesAllBranches(scope.role);
  const branch = table==='loans' && query.get('allBranches')==='true' ? (admin ? 'all' : scope.memberBranchId) : data.branchId || query.get('branchId') || scope.activeBranchId || state.records.branches.find(b=>b.isMain)?.id || scope.memberBranchId;
  const businessId = scope.businessId;
  if (data.businessId && data.businessId!==businessId || query.get('businessId') && query.get('businessId')!==businessId) throw new Error('Business does not match the active workspace');
  if(!admin && (!scope.memberBranchId || branch && branch!==scope.memberBranchId)) throw new Error('You can only access your assigned branch');
  if(branch && branch!=='all' && !state.records.branches.some(b=>b.id===branch)) throw new Error('Branch is unavailable on this device');
  const scoped=(t,all=false)=> (state.records[t]||[]).filter(r=>!r.businessId || r.businessId===businessId).filter(r=>!r.branchId || ((all||!branch||branch==='all') && admin) || r.branchId===branch);
  const find=(t,key)=>{const r=scoped(t).find(r=>r.id===key);if(!r)throw Object.assign(new Error('Record not found in this business and branch'),{status:404});return r;};
  const stamp=()=>({id:makeId(),businessId,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()});
  const enrich=(t,r)=>{
    const result=clone(r);
    if(r.branchId)result.branch=state.records.branches.find(b=>b.id===r.branchId)||r.branch||null;
    if(t==='products'){result.category=state.records.categories.find(c=>c.id===r.categoryId)||null;result.unitRef=state.records.units.find(u=>u.id===r.unitId)||null;result.image=result.imageUrl;}
    if(r.items)result.items=r.items.map(i=>({...i,product:state.records.products.find(p=>p.id===i.productId)||i.product||null}));
    if(r.customerId)result.customer=state.records.customers.find(c=>c.id===r.customerId);
    if(r.supplierId)result.supplier=state.records.suppliers.find(c=>c.id===r.supplierId);
    if(t==='loans'){
      const sale=scoped('sales',true).find(s=>s.id===r.saleId);
      Object.assign(result,normalizeLoan(r,sale));
      if(sale)result.sale=enrich('sales',sale);
    }
    return result;
  };
  if(method==='GET') {
    if(table==='dashboard')return buildDashboard(Object.fromEntries(['products','sales','expenses','refunds','loans','customers'].map(t=>[t,scoped(t)])),dashboardRange(query.get('from')||undefined,query.get('to')||undefined));
    // The workspace snapshot. On a Free plan the records live on this device, so
    // the bootstrap has to be answered from the local state instead of the
    // server copy, otherwise the app would show an empty business.
    if(table==='offline'&&id==='bootstrap')return {scope:clone(state.scope),usage:clone(state.usage),business:clone(state.business),records:clone(state.records)};
    if(!state.records[table])throw new Error('This page is not available offline');
    if(table==='products'&&id==='barcode'){const p=scoped('products').find(p=>p.barcode===action||p.units?.some(u=>u.barcode===action));if(!p)throw new Error('Barcode not found');return {...enrich(table,p),matchedUnit:p.units.find(u=>u.barcode===action)};}
    if(table==='products'&&id==='shared-catalog')return scoped('products',true).map(p=>enrich(table,p));
    if(table==='products'&&action==='inventory'){const p=find(table,id);return [{branchId:p.branchId,stockQuantity:p.stockQuantity,branch:state.records.branches.find(b=>b.id===p.branchId)}];}
    if(table==='stock-logs'&&id)return scoped(table).filter(r=>r.productId===id).map(r=>enrich(table,r));
    if(id){
      if(table==='sales'){
        const key=id.replace(/^#/, '').toLowerCase();const exact=scoped(table).find(r=>r.id.toLowerCase()===key);
        const matches=exact?[exact]:key.length>=6?scoped(table).filter(r=>r.id.toLowerCase().endsWith(key)):[];
        if(matches.length!==1)throw new Error(matches.length?'Receipt number is ambiguous. Enter the full sale ID.':'Sale not found');
        return enrich(table,matches[0]);
      }
      return enrich(table,find(table,id));
    }
    let list=scoped(table).map(r=>enrich(table,r)).sort((a,b)=>String(b.createdAt||'').localeCompare(String(a.createdAt||'')));
    if(table==='loans'){if(query.get('customerId'))list=list.filter(l=>l.customerId===query.get('customerId'));if(query.get('status'))list=list.filter(l=>l.status===query.get('status'));const page=Math.max(1,Number(query.get('page')||1)),size=Math.min(100,Math.max(1,Number(query.get('pageSize')||20)));return {data:list.slice((page-1)*size,page*size),meta:{total:list.length,page,pageSize:size,totalPages:Math.ceil(list.length/size)}};}
    return list;
  }
  // The same rules the server applies, from the shared matrix. A change the
  // server would refuse is refused here too, so the device never queues an
  // operation that can only fail later during a replay.
  const capability=capabilityFor(table,method,action);
  if(capability && !can(scope.role,capability))throw new Error(deniedMessage(scope.role,capability));
  const writeRow=(t,row)=>{const i=state.records[t].findIndex(r=>r.id===row.id);if(i<0)state.records[t].push(row);else state.records[t][i]=row;return enrich(t,row);};
  const move=(p,qty,type,ref,unit,quantity)=>{const after=dec(p.stockQuantity).plus(qty);if(after.lt(0))throw new Error('Insufficient stock for '+p.name);p.stockQuantity=after.toString();p.updatedAt=new Date().toISOString();state.records['stock-logs'].push({...stamp(),branchId:p.branchId,productId:p.id,quantity:String(qty),type,reference:ref,unitName:unit?.name,unitMultiplier:unit?.baseUnitQty,selectedQuantity:String(quantity??qty),quantityKind:unit?.quantityKind,baseUnitName:p.baseUnit,balanceAfter:after.toString()});};
  if(table==='upload'&&method==='POST'){if(typeof data.image!=='string'||!data.image.startsWith('data:image/'))throw new Error('Choose a local image');return {url:data.image,secure_url:data.image};}
  if(table==='products'&&action==='adjust-stock'){
    const p=find(table,id), unit=resolveProductUnit(p,data.productUnitId||data.unitName);
    const qty=data.stockQuantity!=null?validateQuantity(data.stockQuantity,resolveProductUnit(p),{allowZero:true}).minus(p.stockQuantity):quantityToBase(p,data.adjustment,unit.id,{signed:true,allowZero:true});
    move(p,qty,'ADJUSTMENT',data.reason,unit,data.adjustment);return enrich(table,p);
  }
  if((table==='stock-transfers'||table==='branches'&&id==='transfer')&&method==='POST'){
    let transfer=table==='stock-transfers'&&id?state.records['stock-transfers'].find(t=>t.id===id):null;
    if(id&&table==='stock-transfers'&&!transfer)throw new Error('Transfer not found');
    if(!transfer){
      if(data.fromBranchId===data.toBranchId||![data.fromBranchId,data.toBranchId].every(id=>state.records.branches.some(b=>b.id===id)))throw new Error('Select different branches in this business');
      const items=table==='branches'?[data]:data.items;if(!Array.isArray(items)||!items.length)throw new Error('Select transfer products');
      transfer={...stamp(),fromBranchId:data.fromBranchId,toBranchId:data.toBranchId,status:'PENDING',items:items.map(item=>{const p=state.records.products.find(p=>p.id===item.productId&&p.branchId===data.fromBranchId);const u=resolveSaleUnit(p,item.productUnitId||item.unitName);return {id:makeId(),productId:p.id,productUnitId:u.id,unitName:u.name,quantity:String(item.quantity),baseQty:toBaseQuantity(p,u,item.quantity).toString(),unitMultiplier:String(u.baseUnitQty),quantityKind:u.quantityKind,baseUnitName:p.baseUnit};})};
      state.records['stock-transfers'].push(transfer);
    }
    if(action==='approve'){if(transfer.status!=='PENDING')throw new Error('Transfer is not pending');transfer.status='APPROVED';}
    if(action==='cancel'){if(['COMPLETED','CANCELLED'].includes(transfer.status))throw new Error('Transfer cannot be cancelled');transfer.status='CANCELLED';}
    if(table==='branches'||action==='complete'){
      if(!['PENDING','APPROVED','IN_TRANSIT'].includes(transfer.status))throw new Error('Transfer cannot be completed');
      for(const item of transfer.items){const p=state.records.products.find(p=>p.id===item.productId&&p.branchId===transfer.fromBranchId);if(!p||p.unitConfigIssue||p.baseUnit!==item.baseUnitName)throw new Error('Source unit configuration changed');
        validateQuantity(item.quantity,{name:item.unitName,quantityKind:item.quantityKind});
        let target=state.records.products.find(t=>t.sourceProductId===p.id&&t.branchId===transfer.toBranchId);
        if(!target){target={...clone(p),...stamp(),branchId:transfer.toBranchId,sourceProductId:p.id,sourceBranchId:p.branchId,stockQuantity:'0',barcode:null,units:p.units.map(u=>({...u,id:makeId(),barcode:null}))};state.records.products.push(target);}
        if(target.baseUnit!==p.baseUnit||target.unitConfigIssue)throw new Error('Destination base unit differs');
        const q=dec(item.quantity).times(item.unitMultiplier),u={name:item.unitName,baseUnitQty:item.unitMultiplier,quantityKind:item.quantityKind};move(p,q.neg(),'TRANSFER',transfer.id,u,item.quantity);move(target,q,'TRANSFER',transfer.id,u,item.quantity);
      }transfer.status='COMPLETED';transfer.completedAt=new Date().toISOString();
    }
    return clone(transfer);
  }
  if(table==='products'&&id==='import-shared'||table==='branches'&&action==='import-products'){
    const targetBranch=table==='branches'?id:branch;const items=table==='branches'?data.items:[{productId:data.sourceProductId,openingStock:data.openingStock}];
    if(!state.records.branches.some(b=>b.id===targetBranch))throw new Error('Destination branch not found');
    const imported=items.map(item=>{const source=state.records.products.find(p=>p.id===item.productId);if(!source)throw new Error('Source product not found');if(state.records.products.some(p=>p.sourceProductId===source.id&&p.branchId===targetBranch))throw new Error('Product already imported');const p={...clone(source),...stamp(),sourceProductId:source.id,sourceBranchId:source.branchId,branchId:targetBranch,stockQuantity:validateQuantity(item.openingStock||0,resolveProductUnit(source),{allowZero:true}).toString(),barcode:null,units:source.units.map(u=>({...u,id:makeId(),barcode:null}))};state.records.products.push(p);return enrich('products',p);});return table==='products'?imported[0]:{products:imported};
  }
  if(table==='products'&&['POST','PUT','PATCH'].includes(method)){
    const existing=id?find(table,id):null;
    if(!existing && !isCloud(state.usage) && state.records.products.length>=PLAN_LIMITS.FREE.maxProducts)throw new Error('Free product limit reached');
    const p={...existing,...data,...(!existing?stamp():{}),businessId,branchId:existing?.branchId||branch};
    if(!p.name?.trim()||!p.branchId)throw new Error('Product name and branch are required');
    const kind=measurementKind(p.measurementKind??existing?.measurementKind);
    const baseCode=baseUnitForKind(kind);
    // A client that still sends the old base unit is out of date: its stock
    // number would be read in the wrong unit.
    if(data.unit&&String(data.unit).toLowerCase()!==baseCode.toLowerCase())throw new Error(`This product is measured in ${baseCode}. Reload it and save it again.`);
    const movements=existing?state.records['stock-logs'].filter(l=>l.productId===existing.id).length:0;
    // The measurement kind and the base unit it implies are fixed once stock exists.
    if(existing&&(measurementKind(existing.measurementKind)!==kind||existing.baseUnit&&existing.baseUnit!==baseCode)){
      if(Number(existing.stockQuantity)!==0||movements>0)throw new Error('The measurement kind cannot change after stock has been recorded. Create a new product for a different measurement.');
    }
    const catalogueKind=u=>u.measurementType||(u.category==='Weight'?'WEIGHT':u.category==='Volume'?'VOLUME':'COUNT');
    const additional=(data.units??existing?.units?.filter(u=>!u.isBaseUnit)??[]).map(u=>{
      const saved=state.records.units.find(s=>s.id===u.catalogueUnitId||s.code===u.abbreviation||s.code===u.unitCode);
      const unitCode=u.unitCode||saved?.code||u.abbreviation;
      const savedKind=saved?catalogueKind(saved):null;
      if(savedKind&&savedKind!==kind&&savedKind!=='COUNT')throw new Error(`A ${kind.toLowerCase()} product cannot use the ${saved.name} unit`);
      const builtIn=unitForCode(kind,unitCode);
      const quantityKind=builtIn?(builtIn.packaging?'COUNT':kind):(savedKind==='COUNT'?'COUNT':kind);
      return {...u,name:u.name||saved?.name||unitCode,abbreviation:u.abbreviation||saved?.code||unitCode,unitCode,quantityKind};
    });
    p.units=resolveUnitDrafts(baseUnitDraft(kind,{costPrice:p.costPrice,sellingPrice:p.sellingPrice,barcode:p.barcode}),additional,{kind}).map(u=>({...u,id:existing?.units?.find(old=>old.abbreviation===u.abbreviation)?.id||makeId(),productId:p.id}));
    p.stockQuantity=validateQuantity(p.stockQuantity??0,p.units[0],{allowZero:true}).toString();
    p.measurementKind=kind;p.baseUnit=baseCode;
    p.unitId=state.records.units.find(u=>u.code===baseCode)?.id||null;
    p.purchaseUnitName=p.purchaseUnitName||null;
    p.purchaseUnitQuantity=p.purchaseUnitQuantity!=null&&p.purchaseUnitQuantity!==''?String(p.purchaseUnitQuantity):null;
    if(existing?.unitConfigIssue&&!data.confirmUnitReview)throw new Error(existing.unitConfigIssue);p.unitConfigIssue=null;
    const codes=p.units.map(u=>u.barcode).filter(Boolean);if(codes.some(code=>state.records.products.some(other=>other.id!==p.id&&other.units?.some(u=>u.barcode===code))))throw new Error('Barcode already used');
    return writeRow(table,p);
  }
  if((table==='sales'||table==='purchases')&&method==='POST'){
    if(!Array.isArray(data.items)||!data.items.length)throw new Error('Select at least one product');
    const record={...stamp(),branchId:branch,staffId:scope.userId,customerId:data.customerId==='cash'?null:data.customerId,supplierId:data.supplierId,paymentMethod:String(data.paymentMethod||'CASH').toUpperCase(),discountPercentage:String(data.discountPercentage||0),date:data.date||new Date().toISOString(),items:[]};
    if(table==='purchases')find('suppliers',data.supplierId);
    let total=dec(0);const discount=dec(data.discountPercentage);if(discount.lt(0)||discount.gt(100))throw new Error('Discount must be between 0 and 100');
    for(const item of data.items){const p=find('products',item.productId),u=resolveSaleUnit(p,item.productUnitId||item.unitId||item.unitName||item.unit);if(p.branchId!==branch)throw new Error('Product belongs to another branch');
      const q=validateQuantity(item.quantity,u),baseQty=toBaseQuantity(p,u,q),line=table==='sales'?saleLine(u,q,item.discountPercentage||0):{price:dec(item.costPrice),listPrice:dec(item.costPrice),discountPercentage:dec(0)};
      if(!line.price.isFinite()||line.price.lt(0))throw new Error('Invalid price');if(table==='sales'&&item.price!=null&&!line.price.eq(item.price))throw new Error('Unit price changed. Refresh the product');
      const snapshot={id:makeId(),productId:p.id,productUnitId:u.id,unitId:u.id,unitName:u.name,quantity:q.toString(),baseQty:baseQty.toString(),unitMultiplier:String(u.baseUnitQty),quantityKind:u.quantityKind,baseUnitName:p.baseUnit,price:line.price.toString(),unitSellingPrice:line.listPrice.toString(),discountPercentage:line.discountPercentage.toString(),unitCostPrice:line.price.toString(),costPrice:line.price.div(u.baseUnitQty).toString()};
      record.items.push(snapshot);total=total.plus(q.times(line.price));move(p,table==='sales'?baseQty.neg():baseQty,table==='sales'?'SALE':'PURCHASE',record.id,u,q);
    }
    total=total.times(dec(1).minus(discount.div(100))).toDecimalPlaces(2);if(data.totalAmount!=null&&!total.eq(data.totalAmount))throw new Error('Total does not match unit prices');record.totalAmount=total.toString();record.paidAmount=total.toString();record.type='CASH';
    if(record.paymentMethod==='LOAN'){const customer=find('customers',record.customerId);record.type='LOAN';record.paidAmount=Decimal.min(total,Decimal.max(0,dec(data.paidAmount))).toString();state.records.loans.push({...stamp(),branchId:branch,customerId:customer.id,saleId:record.id,totalAmount:total.toString(),paidAmount:record.paidAmount,status:dec(record.paidAmount).eq(total)?'PAID':dec(record.paidAmount).gt(0)?'PARTIAL':'PENDING',items:clone(record.items)});}
    return writeRow(table,record);
  }
  if(table==='refunds'&&method==='POST'){
    const sale=find('sales',data.saleId);if(!Array.isArray(data.items)||!data.items.length)throw new Error('Select original sale lines');
    const refund={...stamp(),branchId:sale.branchId,saleId:sale.id,reason:data.reason,items:[],totalAmount:'0'};
    for(const input of data.items){const matches=sale.items.filter(i=>input.saleItemId?i.id===input.saleItemId:i.productId===input.productId);if(matches.length!==1)throw new Error('Select the exact original sale line');const line=matches[0];
      if(!line.baseUnitName||!line.quantityKind||!line.unitMultiplier)throw new Error('Legacy sale conversion needs review');
      const previous=[...state.records.refunds.filter(r=>r.saleId===sale.id).flatMap(r=>r.items),...refund.items].filter(i=>i.saleItemId===line.id);
      const q=validateQuantity(input.quantity,{name:line.unitName,quantityKind:line.quantityKind});if(previous.reduce((n,r)=>n.plus(r.quantity),q).gt(line.quantity))throw new Error('Refund exceeds original quantity');
      const price=dec(line.price).times(dec(1).minus(dec(sale.discountPercentage).div(100))),amountLeft=price.times(line.quantity).toDecimalPlaces(2).minus(previous.reduce((n,r)=>n.plus(r.amount),dec(0))),amount=Decimal.min(amountLeft,q.times(price).toDecimalPlaces(2)),baseQty=q.times(line.unitMultiplier);
      refund.items.push({...clone(line),id:makeId(),saleItemId:line.id,quantity:q.toString(),baseQty:baseQty.toString(),amount:amount.toString(),unitPrice:price.toString()});refund.totalAmount=dec(refund.totalAmount).plus(amount).toString();move(find('products',line.productId),baseQty,'RETURN',sale.id,{...line,name:line.unitName,baseUnitQty:line.unitMultiplier},q);
    }return writeRow(table,refund);
  }
  if(table==='loans'&&action==='payments'){
    const loan=find(table,id),normalized=normalizeLoan(loan,scoped('sales',true).find(s=>s.id===loan.saleId)),amount=dec(data.amount);
    if(!amount.isFinite()||amount.lte(0)||amount.plus(normalized.paidAmount).gt(normalized.totalAmount))throw new Error('Invalid payment amount');
    Object.assign(loan,normalized);delete loan.payments;
    loan.paidAmount=amount.plus(loan.paidAmount).toString();loan.status=dec(loan.paidAmount).eq(loan.totalAmount)?'PAID':'PARTIAL';
    loan.items.push({...stamp(),amount:amount.toString(),type:'PAYMENT',note:data.note});
    if(data.nextPaymentDate)loan.nextPaymentDate=data.nextPaymentDate;
    return enrich(table,loan);
  }
  if(['sales','purchases'].includes(table)&&method==='DELETE'){
    const record=find(table,id);if(table==='sales'&&state.records.refunds.some(r=>r.saleId===id))throw new Error('Sale has refunds');
    for(const item of record.items){if(item.baseQty==null||!item.baseUnitName)throw new Error('Historical conversion needs review');const p=find('products',item.productId);if(p.baseUnit!==item.baseUnitName)throw new Error('Base unit changed');move(p,dec(item.baseQty).times(table==='sales'?1:-1),'ADJUSTMENT',record.id,null,item.quantity);}
    state.records[table]=state.records[table].filter(r=>r.id!==id);return null;
  }
  if(['sales','purchases','refunds','stock-logs','stock-transfers'].includes(table))throw new Error('This operation needs an online manager review');
  if(!state.records[table])throw new Error('This operation is unavailable offline');
  if(method==='DELETE'){find(table,id);if(table==='units'&&state.records.products.some(p=>p.units?.some(u=>u.abbreviation===find(table,id).code)))throw new Error('Unit is used by products');if(table==='products'&&['sales','purchases','refunds'].some(t=>state.records[t].some(r=>r.items?.some(i=>i.productId===id))))throw new Error('Product has transaction history');state.records[table]=state.records[table].filter(r=>r.id!==id);return {ok:true};}
  const existing=id?find(table,id):null;const row={...existing,...data,...(!existing?stamp():{}),businessId};
  if(table==='branches'){if(!existing&&!isCloud(state.usage)&&state.records.branches.length>=1)throw new Error('Free plan supports one branch');row.isMain=existing?.isMain||state.records.branches.length===0;}
  if(['expenses','customers','loans','held-carts'].includes(table))row.branchId=existing?.branchId||branch;
  if(table==='units'){if(action==='toggle-active')row.isActive=!existing.isActive;else if(!row.name?.trim()||!row.code?.trim()||!['COUNT','WEIGHT','VOLUME'].includes(row.measurementType))throw new Error('Unit name, code and measurement are required');if(state.records.units.some(u=>u.id!==row.id&&(u.code.toLowerCase()===row.code.toLowerCase()||u.name.toLowerCase()===row.name.toLowerCase())))throw new Error('Unit name or code already used');row.category=row.measurementType==='WEIGHT'?'Weight':row.measurementType==='VOLUME'?'Volume':'Quantity';row.isActive??=true;}
  if(table==='expenses'){const amount=dec(row.amount);if(!amount.isFinite()||amount.lte(0))throw new Error('Expense must be positive');row.amount=amount.toString();row.date ||= new Date().toISOString();}
  return writeRow(table,row);
}
module.exports = {newState,localRequest,isLocalRoute,isCloud,tables};
