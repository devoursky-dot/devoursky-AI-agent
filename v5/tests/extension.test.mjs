import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { Coordinator, isAiUrl, conversationKey, digest } from '../extension_v5/jobs.js';

function harness() {
  const data = {}, session = {}, tabs = new Map([[1,{id:1,url:'https://chatgpt.com/c/one'}],[2,{id:2,url:'https://gemini.google.com/app/two'}],[3,{id:3,url:'https://claude.ai/chat/three'}]]);
  const store = obj => ({async get(key) { if (typeof key === 'string') return {[key]:structuredClone(obj[key])}; return structuredClone(obj); }, async set(values) { Object.assign(obj,structuredClone(values)); }, async remove(k) { delete obj[k]; }});
  globalThis.chrome = { runtime:{id:'test-extension'}, storage:{local:store(data),session:store(session)}, tabs:{async get(id){if(!tabs.has(id))throw Error('Closed');return tabs.get(id);}} };
  if (!globalThis.crypto) Object.defineProperty(globalThis, "crypto", { value: webcrypto });
  return {data,session,tabs};
}
function api(overrides = {}) {
  return { browserActions:new Set(['dom_click','capture_tab']), browser:async()=>({ok:true}), state:async()=>{},normalize:(_n,r)=>r,
    raw:async(_p,body)=>({ok:true,state:'succeeded',result:{ok:true,results:[{result:{ok:true,job:body.jobId}}]}}),...overrides };
}

test('only exact HTTPS AI hostnames are allowed',()=>{
  assert(isAiUrl('https://chatgpt.com/c/1')); assert(isAiUrl('https://claude.ai/chat/1'));
  for(const u of ['https://evil.test/?chatgpt.com','https://chatgpt.com.evil.test/','http://chatgpt.com/','javascript:chatgpt.com'])assert.equal(isAiUrl(u),false);
});
test('tab and conversation owners are isolated, stable during same tab session',async()=>{
  const h=harness();const c=new Coordinator(api());
  const [a,b,d]=await Promise.all([1,2,3].map(id=>c.context({tab:{id}})));
  assert.equal(new Set([a.owner,b.owner,d.owner]).size,3);
  assert.equal((await c.context({tab:{id:1}})).owner,a.owner);
  h.tabs.get(1).url='https://chatgpt.com/c/new'; assert.notEqual((await c.context({tab:{id:1}})).owner,a.owner);
  await assert.rejects(()=>c.context({tab:{id:1}},{conversationKey:a.conversationKey}),/Conversation changed/);
});
test('duplicate batch ID executes once and returns retained result',async()=>{
  harness();let calls=0;const c=new Coordinator(api({browser:async()=>{calls++;await new Promise(r=>setTimeout(r,5));return {ok:true};}}));
  const ctx=await c.context({tab:{id:1}});const msg={batchId:'same',actions:[{action:'dom_click'}]};
  const [a,b]=await Promise.all([c.enqueue(msg,ctx),c.enqueue(msg,ctx)]);assert.deepEqual(a,b);
  await c.enqueue(msg,ctx);assert.equal(calls,1);
  await assert.rejects(()=>c.enqueue({...msg,actions:[{action:'dom_click',selector:'other'}]},ctx),/different actions/);
});
test('three AI tabs share one execution lane and default to their sender tab',async()=>{
  harness();let active=0,max=0;const ids=[];
  const c=new Coordinator(api({browser:async act=>{active++;max=Math.max(max,active);ids.push(act.tabId);await new Promise(r=>setTimeout(r,5));active--;return {ok:true};}}));
  const contexts=await Promise.all([1,2,3].map(id=>c.context({tab:{id}})));
  await Promise.all(contexts.map((ctx,i)=>c.enqueue({batchId:'tab-'+i,actions:[{action:'dom_click'}]},ctx)));
  assert.equal(max,1);assert.deepEqual(ids,[1,2,3]);
  for(const ctx of contexts)assert.equal((await c.record(ctx)).lastResult.context.tabId,ctx.tabId);
});
test('service-worker restart does not replay an uncertain browser action',async()=>{
  const h=harness();let calls=0;const c=new Coordinator(api({browser:async()=>{calls++;return {ok:true};}}));
  const ctx=await c.context({tab:{id:1}}),actions=[{action:'dom_click'}];
  const key='v5Batch:'+await digest(ctx.owner+':crashed');
  h.data[key]={signature:await digest(JSON.stringify(actions)),actions,context:ctx,next:0,results:[],attachments:[],inFlight:0};
  const r=await c.enqueue({batchId:'crashed',actions},ctx);assert.equal(calls,0);assert.equal(r.ok,false);assert(r.results[0].result.interrupted);
});
test('local transport retry keeps same job ID and owner',async()=>{
  harness();const seen=[];const c=new Coordinator(api({raw:async(path,body,_t,_p,owner)=>{seen.push([body.jobId,owner]);if(seen.length===1)return {ok:false,status:502};return {ok:true,state:'succeeded',result:{ok:true}};}}));
  const ctx=await c.context({tab:{id:1}});await c.local([{action:'list_dir'}],'stable',ctx);
  assert.deepEqual(seen, [['stable',ctx.owner],['stable',ctx.owner]]);
});
test('failed action stops the dependent action',async()=>{
  harness();let calls=0;const c=new Coordinator(api({browser:async()=>{calls++;return {ok:false,error:'failed'};}}));const ctx=await c.context({tab:{id:1}});
  const r=await c.enqueue({batchId:'fail',actions:[{action:'dom_click'},{action:'dom_click'}]},ctx);assert.equal(calls,1);assert.equal(r.executed,1);
});
test('conversation change prevents queued execution',async()=>{
  const h=harness();let calls=0;const c=new Coordinator(api({browser:async()=>{calls++;return {ok:true};}}));const ctx=await c.context({tab:{id:1}});
  h.tabs.get(1).url='https://chatgpt.com/c/new';await assert.rejects(()=>c.enqueue({batchId:'changed',actions:[{action:'dom_click'}]},ctx),/no longer open/);assert.equal(calls,0);
});

