import { chromium } from 'playwright-core';
import {spawn} from 'node:child_process';
import {writeFileSync} from 'node:fs';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const server=spawn('python3',['server.py'],{stdio:['ignore','ignore','pipe']});
let b;
try{
 await sleep(700);
 b=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--disable-background-networking']});
 const context=await b.newContext({serviceWorkers:'block'});const page=await context.newPage();
 await context.route('**/*',async route=>{const r=route.request(),u=new URL(r.url());if(u.origin==='http://127.0.0.1:8176'&&r.method()==='GET'&&!r.postData())return route.continue();return route.abort()});
 await page.goto('http://127.0.0.1:8176');await page.waitForFunction(()=>window.probe);await sleep(200);
 const cdp=await context.newCDPSession(page);
 await cdp.send('Network.enable');await cdp.send('Network.setCacheDisabled',{cacheDisabled:true});
 await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:50,downloadThroughput:25000000/8,uploadThroughput:10000000/8,connectionType:'wifi'});
 const result=await page.evaluate(async()=>{
  const t=performance.now(),r=await fetch('x4plus.onnx',{cache:'no-store'});if(!r.ok)throw Error('fetch error');
  const firstByteMs=performance.now()-t,bytes=await r.arrayBuffer();const elapsedMs=performance.now()-t;
  const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(x=>x.toString(16).padStart(2,'0')).join('');
  return {bytes:bytes.byteLength,firstByteMs,elapsedMs,digest,effectiveMbps:bytes.byteLength*8/elapsedMs/1000};
 });
 const out={mode:'Chromium network emulation, model asset only; localhost server, fresh profile/no-store/cache disabled; not CDN speed',browser:b.version(),downloadMbps:25,rttMs:50,...result};
 console.log(out);writeFileSync('mac-results/cold-download.json',JSON.stringify(out,null,2));
}finally{if(b)await b.close();server.kill()}
