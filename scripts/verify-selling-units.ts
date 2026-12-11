import 'dotenv/config';
import assert from 'node:assert/strict';
import { prisma } from '../src/lib/prisma';
import { createProduct, updateProduct, adjustStock } from '../src/controllers/productController';
import { PurchaseController } from '../src/controllers/purchaseController';
import { SaleController } from '../src/controllers/saleController';
import { RefundController } from '../src/controllers/refundController';
import { StockTransferController } from '../src/controllers/stockTransferController';
import { UnitController } from '../src/controllers/unitController';
import { formatBaseStock } from '../src/services/unitConversion';
import {productUnitLabel} from '@najax/shared/unit-policy';
async function main(){
 const connection=new URL(process.env.DATABASE_URL!);connection.searchParams.set('connect_timeout','60');connection.searchParams.set('pool_timeout','60');connection.searchParams.set('connection_limit','1');process.env.DATABASE_URL=connection.toString();
 const business=await prisma.business.create({data:{name:'Unit verification (temporary)'}});
 const branch=await prisma.branch.create({data:{businessId:business.id,name:'Test',isMain:true}});
 const user=await prisma.user.create({data:{email:`units-${Date.now()}@example.invalid`,activeBusinessId:business.id}});
 const supplier=await prisma.supplier.create({data:{businessId:business.id,name:'Test supplier'}});
 const identity:any={id:user.id,activeBusinessId:business.id,activeBranchId:branch.id,role:'OWNER'};
 async function call(handler:any,body:any,id?:string,expected=201){let status=200,data:any;const res:any={status(v:number){status=v;return this;},json(v:any){data=v;return this;},send(){return this;}};await handler({user:identity,body:{branchId:branch.id,...body},params:{id},query:{}},res);assert.equal(status,expected,JSON.stringify(data));return data;}
 async function stock(id:string,expected:number){const p=await prisma.product.findUniqueOrThrow({where:{id},include:{inventoryLevels:true,units:true}});assert.equal(Number(p.stockQuantity),expected);assert.equal(Number(p.inventoryLevels[0].stockQuantity),expected);return p;}
 try{
  await UnitController.seedDefaultUnits(business.id);
  const catalog=await call(UnitController.getUnits,{},undefined,200);assert(!('unitCount' in catalog[0]));assert.equal(catalog.find((u:any)=>u.code==='kg').measurementType,'WEIGHT');
  const rows=[{name:'Box',abbreviation:'box',conversionQuantity:12,conversionUnitCode:'pcs',priceMode:'AUTO',quantityKind:'COUNT'},{name:'Dozen',abbreviation:'doz',baseUnitQty:12,costPrice:2,sellingPrice:3,quantityKind:'COUNT'},{name:'Carton',abbreviation:'ctn',conversionQuantity:8,conversionUnitCode:'box',priceMode:'AUTO',quantityKind:'COUNT'}];
  const product=await call(createProduct,{name:'96-piece carton',measurementKind:'COUNT',costPrice:0.2,sellingPrice:0.25,stockQuantity:0,units:rows});
  const purchase=await call(PurchaseController.createPurchase,{supplierId:supplier.id,items:[{productId:product.id,unitName:'Carton',quantity:5,costPrice:18}]});
  assert.equal(String(purchase.items[0].baseQty),'480');assert.equal(String(purchase.items[0].unitCostPrice),'18');assert.equal(String(purchase.totalAmount),'90');
  await call(SaleController.createSale,{totalAmount:9,items:[{productId:product.id,unitName:'Dozen',quantity:3,price:3,baseQty:999}]});
  const remaining=await stock(product.id,444);assert.match(formatBaseStock(remaining,444),/4 Cartons.*60 pcs/);
  assert.equal(String(product.units.find((u:any)=>u.name==='Carton').sellingPrice),'24');assert.equal(String(product.units.find((u:any)=>u.name==='Dozen').sellingPrice),'3');
  console.log('PASS automatic prices and chained conversion: 5 cartons × 96 − 3 dozen = 444 pieces');
  const p48=await call(createProduct,{name:'48-piece carton',measurementKind:'COUNT',costPrice:0.2,sellingPrice:0.25,stockQuantity:144,units:[{name:'Carton',abbreviation:'ctn',unitCode:'ctn',baseQuantity:48,costPrice:9,sellingPrice:12,priceMode:'MANUAL'}]});
  const carton=p48.units.find((u:any)=>!u.isBaseUnit);assert.equal(productUnitLabel(carton,p48.units.find((u:any)=>u.isBaseUnit)),'Carton (48 pcs)');
  const sold=await call(SaleController.createSale,{totalAmount:12,items:[{productId:p48.id,productUnitId:carton.id,quantity:1,price:12}]});await stock(p48.id,96);assert.equal(String(sold.items[0].unitMultiplier),'48');
  for(const q of [0.5,0.25,0.125]){await call(SaleController.createSale,{items:[{productId:p48.id,unitName:'Carton',quantity:q,price:12}]},undefined,400);await call(PurchaseController.createPurchase,{supplierId:supplier.id,items:[{productId:p48.id,unitName:'Carton',quantity:q,costPrice:9}]},undefined,400);await call(adjustStock,{unitName:'Carton',adjustment:q},p48.id,400);}
  await call(SaleController.createSale,{items:[{productId:p48.id,unitName:'Carton',quantity:1,price:0.25}]},undefined,400);
  await call(updateProduct,{costPrice:0.2,sellingPrice:0.25,measurementKind:'COUNT',units:[{...carton,baseQuantity:24,sellingPrice:10,costPrice:5,priceMode:'MANUAL'}]},p48.id,200);
  const refund=await call(RefundController.processRefund,{saleId:sold.id,items:[{saleItemId:sold.items[0].id,quantity:1}]});assert.equal(String(refund.totalAmount),'12');assert.equal(String(refund.items[0].baseQty),'48');await stock(p48.id,144);
  await call(RefundController.processRefund,{saleId:sold.id,items:[{saleItemId:sold.items[0].id,quantity:1}]},undefined,400);
  const discounted=await call(SaleController.createSale,{totalAmount:8,items:[{productId:p48.id,unitName:'Carton',quantity:1,price:8,discountPercentage:20}]});await stock(p48.id,120);assert.equal(String(discounted.items[0].unitSellingPrice),'10');
  console.log('PASS carton pricing, backend whole quantities, price spoof rejection, discounted carton and historical refund');
  for(const [kind,packName,packCode,packBase,stockBase,looseQty,perBase] of [
    ['WEIGHT','Sack','sack',50000,10000,500,0.03],
    ['VOLUME','Jerrycan','jerrycan',20000,10000,250,0.004],
  ] as const){
    // Stock is kept in the smallest unit of the kind: grams or millilitres.
    const looseName=kind==='WEIGHT'?'Kilo':'Litre';
    const looseUnit=kind==='WEIGHT'?{name:'Kilo',abbreviation:'kilo',unitCode:'kg',quantity:1,priceMode:'AUTO'}:{name:'Litre',abbreviation:'litre',unitCode:'L',quantity:1,priceMode:'AUTO'};
    const pack={name:packName,abbreviation:packCode,unitCode:packCode,baseQuantity:packBase,priceMode:'MANUAL',costPrice:perBase*packBase,sellingPrice:perBase*packBase};
    const measured=await call(createProduct,{name:'Measured '+kind,measurementKind:kind,costPrice:perBase,sellingPrice:perBase,stockQuantity:stockBase,units:[looseUnit,pack]});
    // A loose sale: 500 g (or 250 ml) at the price per base unit.
    await call(SaleController.createSale,{totalAmount:looseQty*perBase,items:[{productId:measured.id,unitName:looseName,quantity:kind==='WEIGHT'?0.5:0.25,price:perBase*1000}]});
    await stock(measured.id,stockBase-looseQty);
    // A package is only ever sold whole.
    await call(SaleController.createSale,{items:[{productId:measured.id,unitName:packName,quantity:0.5,price:perBase*packBase}]},undefined,400);
    // Receiving a package adds it in base units and re-prices the cost.
    await call(PurchaseController.createPurchase,{supplierId:supplier.id,items:[{productId:measured.id,unitName:packName,quantity:1,costPrice:perBase*packBase}]});
    await stock(measured.id,stockBase-looseQty+packBase);
    console.log('PASS '+kind+': loose sale, whole packages, purchase in the package unit');
  }
  const destination=await prisma.branch.create({data:{businessId:business.id,name:'Destination'}});
  await call(StockTransferController.create,{fromBranchId:branch.id,toBranchId:destination.id,items:[{productId:p48.id,unitName:'Carton',quantity:0.5}]},undefined,400);
  const transfer=await call(StockTransferController.create,{fromBranchId:branch.id,toBranchId:destination.id,items:[{productId:p48.id,unitName:'Carton',quantity:1}]});await call(StockTransferController.complete,{},transfer.id,200);await stock(p48.id,96);
  const clone=await prisma.product.findFirstOrThrow({where:{sourceProductId:p48.id,branchId:destination.id},include:{units:true}});assert.equal(String(clone.stockQuantity),'24');assert.equal(String(clone.units.find(u=>u.name==='Carton')?.sellingPrice),'10');
  await call(SaleController.createSale,{branchId:destination.id,items:[{productId:p48.id,quantity:1,price:0.25}]},undefined,400);
  identity.activeBusinessId='wrong-business';await call(adjustStock,{adjustment:1},p48.id,400);identity.activeBusinessId=business.id;
  await prisma.productUnit.update({where:{id:carton.id},data:{sellingPrice:null}});await call(SaleController.createSale,{items:[{productId:p48.id,unitName:'Carton',quantity:1,price:0.25}]},undefined,400);await stock(p48.id,96);
  console.log('PASS transfer preserves units; branch/tenant isolation; missing carton price blocks sale');
 }finally{
  await prisma.$transaction(async tx=>{await tx.auditLog.deleteMany({where:{businessId:business.id}});await tx.notification.deleteMany({where:{businessId:business.id}});await tx.stockTransfer.deleteMany({where:{businessId:business.id}});await tx.refund.deleteMany({where:{businessId:business.id}});await tx.sale.deleteMany({where:{businessId:business.id}});await tx.inventoryLot.deleteMany({where:{product:{businessId:business.id}}});await tx.purchaseItem.deleteMany({where:{purchase:{businessId:business.id}}});await tx.purchase.deleteMany({where:{businessId:business.id}});await tx.product.deleteMany({where:{businessId:business.id}});await tx.supplier.delete({where:{id:supplier.id}});await tx.business.delete({where:{id:business.id}});await tx.user.delete({where:{id:user.id}});},{timeout:60000,maxWait:30000});
 }
}
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>prisma.$disconnect());