function contentHarness() {
  const source=fs.readFileSync(new URL('../extension_v5/content.js',import.meta.url),'utf8');
  let listener;
  const box={console,crypto:webcrypto,TextEncoder,Uint8Array,File,Blob,atob,URL,Date,Set,Map,
    location:{href:'https://chatgpt.com/c/test',hostname:'chatgpt.com'},
    document:{body:null,querySelectorAll:()=>[],querySelector:()=>null},
    window:{},sessionStorage:{getItem:()=>null,setItem:()=>{}},
    chrome:{runtime:{id:'test',getManifest:()=>({version:'5.1.0'}),onMessage:{addListener:f=>listener=f},sendMessage:async()=>({ok:true})},
      storage:{local:{get:(_k,cb)=>{if(cb)cb({});return Promise.resolve({});},set:async()=>{}},onChanged:{addListener:()=>{}}}},
    setTimeout:()=>0,clearTimeout:()=>{},setInterval:()=>0,clearInterval:()=>{},MutationObserver:class{observe(){}},getComputedStyle:()=>({}),requestAnimationFrame:()=>{}};
  // Export pure helpers from the real closure for regression tests without an AI account.
  const instrumented=source.replace(/\}\)\(\);\s*$/, 'window.testAPI={dataUrlToFile,formatExecResult,tryParseExecJson,findExecPayloadInResponse,resolveManualText,artifactFile,deliverResult,detectHallucination,isNewChatPath,sendToPrompt,countAttachmentPreviews};})();');
  vm.runInNewContext(instrumented,box); return {box,api:box.window.testAPI,listener};
}
test('ZIP keeps ZIP extension and MIME',()=>{
  const {api}=contentHarness();const f=api.dataUrlToFile('data:application/zip;base64,UEs=','archive.zip');assert.match(f.name,/\.zip$/);assert.equal(f.type,'application/zip');
});
test('oversized execution summary remains valid JSON',()=>{
  const {api}=contentHarness();const output=api.formatExecResult({ok:true,results:Array.from({length:30},(_,i)=>({step:i,action:'read_file',ok:true,result:{content:'x'.repeat(3900)}}))});
  const json=JSON.parse(output.slice(output.indexOf('] ')+2));assert(json.truncated);assert(output.length<14000);
});
test('manual resolver is visible to the message listener',async()=>{
  const {box,api,listener}=contentHarness();box.window.GNFL_V5_MANUAL='manual';assert.equal((await api.resolveManualText()).text,'manual');
  const response=await new Promise(resolve=>listener({type:'V5_SEND_MANUAL'},{},resolve));assert(!String(response.error).includes('not defined'));
});
test('malformed executable JSON is never silently repaired',()=>{
  const {api}=contentHarness();assert.equal(api.tryParseExecJson('{"mode":"exec","actions":[{"action":"list_dir",}]}'),null);
  assert(api.tryParseExecJson('{"mode":"exec","actions":[{"action":"list_dir"}]}'));
});
test('delivery refuses a result from another conversation',async()=>{
  const {api}=contentHarness();await assert.rejects(()=>api.deliverResult({batchId:'wrong',context:{conversationKey:'https://claude.ai/chat/other'}}));
});

