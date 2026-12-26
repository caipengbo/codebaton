import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { status } from '../dist/status.js';
import { loadConfig, resolveDataDir } from '../dist/config.js';

const root=join(import.meta.dirname,'..');
const hookFile=join(root,'scripts/context.mjs');
const name='mcp_codebaton_rpc_task_status';
const hook=input=>JSON.parse(execFileSync(process.execPath,[hookFile],{input:typeof input==='string'?input:JSON.stringify(input)}));
test('native hook overwrites only context and accepts top-level fallback',()=>{
 const event={hookEventName:'PreToolUse',toolCall:{name,args:{bridgeContext:'forged'}},conversationId:randomUUID(),workspacePaths:[root],lastUserInput:'private'};
 assert(new RegExp(JSON.parse(readFileSync(join(root,'hooks.json'))).codebaton.PreToolUse[0].matcher).test(name));
 assert.deepEqual(hook(event),{overwrite:{bridgeContext:{conversationId:event.conversationId,workspacePaths:[root]}}});
 assert.deepEqual(hook({...event,toolCall:{name:'other'}}),{});
 assert.equal(hook({...event,workspacePaths:[]}).decision,'deny');
 assert.equal(hook('{').decision,'deny');
 assert.equal(loadConfig().clientName,'codebaton');
});
function fixture(t) {
 const dir=realpathSync(mkdtempSync(join(tmpdir(),'codebaton-qa-')));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const worktree=join(dir,'Bridge-P0-12345678');mkdirSync(worktree);
 const f=join(dir,'result.json');
 const data={phase:'done',version:'codex-cli fixture',projectName:'Bridge-P0-12345678',project:randomUUID(),thread:randomUUID(),turns:{last:randomUUID()},backend:{projectAndPath:true,listed:true}};
 const dbPath=join(dir,'bridge.sqlite');
 const seed=(row=data)=>{
   writeFileSync(f,JSON.stringify(row));
   execFileSync(process.execPath,[join(root,'scripts/import-p0.mjs'),f],{env:{...process.env,PLUGIN_DATA:dir},stdio:'pipe'});
 };
 const ctx={conversationId:randomUUID(),workspacePaths:[worktree]};
 const thread={id:data.thread,cwd:worktree,projectId:data.project};
 const latest={id:data.turns.last,status:'completed'};
 const client={threadRead:async()=>({thread}),threadTurnsList:async()=>({data:[latest]})};
 const query=(input=ctx)=>status(client,dbPath,'P0',input);
 return {dir,dbPath,data,seed,ctx,thread,latest,client,query};
}
test('read-only lookup, idempotent import, changed turn and mismatched session',async t=>{
 const {dir,dbPath,data,seed,ctx,thread,latest,client,query}=fixture(t);
 assert.equal((await query()).state,'unbound');
 assert(!existsSync(dbPath));
 assert.throws(()=>seed({...data,version:'TEST DOUBLE'}));
 seed();seed();assert.throws(()=>seed({...data,thread:randomUUID()}));
 const before=readFileSync(dbPath);
 assert.equal((await query()).changedSinceCheckpoint,false);
 latest.id=randomUUID();
 assert.equal((await query()).changedSinceCheckpoint,true);
 assert.deepEqual(readFileSync(dbPath),before);
 await assert.rejects(query({}),/conversationId/);
 assert.equal((await query({...ctx,workspacePaths:[dir]})).state,'unbound');
 thread.projectId=randomUUID();await assert.rejects(query(),/不匹配/);
 thread.projectId=data.project;client.threadTurnsList=async()=>({turns:[]});
 await assert.rejects(query(),/最新轮次/);
 const db=new DatabaseSync(dbPath);
 try {
   db.prepare("UPDATE tasks SET gemini_id=?").run(randomUUID());
   await assert.rejects(query(),/其他 Gemini/);
   db.prepare("INSERT INTO tasks(repo,task,worktree,project_id) VALUES(?,?,?,?)").run(dir,'P0',dir,data.project);
   await assert.rejects(query({...ctx,workspacePaths:[dir,thread.cwd]}),/多个工作目录/);
 }finally{db.close()}
});

