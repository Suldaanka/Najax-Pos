const {newState,localRequest,isLocalRoute,isCloud,tables} = require('./local-store');
const clone=v=>JSON.parse(JSON.stringify(v));
// The adapter provides durable compare-and-swap writes and a per-workspace lock.
function createOfflineClient({storage,remote,identity,makeId,notify=()=>{},isOnline=()=>globalThis.navigator?.onLine!==false}) {
  async function context(){const user=await identity();if(!user?.id||!user.activeBusinessId)throw new Error('Sign in and select a business to use local storage');return {key:user.id+':'+user.activeBusinessId,user};}
  async function load(ctx){let state=await storage.read(ctx.key);if(!state){const bootstrap=await remote('/offline/bootstrap','GET');if(bootstrap.scope.userId!==ctx.user.id||bootstrap.scope.businessId!==ctx.user.activeBusinessId)throw new Error('Business changed during setup');state=newState(bootstrap.scope);Object.assign(state.records,bootstrap.records);state.usage=bootstrap.usage;state.business=bootstrap.business;await storage.write(ctx.key,state,null);}return state;}
  async function save(ctx,state,revision){state.revision=(revision||0)+1;await storage.write(ctx.key,state,revision);notify({pending:state.outbox.length,error:state.syncError,storage:isCloud(state.usage)?'CLOUD':'LOCAL'});}
  function replaceIds(value,map){if(typeof value==='string')return map[value]||(value.startsWith('/')?value.split(/([/?&=])/).map(part=>map[part]||part).join(''):value);if(Array.isArray(value))return value.map(v=>replaceIds(v,map));if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,replaceIds(v,map)]));return value;}
  // The record inside a response. Most writes answer with the record itself,
  // some answer with it wrapped in an envelope.
  function recordOf(value){if(!value||typeof value!=='object')return value;const wrapped=value.sale||value.data||value.record;if(wrapped&&!Array.isArray(wrapped)&&typeof wrapped==='object')return wrapped;return value;}
  function idMap(local,remote){const map={};function walk(a,b){if(!a||!b)return;if(a.id&&b.id&&a.id!==b.id)map[a.id]=b.id;for(const field of ['units','items'])if(Array.isArray(a[field])&&Array.isArray(b[field]))a[field].forEach((v,i)=>walk(v,field==='units'?b[field].find(u=>u.abbreviation===v.abbreviation):b[field][i]));}walk(local,recordOf(remote));return map;}
  // The table a URL writes into. `/inventory/purchases` and `/purchases` are
  // the same table, they are just mounted under different routes.
  function tableFor(url){
    const path=url.split('?')[0].split('/').filter(Boolean),table=path[0]==='inventory'?path[1]:path[0];
    return tables.includes(table)?table:null;
  }
  function cacheRecords(state,url,value){
    const table=tableFor(url);
    if(!table)return;
    const rows=Array.isArray(value)?value:Array.isArray(value?.data)?value.data:value?.id?[value]:[];
    for(const row of rows){if(!row?.id||row.businessId&&row.businessId!==state.scope.businessId)continue;const index=state.records[table].findIndex(r=>r.id===row.id);if(index<0)state.records[table].push(clone(row));else state.records[table][index]=clone(row);}
  }
  // Mirrors what the server stored back into the local copy: the record the
  // database now holds replaces the one the device made up, and every id the
  // device invented is replaced by the id the server gave it.
  function applyServerWrite(state,url,localResult,serverResult,knownMap){
    const table=tableFor(url);
    if(!table||!state.records[table])return state;
    const record=recordOf(serverResult);
    const map=knownMap||idMap(localResult,record);
    const next=replaceIds(state,map);
    const localId=localResult&&localResult.id;
    const serverId=(localId&&map[localId])||(record&&record.id);
    if(!localId||!serverId||!record)return next;
    const rows=next.records[table],index=rows.findIndex(r=>r.id===serverId);
    if(index<0)rows.push(clone(record));else rows[index]=clone(record);
    return next;
  }
  async function syncState(ctx,state){
    const revision=state.revision;
    // Refresh the plan before deciding whether queued business records can sync.
    // A cached Free plan must not block data forever after a verified upgrade.
    try {
      let usage;
      try {
        usage=await remote('/subscriptions/usage','GET',undefined,{'x-najax-business':ctx.user.activeBusinessId});
      } catch(error) {
        // If the device is still offline and the cached plan is Free, keep the
        // local queue intact and retry the plan check on the next sync.
        if(!isCloud(state.usage))return state;
        throw error;
      }
      state.usage=usage;
      if(!isCloud(usage)){await save(ctx,state,revision);return state;}
      while(state.outbox.length){const item=state.outbox[0];
        const result=await remote(item.url,item.method,item.body,{'x-najax-operation':item.id,'x-najax-business':ctx.user.activeBusinessId});
        const map=idMap(item.result,result);
        if(item.url.startsWith('/branches/')||item.url.startsWith('/stock-transfers')){
          const products=await remote('/products?branchId=all','GET',undefined,{'x-najax-business':ctx.user.activeBusinessId});
          for(const local of state.records.products.filter(p=>p.sourceProductId)){const match=products.find(p=>p.sourceProductId===(map[local.sourceProductId]||local.sourceProductId)&&p.branchId===local.branchId);if(match)Object.assign(map,idMap(local,match));}
        }
        state=applyServerWrite(state,item.url,item.result,result,map);
        state.outbox.shift();state.syncError=null;
        await save(ctx,state,state.revision);
      }
    }catch(e){state.syncError=e.message;await save(ctx,state,state.revision);}
    return state;
  }
  async function request(url,method='GET',body,headers){
    method=method.toUpperCase();
    if(!isLocalRoute(url)&&url!=='/subscriptions/usage'){
      // Account and payment operations always require the server.
      if(method!=='GET')return remote(url,method,body,headers);
      let ctx;try{ctx=await context();}catch{return remote(url,method,body,headers);}
      return storage.lock(ctx.key,async()=>{const state=await load(ctx);
        // Free workspaces already have their business header and membership
        // from bootstrap. Do not hold local invoices behind a network timeout.
        if(!isCloud(state.usage)&&!isOnline()){
          if(url==='/business'&&state.business)return state.cache[url]||state.business;
          if(url==='/business/my-businesses'&&state.business)return state.cache[url]||[{...state.business,role:state.scope.role}];
        }
        try{const result=await remote(url,method,body,headers);state.cache[url]=result;await save(ctx,state,state.revision);return result;}catch(e){if(e.status&&e.status<500)throw e;if(state.cache[url]!==undefined)return state.cache[url];if(url==='/business')return state.business;throw e;}});
    }
    const ctx=await context();
    return storage.lock(ctx.key,async()=>{
      let state=await load(ctx);
      if(url==='/subscriptions/usage'){
        try{state.usage=await remote(url,'GET');await save(ctx,state,state.revision);}catch(e){if(e.status===401||e.status===403)throw e;}
        const usage=clone(state.usage);
        if(!isCloud(usage)){usage.cloudStorage=false;usage.storageMode='LOCAL';usage.usage.products.current=state.records.products.length;usage.usage.branches.current=state.records.branches.length;}
        return usage;
      }
      if(method==='GET'){
        if(isCloud(state.usage)){
          state=await syncState(ctx,state);
          if(!state.outbox.length){try{const value=await remote(url,method,body,{'x-najax-business':ctx.user.activeBusinessId});state.cache[url]=value;cacheRecords(state,url,value);await save(ctx,state,state.revision);return value;}catch(e){if(e.status&&e.status<500)throw e;}}
        }
        return localRequest(clone(state),url,method,body,makeId);
      }
      // Domain validation happens on a copy; failure cannot partially deduct stock.
      const changed=clone(state), result=localRequest(changed,url,method,body,makeId);
      // One identifier for the whole operation. If the answer is lost on the
      // way back, the replay carries the same identifier and the server
      // answers with the result it already stored instead of doing it twice.
      const operationId=makeId();
      // A write may only go straight to the database when nothing is waiting
      // to be sent. Otherwise it may name a record that is still queued, and
      // the database has never heard of that id.
      if(isCloud(state.usage)&&isOnline()&&!state.outbox.length){
        // Online on a paid plan: the database is the source of truth, so the
        // change goes there first and the device keeps a copy of the result.
        try{
          const serverResult=await remote(url,method,body,{'x-najax-operation':operationId,'x-najax-business':ctx.user.activeBusinessId});
          const mirrored=applyServerWrite(changed,url,result,serverResult);
          await save(ctx,mirrored,state.revision);
          return serverResult;
        }catch(e){
          // The server refused the change, so say so now. Only a broken
          // connection is worth keeping on the device.
          if(e.status&&e.status<500)throw e;
        }
      }
      // Offline, or the connection failed: record it here and send it later.
      changed.outbox.push({id:operationId,url,method,body:clone(body||{}),result:clone(result),createdAt:new Date().toISOString()});
      await save(ctx,changed,state.revision);
      // Sync is separate from local completion: a network failure never loses a sale.
      return result;
    });
  }
  async function sync(){const ctx=await context();return storage.lock(ctx.key,async()=>{let state=await load(ctx);state=await syncState(ctx,state);if(isCloud(state.usage)&&!state.outbox.length){try{const fresh=await remote('/offline/bootstrap','GET');if(fresh.scope.businessId!==ctx.user.activeBusinessId||fresh.scope.userId!==ctx.user.id)throw new Error('Business changed');Object.assign(state.records,fresh.records);state.scope=fresh.scope;state.usage=fresh.usage;await save(ctx,state,state.revision);}catch(e){notify({error:e.message});}}return {pending:state.outbox.length,error:state.syncError,storage:isCloud(state.usage)?'CLOUD':'LOCAL'};});}
  async function status(){const ctx=await context(),state=await load(ctx);return {pending:isCloud(state.usage)?state.outbox.length:0,localChanges:state.outbox.length,error:state.syncError,storage:isCloud(state.usage)?'CLOUD':'LOCAL'};}
  async function exportData(){const ctx=await context();return JSON.stringify(await load(ctx),null,2);}
  // Restore a workspace from a JSON snapshot produced by `exportData`. Validates
  // the file format and the embedded scope so a user can never overwrite their
  // local store with someone else's backup. The current `usage` (plan / storage
  // mode / expiry) is preserved from the live session — we don't want a stale
  // snapshot to demote an active paid plan. Caller is responsible for caching
  // invalidation (React Query) after this resolves.
  async function importData(jsonString){
    let parsed;
    try{parsed=JSON.parse(jsonString);}
    catch{throw new Error('Backup file is not valid JSON.');}
    if(!parsed||parsed.version!==1||!parsed.scope||!parsed.records)
      throw new Error('Backup is missing required fields (version, scope, records).');
    const ctx=await context();
    if(parsed.scope.userId!==ctx.user.id)
      throw new Error('This backup belongs to a different user account.');
    if(parsed.scope.businessId!==ctx.user.activeBusinessId)
      throw new Error('This backup belongs to a different business.');
    return storage.lock(ctx.key,async()=>{
      const current=await storage.read(ctx.key);
      const expectedRevision=current?current.revision:null;
      // Defensive fill — every known table must be an array. Some tables like
      // `stock-transfers` and `exchange-rates` aren't returned by the server
      // bootstrap, so a file can legitimately miss them.
      const records={};
      for(const t of tables)records[t]=Array.isArray(parsed.records[t])?parsed.records[t]:[];
      const state={
        ...parsed,
        records,
        cache:{}, // drop stale cached GET responses
        revision:(current?.revision||0)+1,
        // Preserve current usage so plan / storage mode / expiry don't regress
        // to whatever was true at backup time.
        usage:current?.usage||parsed.usage,
      };
      await storage.write(ctx.key,state,expectedRevision);
      notify({pending:state.outbox?.length||0,error:state.syncError,storage:isCloud(state.usage)?'CLOUD':'LOCAL'});
      return {ok:true,tables:tables.length,outbox:state.outbox?.length||0};
    });
  }
  return {request,sync,status,exportData,importData};
}
module.exports={createOfflineClient};