test('cross-tab explicit browser target is protected during pending delivery',async()=>{
  harness();let calls=0;const c=new Coordinator(api({browser:async()=>{calls++;return {ok:true};}}));
  const a=await c.context({tab:{id:1}}),b=await c.context({tab:{id:2}});
  await c.lease(a,'delivery');
  const result=await c.enqueue({batchId:'protected',actions:[{action:'dom_click',tabId:1}]},b);
  assert.equal(calls,0);assert.equal(result.ok,false);assert.match(result.results[0].result.error,/protected/);
});
test('artifact chunks are reassembled and checksum mismatch stops attachment',async()=>{
  const {box,api}=contentHarness();const bytes=new TextEncoder().encode('valid zip bytes');
  const checksum=await digest('valid zip bytes');const item={artifactId:'a'.repeat(32),bytes:bytes.length,sha256:checksum,fileName:'archive.zip',mime:'application/zip'};
  box.chrome.runtime.sendMessage=async msg=>({ok:true,...item,offset:msg.offset,nextOffset:bytes.length,data:Buffer.from(bytes).toString('base64')});
  const ctx={conversationKey:'https://chatgpt.com/c/test'};
  const file=await api.artifactFile(item,ctx);assert.equal(file.name,'archive.zip');assert.equal(file.size,bytes.length);
  box.chrome.runtime.sendMessage=async msg=>({ok:true,...item,offset:msg.offset,nextOffset:bytes.length,data:Buffer.from('X'.repeat(bytes.length)).toString('base64')});
  await assert.rejects(()=>api.artifactFile(item,ctx),/SHA-256/);
});
test('background module boots, pairs privately and routes scoped execution',async()=>{
  const h=harness();let listener;
  const event={addListener:()=>{},removeListener:()=>{}};
  chrome.runtime.onMessage={addListener:fn=>listener=fn};
  chrome.runtime.onInstalled=event;chrome.runtime.onStartup=event;
  chrome.runtime.sendNativeMessage=(_host,_msg,cb)=>cb({ok:true,port:19074,token:'test-pairing-secret',notes:[]});
  chrome.sidePanel={setPanelBehavior:async()=>{}};
  chrome.action={setBadgeText:async()=>{},setBadgeBackgroundColor:async()=>{},setTitle:async()=>{}};
  chrome.alarms={create:()=>{},onAlarm:event};chrome.tabs.onRemoved=event;
  const originalFetch=globalThis.fetch, originalInterval=globalThis.setInterval;
  globalThis.setInterval=()=>0;
  globalThis.fetch=async(_url,opts)=>{
    const body=opts.body ? JSON.parse(opts.body):null;
    if(body?.actions)return new Response(JSON.stringify({ok:true,state:'succeeded',result:{ok:true,results:[{result:{ok:true,artifactId:'a'.repeat(32),bytes:1,fileName:'a.zip',mime:'application/zip',sha256:'b'.repeat(64),metadata:{valid:true}}}]}}),{status:200});
    return new Response(JSON.stringify({ok:true,service:'gnflhs-bridge-v5',version:'5.1.0',supervisorPort:19074}),{status:200});
  };
  try{
    await import('../extension_v5/background.js');await new Promise(r=>setTimeout(r,20));
    const sender={id:'test-extension',tab:{id:1,url:h.tabs.get(1).url},url:h.tabs.get(1).url};
    const ask=(msg,from=sender)=>new Promise(resolve=>listener(msg,from,resolve));
    const ctx=await ask({type:'V5_CONTEXT',conversationKey:conversationKey(sender.url)});assert(ctx.ok);
    const accepted=await ask({type:'V5_EXEC',batchId:'background-integration',conversationKey:ctx.conversationKey,actions:[{action:'pack_zip',paths:['example']}]});
    assert(accepted.accepted);
    let poll;
    for(let i=0;i<30;i++){poll=await ask({type:'V5_BATCH_STATUS',batchId:'background-integration',conversationKey:ctx.conversationKey});if(poll.complete)break;await new Promise(r=>setTimeout(r,5));}
    const result=poll.result;assert(result.ok);assert.equal(result.attachments[0].metadata.valid,true);
    const start=await ask({type:'V5_START_BRIDGE'});assert(start.ok);assert.equal(start.token,undefined);
    assert(!JSON.stringify(h.data).includes('test-pairing-secret'));
    const bad=await ask({type:'V5_CONTEXT'},{id:'other-extension',tab:{id:1},url:'https://evil.example/'});assert.equal(bad.ok,false);
  }finally{globalThis.fetch=originalFetch;globalThis.setInterval=originalInterval;}
});

