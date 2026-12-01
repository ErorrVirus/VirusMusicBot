const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const MusicManager=require('../src/structures/MusicManager');
const {createHeartbeatWriter,checkHealth}=require('../src/healthcheck');
test('missing node watchdog avoids duplicate nodes and shutdown reconnect',()=>{
 const nodes=new Map(), added=[];
 const m={_nodeDefinitions:[{name:'primary'}],shoukaku:{id:'bot',nodes,addNode:d=>{added.push(d.name);nodes.set(d.name,d);}},metrics:{reconnectAttempts:0}};
 MusicManager.prototype.recoverMissingNodes.call(m);MusicManager.prototype.recoverMissingNodes.call(m);
 assert.deepEqual(added,['primary']);nodes.clear();m._shuttingDown=true;MusicManager.prototype.recoverMissingNodes.call(m);assert.equal(added.length,1);
});
test('enabled dashboard listener failure is unhealthy',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vm33-')), filePath=path.join(dir,'health');const old=process.env.DASHBOARD_ENABLED;
 try{process.env.DASHBOARD_ENABLED='true';const client={isReady:()=>true,manager:{getActiveNode:()=>({state:1})}};const write=createHeartbeatWriter({client,filePath});write();assert.equal(checkHealth(filePath).ok,false);client.dashboard={listening:true};write();assert.equal(checkHealth(filePath).ok,true);}finally{if(old===undefined)delete process.env.DASHBOARD_ENABLED;else process.env.DASHBOARD_ENABLED=old;fs.rmSync(dir,{recursive:true,force:true});}
});
test('installed Shoukaku successful retry clears stale error',()=>{
 const source=fs.readFileSync(require.resolve('shoukaku'),'utf8');assert.match(source,/this\.ws = await createConnection\(\);\s+connectError = undefined;\s+break;/);
});
