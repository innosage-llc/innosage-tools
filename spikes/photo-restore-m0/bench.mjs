import {chromium} from 'playwright-core';
import {execFileSync,spawn} from 'node:child_process';
import {mkdirSync,writeFileSync} from 'node:fs';
import {resolve,basename,extname} from 'node:path';
const server=spawn(process.env.PYTHON||'python3',['server.py'],{stdio:['ignore','pipe','pipe']});
server.stderr.on('data',b=>process.stderr.write(b));
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const output=resolve(process.env.OUT||'mac-results');mkdirSync(output,{recursive:true});
const files=process.argv.slice(2);if(!files.length)files.push(resolve('fixtures/01-portrait.png'));
let browser;
try{
 await sleep(800);
 browser=await chromium.launch({executablePath:process.env.CHROME||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,args:['--disable-background-networking','--no-first-run']});
 const context=await browser.newContext({serviceWorkers:'block'});const page=await context.newPage();
 const requests=[],violations=[],warnings=[];
 const allowed=new Set(['/', '/index.html','/main.mjs','/worker.mjs','/finish.mjs','/x4plus.onnx','/node_modules/onnxruntime-web/dist/ort.webgpu.min.mjs','/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.mjs','/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm','/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs','/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm']);
 await context.route('**/*',async r=>{const req=r.request();let u=new URL(req.url());const ok=u.origin==='http://127.0.0.1:8176'&&allowed.has(u.pathname)&&!u.search&&req.method()==='GET'&&!req.postData();requests.push({method:req.method(),url:u.origin+u.pathname,allowed:ok});if(ok)await r.continue();else{violations.push(req.url());await r.abort()}});
 page.on('console',m=>{if(m.type()==='warning'||m.type()==='error'){warnings.push(m.text()); console.error(m.text().slice(0,1500));}});
 page.on('pageerror',e=>console.error('PAGE ERROR',e));
 await page.goto('http://127.0.0.1:8176');await page.waitForFunction(()=>window.probe);
 const client=await browser.newBrowserCDPSession();
 let peakRssKb=0,rssSamples=0;const rss=async()=>{try{if(process.platform!=='darwin')return;let pids=(await client.send('SystemInfo.getProcessInfo')).processInfo.map(x=>x.id);let s=execFileSync('ps',['-o','rss=','-p',pids.join(',')],{encoding:'utf8'});peakRssKb=Math.max(peakRssKb,s.trim().split(/\s+/).map(Number).reduce((a,b)=>a+b,0));rssSamples++}catch{}};
 const timer=setInterval(rss,500);
 const report={browser:browser.version(),platform:process.platform,requests,violations,warnings,tests:[]};
 const save=()=>writeFileSync(resolve(output,'benchmark.json'),JSON.stringify({...report,peakRssKb,rssSamples},null,2));
 try{
 await rss();
 report.coldInit=await page.evaluate(()=>probe.init(false,false));console.log('cold',report.coldInit);save();
 report.warmInit=await page.evaluate(()=>probe.init(true,false));console.log('warm',report.warmInit);save();
 for(const f of files){
  const practical=basename(f).startsWith('practical'),target=practical?3840:0,modes=practical?[true]:[true,false];
  await page.locator('#file').setInputFiles(f);
  const res=await page.evaluate(async({target,modes})=>{probe.resetHeartbeat();const a=await probe.restore(document.querySelector('#file').files[0],target,256,modes);return {...a,heartbeat:probe.heartbeat(),finalResults:await Promise.all(a.finalResults.map(async x=>{const data=new Uint8Array(await x.blob.arrayBuffer());let s='';for(let i=0;i<data.length;i+=8192)s+=String.fromCharCode(...data.subarray(i,i+8192));return {...x,blob:btoa(s)}}))}}, {target,modes});
  for(const r of res.finalResults){const dest=basename(f,extname(f))+'_'+(target?'4K':'2x')+'_'+(r.plus?'Plus':'Natural')+(target?'.jpg':'.png');writeFileSync(resolve(output,dest),Buffer.from(r.blob,'base64'));delete r.blob;}
  report.tests.push({file:basename(f),...res});console.log('fixture',report.tests.at(-1));save();
 }
 if(!process.env.SKIP_NEGATIVES){
  // deny transfer at network layer; explicitly require model when no session has been initialized.
  await context.setOffline(true);
  const nextPage=await context.newPage();report.offlineNavigation=await nextPage.goto('http://127.0.0.1:8176').then(()=>false,()=>true);
  await nextPage.close();await context.setOffline(false);
 }
 }finally{clearInterval(timer);save()}
}finally{if(browser)await browser.close();server.kill();}
