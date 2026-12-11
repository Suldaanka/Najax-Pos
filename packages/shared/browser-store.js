let database;
function db(){return database ||= new Promise((resolve,reject)=>{const open=indexedDB.open('najax-business-local',1);open.onupgradeneeded=()=>open.result.createObjectStore('workspaces');open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error);});}
const pending=new Map();
const browserStore={
 async read(key){const d=await db();return new Promise((resolve,reject)=>{const r=d.transaction('workspaces','readonly').objectStore('workspaces').get(key);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});},
 async write(key,value,expected){const d=await db();return new Promise((resolve,reject)=>{const tx=d.transaction('workspaces','readwrite'),table=tx.objectStore('workspaces'),get=table.get(key);get.onsuccess=()=>{const current=get.result;if((expected===null&&current)||(expected!==null&&current?.revision!==expected)){tx.abort();return;}table.put(value,key);};tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(new Error('Another tab changed this workspace. Retry the operation.'));});},
 async lock(key,work){if(globalThis.navigator?.locks)return navigator.locks.request('najax:'+key,work);const previous=pending.get(key)||Promise.resolve();const result=previous.catch(()=>{}).then(work);pending.set(key,result);try{return await result;}finally{if(pending.get(key)===result)pending.delete(key);}},
};
module.exports={browserStore};