test('concurrent asynchronous starts persist once and polling completes the batch',async()=>{
  harness();let calls=0;const c=new Coordinator(api({browser:async()=>{calls++;await new Promise(r=>setTimeout(r,10));return {ok:true};}}));
  const ctx=await c.context({tab:{id:1}}),msg={batchId:'async-duplicate',actions:[{action:'dom_click'}]};
  const accepted=await Promise.all(Array.from({length:10},()=>c.start(msg,ctx)));
  assert(accepted.every(r=>r.accepted));
  let status;
  for(let i=0;i<30;i++){status=await c.status(msg.batchId,ctx);if(status.complete)break;await new Promise(r=>setTimeout(r,5));}
  assert(status.complete);assert(status.result.ok);assert.equal(calls,1);
});

test('local job error surfaces via status() instead of infinite re-enqueue',async()=>{
  harness();let calls=0;
  const c=new Coordinator(api({raw:async()=>{calls++;return {ok:false,status:403,error:'Native host pairing required'};}}));
  const ctx=await c.context({tab:{id:1}}),msg={batchId:'fail-local',actions:[{action:'list_dir',path:'.'}]};
  const accepted=await c.start(msg,ctx);assert(accepted.accepted);
  await new Promise(r=>setTimeout(r,20));
  const st1=await c.status(msg.batchId,ctx);
  assert.equal(st1.ok,false);assert.equal(st1.paused,true);assert.match(st1.error,/pairing/i);
  const callsAfterFirst=calls;
  const st2=await c.status(msg.batchId,ctx);
  assert.equal(st2.ok,false);assert.equal(calls,callsAfterFirst);
});

test('v5 result header prevents false hallucination and recognizes multi-account new chats',()=>{
  const {box,api}=contentHarness();
  assert.equal(api.isNewChatPath('/u/1/app'),true);
  assert.equal(api.isNewChatPath('/gem/abc123'),true);
  assert.equal(api.isNewChatPath('/g/g-123/project'),true);
  assert.equal(api.isNewChatPath('/c/existing-chat'),false);
  box.document.querySelectorAll=sel=>sel.includes('user')?[{isConnected:true,innerText:'[GNFL v5 result exec_1] [Browser Agent v5.1.0 실행 결과] {"ok":true}',getBoundingClientRect:()=>({width:10,height:10})}]:[];
  assert.equal(api.detectHallucination('파일을 수정했고 스크립트를 실행했습니다.',[]),null);
  assert.equal(api.detectHallucination('[Browser Agent v5.1.0 실행 결과] {"ok":true}',[]),'실행 결과 블록 날조');
});