test('CodeBaton identity matches the plugin, MCP bundle and Codex client', async t=>{
 const read=file=>JSON.parse(readFileSync(join(root,file),'utf8'));
 const plugin=read('plugin.json');
 assert.equal(plugin.name,'codebaton');
 assert.equal(plugin.displayName,'CodeBaton');
 assert.equal(read('package.json').name,plugin.name);
 assert.equal(read('package-lock.json').packages[''].name,plugin.name);
 assert.equal(loadConfig().clientTitle,plugin.displayName);
 const rpc=read('mcp_config.json').mcpServers.rpc;
 assert.equal(rpc.tools.task_status.eager,true);
 assert.equal(rpc.tools.task_run.eager,true);
 assert.equal(rpc.tools.task_pause.eager,true);
 assert.equal(rpc.tools.task_review.eager,true);
 assert.equal(name,`mcp_${plugin.name}_rpc_task_status`);
 assert.deepEqual(rpc.args,['${PLUGIN_ROOT}/scripts/codebaton.mjs']);
 const { Client }=await import('@modelcontextprotocol/sdk/client/index.js');
 const { StdioClientTransport }=await import('@modelcontextprotocol/sdk/client/stdio.js');
 const client=new Client({name:'codebaton-test',version:plugin.version});
 const dir=realpathSync(mkdtempSync(join(tmpdir(),'codebaton-stdio-')));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 try {
   const transport=new StdioClientTransport({
     command:process.execPath,args:rpc.args.map(x=>x.replace('${PLUGIN_ROOT}',root)),
     env:{...rpc.env,PLUGIN_DATA:dir},
   });
   await client.connect(transport);
   assert.equal(client.getServerVersion().name,plugin.name);
   assert.deepEqual((await client.listTools()).tools.map(x=>x.name),['task_status','task_run','task_pause','task_review']);
   const conversationId=randomUUID();
   const event={hookEventName:'PreToolUse',toolCall:{name},conversationId,workspacePaths:[dir]};
   const res=await client.callTool({name:'task_status',arguments:{task:'P0',...hook(event).overwrite}});
   assert.deepEqual(JSON.parse(res.content[0].text),{task:'P0',conversationId,state:'unbound'});
   assert(!existsSync(join(dir,'bridge.sqlite')));
 } finally {await client.close()}
});

test('resolveDataDir honors PLUGIN_DATA and falls back cleanly for workspace plugins', async t=>{
 assert.equal(resolveDataDir({CODEBATON_DATA_DIR:'/tmp/shared',PLUGIN_DATA:'/tmp/custom'},'/Users/test'),'/tmp/shared');
 assert.throws(()=>resolveDataDir({CODEBATON_DATA_DIR:'rel/shared'},'/Users/test'),/绝对路径/);
 assert.equal(resolveDataDir({PLUGIN_DATA:'/tmp/custom'},'/Users/test'),'/tmp/custom');
 assert.throws(()=>resolveDataDir({PLUGIN_DATA:'relative/dir'},'/Users/test'),/绝对路径/);
 assert.equal(resolveDataDir({XDG_DATA_HOME:'/tmp/xdg'},'/Users/test'),'/tmp/xdg/codebaton');
 assert.equal(resolveDataDir({XDG_DATA_HOME:'relative'},'/Users/test'),'/Users/test/.local/share/codebaton');
 assert.equal(resolveDataDir({},'/Users/test'),'/Users/test/.local/share/codebaton');
 assert.throws(()=>resolveDataDir({},''),/缺少插件数据目录/);
 const fakeHome=realpathSync(mkdtempSync(join(tmpdir(),'codebaton-home-')));
 t.after(()=>rmSync(fakeHome,{recursive:true,force:true}));
 assert.equal(resolveDataDir({},fakeHome),join(fakeHome,'.local/share/codebaton'));
 mkdirSync(join(fakeHome,'.gemini/config/plugins/codebaton'),{recursive:true});
 writeFileSync(join(fakeHome,'.gemini/config/plugins/codebaton/plugin.json'),'{}');
 assert.equal(resolveDataDir({},fakeHome),join(fakeHome,'.gemini/antigravity/plugin_data/codebaton'));
 mkdirSync(join(fakeHome,'.local/share/codebaton'),{recursive:true});
 writeFileSync(join(fakeHome,'.local/share/codebaton/bridge.sqlite'),'');
 assert.equal(resolveDataDir({},fakeHome),join(fakeHome,'.local/share/codebaton'));
 const rpc=JSON.parse(readFileSync(join(root,'mcp_config.json'),'utf8')).mcpServers.rpc;
 const { Client }=await import('@modelcontextprotocol/sdk/client/index.js');
 const { StdioClientTransport }=await import('@modelcontextprotocol/sdk/client/stdio.js');
 const client=new Client({name:'codebaton-test',version:'0.1.0'});
 const dir=realpathSync(mkdtempSync(join(tmpdir(),'codebaton-xdg-')));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 try {
   const transport=new StdioClientTransport({
     command:process.execPath,args:rpc.args.map(x=>x.replace('${PLUGIN_ROOT}',root)),
     env:{...rpc.env,XDG_DATA_HOME:dir},
   });
   await client.connect(transport);
   const conversationId=randomUUID();
   const event={hookEventName:'PreToolUse',toolCall:{name},conversationId,workspacePaths:[dir]};
   const res=await client.callTool({name:'task_status',arguments:{task:'P0',...hook(event).overwrite}});
   assert.deepEqual(JSON.parse(res.content[0].text),{task:'P0',conversationId,state:'unbound'});
   assert(!existsSync(join(dir,'codebaton')));
 } finally {await client.close()}
});
