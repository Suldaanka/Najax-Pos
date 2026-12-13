const test = require('node:test');
const assert = require('node:assert/strict');
const {newState, localRequest} = require('./local-store');
const {normalizeLoan} = require('./loan-history');
let sequence = 0;
const id = () => 'loan-test-' + ++sequence;
function fixture() {
  const state = newState({userId:'owner', businessId:'shop', role:'OWNER', activeBranchId:'main'});
  state.records.branches = [{id:'main', isMain:true}, {id:'second'}];
  state.records.customers = [{id:'customer', businessId:'shop', branchId:'second', name:'Asha'}];
  state.records.sales = [{id:'sale-uuid', businessId:'shop', branchId:'second', customerId:'customer', totalAmount:'100', paidAmount:'20', items:[{id:'product-line', productId:'product', price:'100', quantity:'1'}]}];
  state.records.loans = [{id:'legacy', businessId:'shop', branchId:'second', customerId:'customer', saleId:'sale-uuid', createdAt:'2026-10-01T08:00:00Z', totalAmount:'100', paidAmount:'30', status:'PARTIAL', items:state.records.sales[0].items, payments:[{id:'repayment', amount:'10', createdAt:'2026-10-02T08:00:00Z'}]}];
  return state;
}
test('Free legacy product loans become a credit/payment history without modifying saved records', () => {
  const state = fixture(), before = JSON.stringify(state);
  assert.equal(localRequest(state, '/customers/customer?branchId=second').name, 'Asha');
  const loan = localRequest(state, '/loans?customerId=customer&branchId=second').data[0];
  assert.equal(loan.totalAmount, '80');assert.equal(loan.paidAmount, '10');
  assert.deepEqual(loan.items.map(item => [item.type,item.amount]), [['ADJUSTMENT','80'],['PAYMENT','10']]);
  assert.equal(loan.sale.items[0].productId,'product');
  assert.equal(JSON.stringify(state),before);
});
test('Free repayments preserve initial credit, update the ledger and reject overpayment', () => {
  const state = fixture();
  const loan = localRequest(state, '/loans/legacy/payments', 'POST', {branchId:'second',amount:'25'}, id);
  assert.equal(loan.totalAmount,'80');assert.equal(loan.paidAmount,'35');
  const reread=localRequest(state,'/loans/legacy?branchId=second');
  assert.deepEqual(reread.items.map(item=>item.amount),['80','10','25']);
  assert.equal(state.records.sales[0].paidAmount,'20');
  assert.throws(()=>localRequest(state,'/loans/legacy/payments','POST',{branchId:'second',amount:'46'},id),/Invalid payment/);
  assert.equal(localRequest(state,'/loans/legacy/payments','POST',{branchId:'second',amount:'45'},id).status,'PAID');
});
test('cloud ledgers remain intact and standalone local credit gets a history entry', () => {
  const cloud={id:'cloud',totalAmount:'80',paidAmount:'15',items:[{id:'c',type:'ADJUSTMENT',amount:'80'},{id:'p',type:'PAYMENT',amount:'15'}]};
  assert.deepEqual(normalizeLoan(cloud).items,cloud.items);
  assert.equal(normalizeLoan({id:'manual',totalAmount:'20',paidAmount:'0'}).items[0].amount,'20');
});
test('customer-wide balance spans branches and pagination while retaining tenant and staff isolation', () => {
  const state=fixture();
  for(let n=0;n<101;n++)state.records.loans.push({id:'other-'+n,businessId:'shop',branchId:'main',customerId:'customer',totalAmount:'1',paidAmount:'0'});
  state.records.loans.push({id:'foreign',businessId:'other-shop',branchId:'main',customerId:'customer',totalAmount:'500'});
  const first=localRequest(state,'/loans?customerId=customer&allBranches=true&pageSize=100');
  const second=localRequest(state,'/loans?customerId=customer&allBranches=true&pageSize=100&page=2');
  assert.equal(first.meta.total,102);assert.equal(second.data.length,2);
  assert.equal([...first.data,...second.data].reduce((sum,loan)=>sum+Number(loan.totalAmount)-Number(loan.paidAmount),0),171);
  state.scope.role='STAFF';state.scope.memberBranchId='second';
  assert.equal(localRequest(state,'/loans?customerId=customer&allBranches=true').meta.total,1);
  assert.throws(()=>localRequest(state,'/loans?branchId=main'),/assigned branch/);
});