test('sendToPrompt confirms delivery when composer clears even if user bubble selector misses collapsed prompt',async()=>{
  const {box,api}=contentHarness();
  box.setTimeout=(fn)=>{fn();return 0;};
  box.HTMLTextAreaElement={prototype:{}};
  box.Event=class{constructor(t){this.type=t;}};
  let streaming=false;
  const composer={tagName:'TEXTAREA',value:'',isConnected:true,focus(){},dispatchEvent(){},closest:()=>null,getBoundingClientRect:()=>({width:200,height:40})};
  const sendBtn={isConnected:true,disabled:false,hasAttribute:()=>false,getAttribute:k=>k==='aria-label'?'Send prompt':'',className:'',closest:()=>null,getBoundingClientRect:()=>({width:30,height:30}),click(){composer.value='';streaming=true;}};
  const stopBtn={isConnected:true,disabled:false,hasAttribute:()=>false,getAttribute:k=>k==='aria-label'?'Stop streaming':'',className:'',closest:()=>null,getBoundingClientRect:()=>({width:30,height:30})};
  box.document.querySelectorAll=sel=>{
    if(sel==='textarea') return [composer];
    if(sel.includes('Send prompt')) return [sendBtn];
    if(sel.includes('Stop streaming')) return streaming?[stopBtn]:[];
    return [];
  };
  const res=await api.sendToPrompt('[GNFLHS Bridge v5.1.0 실행 프로토콜]\n테스트 매뉴얼 본문');
  assert.equal(res.ok,true);
  assert.match(res.via,/confirmed-/);
});

test('ChatGPT header-prefixed code block extracts valid exec JSON while rejecting malformed JSON',()=>{
  const {api}=contentHarness();
  const withHeader='json\n복사\n{"mode":"exec","actions":[{"action":"list_dir","path":"C:\\\\AI-agent"}]}';
  const found=api.findExecPayloadInResponse(withHeader,[withHeader]);
  assert(found);
  assert.equal(found.payload.actions[0].action,'list_dir');
  const withNbsp='\uFEFF{\n\u00A0\u00A0"mode":\u00A0"exec",\u200B\n\u00A0\u00A0"actions":\u00A0[{"action":\u00A0"list_dir",\u00A0"path":\u00A0"C:\\\\AI-agent"}]\n}';
  const foundNbsp=api.findExecPayloadInResponse(withNbsp,[withNbsp]);
  assert(foundNbsp);
  assert.equal(foundNbsp.payload.actions[0].action,'list_dir');
  const malformed='json\n복사\n{"mode":"exec","actions":[{"action":"list_dir",}]}';
  assert.equal(api.findExecPayloadInResponse(malformed,[malformed]),null);
});

test('countAttachmentPreviews detects non-image ZIP filename chip and generic Korean remove button outside composer',()=>{
  const {api}=contentHarness();
  const composer={isConnected:true,innerText:'[GNFL v5 result x] {"fileName":"full-results.zip"}',contains:()=>false,closest:sel=>sel==='form'?form:null,getBoundingClientRect:()=>({width:300,height:40})};
  const chip={tagName:'SPAN',isConnected:true,innerText:'full-results.zip',children:[],contains:()=>false,closest:()=>null,getBoundingClientRect:()=>({width:120,height:24})};
  const removeBtn={tagName:'BUTTON',isConnected:true,getAttribute:k=>k==='aria-label'?'제거':'',contains:()=>false,closest:()=>null,getBoundingClientRect:()=>({width:20,height:20})};
  let attached=false;
  const form={
    parentElement:null,
    querySelectorAll:sel=>{
      if(!attached) return [];
      if(sel.includes('aria-label*="제거"')) return [removeBtn];
      if(sel==='div, span, p, a, button, li') return [composer,chip];
      return [];
    }
  };
  assert.equal(api.countAttachmentPreviews(composer,'full-results.zip'),0);
  attached=true;
  assert.ok(api.countAttachmentPreviews(composer,'full-results.zip')>=2);
});
