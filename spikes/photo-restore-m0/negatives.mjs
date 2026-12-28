import { chromium } from 'playwright-core';
import {spawn} from 'child_process';
import {writeFileSync,readFileSync} from 'node:fs';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const server=spawn('python3',['server.py'],{stdio:['ignore','ignore','pipe']});
let b;const out={};
try{
 await sleep(700);
 b=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--disable-background-networking']});
 const context=await b.newContext({serviceWorkers:'block'});let unsupported=false;let phase='boot';const attempts=[];
 await context.route('**/*',async route=>{
  const req=route.request(),u=new URL(req.url());attempts.push({phase,url:u.origin+u.pathname,method:req.method(),hasBody:!!req.postData()});
  if(u.origin!=='http://127.0.0.1:8176'||req.method()!=='GET'||req.postData())return route.abort();
  if(unsupported&&u.pathname==='/worker.mjs'){
   return route.fulfill({status:200,contentType:'text/javascript',body:"Object.defineProperty(navigator,'gpu',{value:undefined});\n"+readFileSync('worker.mjs','utf8')})
  }
  await route.continue();
 });
 let p=await context.newPage();await p.goto('http://127.0.0.1:8176');await p.waitForFunction(()=>window.probe);await sleep(500);
 phase='offlineCold';await context.setOffline(true);out.offlineCold=await p.evaluate(()=>probe.init().then(()=>({unexpectedSuccess:true}),e=>({error:e.message})));
 phase='recover';await context.setOffline(false);out.reconnected=await p.evaluate(()=>probe.init());
 phase='offlineWarm';await context.setOffline(true);await p.locator('#file').setInputFiles('fixtures/01-portrait.png');
 out.offlineWarm=await p.evaluate(async()=>{const x=await probe.restore(document.querySelector('#file').files[0]);return {location:x.location,w:x.ow,h:x.oh,totalMs:x.totalMs,exports:x.finalResults.map(e=>e.bytes)}});
 await context.setOffline(false);await p.close();
 phase='noWebGPU';unsupported=true;p=await context.newPage();await p.goto('http://127.0.0.1:8176');await p.waitForFunction(()=>window.probe);out.noWebGPU=await p.evaluate(()=>probe.init().then(()=>({unexpectedSuccess:true}),e=>({error:e.message})));
 out.requests=attempts;
 console.log(JSON.stringify(out,null,2));
}finally{writeFileSync('mac-results/negatives.json',JSON.stringify(out,null,2));if(b)await b.close();server.kill()}
