import {chromium} from 'playwright-core';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdirSync,readFileSync,writeFileSync,statSync,createReadStream,existsSync} from 'node:fs';
import {resolve,basename,extname,join} from 'node:path';
import http from 'node:http';
const shell=promisify(execFile);
const output=resolve(process.env.OUT||'win-results');mkdirSync(output,{recursive:true});
const files=process.argv.slice(2);if(!files.length)throw Error('Only explicit synthetic fixtures permitted.');
const allowed=new Set(['/','/index.html','/main.mjs','/worker.mjs','/finish.mjs','/x4plus.onnx','/node_modules/onnxruntime-web/dist/ort.webgpu.min.mjs','/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.mjs','/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm','/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs','/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm']);
const mime={'.mjs':'text/javascript','.html':'text/html','.onnx':'application/octet-stream','.wasm':'application/wasm'};
const origin='http://127.0.0.1:8176';let serverRequests=[],failedRequests=[],violations=[],phase='init',denyModel=false;
const headers={'Content-Security-Policy':"default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self'; img-src blob:; style-src 'self'; base-uri 'none'; form-action 'none'; font-src 'none'; object-src 'none';"};
const server=http.createServer((req,res)=>{
 const ok=req.method==='GET'&&allowed.has(req.url)&&!(denyModel&&req.url==='/x4plus.onnx');
 serverRequests.push({phase,method:req.method,path:req.url,contentLength:req.headers['content-length']||null,ok});
 if(!ok){res.writeHead(denyModel?503:404,headers);res.end();return}
 const p=req.url==='/'?'/index.html':req.url;
 let f=resolve('.'+p);const size=statSync(f).size;res.writeHead(200,{...headers,'Content-Type':mime[extname(f)],'Content-Length':size});createReadStream(f).pipe(res);
});
let browser,context,timer,busy=false;
try{
 await new Promise((a,j)=>{server.once('error',j);server.listen(8176,'127.0.0.1',a)});
 browser=await chromium.launch({executablePath:join(process.env['ProgramFiles(x86)'],'Microsoft','Edge','Application','msedge.exe'),headless:false,ignoreDefaultArgs:['--no-sandbox'],args:['--disable-background-networking','--no-first-run','--no-default-browser-check']});
 const c=await browser.newContext({serviceWorkers:'block'});context=c;
 let requests=[],warnings=[];
 await c.route('**/*',async r=>{const req=r.request();let u=new URL(req.url());const ok=u.origin===origin&&allowed.has(u.pathname)&&!u.search&&req.method()==='GET'&&!req.postData();requests.push({phase,method:req.method(),url:u.origin+u.pathname,allowed:ok});if(ok)await r.continue();else{violations.push({phase,url:req.url()});await r.abort()}});
 c.on('requestfailed',r=>failedRequests.push({phase,method:r.method(),url:r.url(),failure:r.failure()?.errorText}));
 const page=await c.newPage();page.on('console',m=>{if(['warning','error'].includes(m.type())){warnings.push(m.text());console.log('CONSOLE',m.text().slice(0,350));}});page.on('pageerror',e=>warnings.push(String(e)));
 const client=await browser.newBrowserCDPSession();
 const gpu=await client.send('SystemInfo.getInfo');
 let peakRssKb=0,rssSamples=0,peakByPhase={},dedicatedGpuPeakBytes=null,memoryErrors=[],memorySamples=[];
 const report={browser:browser.version(),platform:process.platform,renderer:gpu.gpu.auxAttributes?.glRenderer,gpuFeatures:gpu.gpu.featureStatus,requests,violations,failedRequests,serverRequests,warnings,tests:[],negatives:{}};
 const save=()=>writeFileSync(resolve(output,'benchmark.json'),JSON.stringify({...report,peakRssKb,rssSamples,peakByPhase,dedicatedGpuPeakBytes,memoryErrors,memorySamples},null,2));
 const rss=async()=>{if(busy)return;busy=true;try{
 const ids=(await client.send('SystemInfo.getProcessInfo')).processInfo.map(x=>x.id);const joined=ids.join(',');const when=phase;
 const command='(Get-Process -Id '+joined+' -ErrorAction SilentlyContinue | Measure-Object -Property WorkingSet64 -Sum).Sum';
 const {stdout}=await shell('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],{timeout:3000,windowsHide:true});
 const kb=Number(stdout.trim())/1024;if(Number.isFinite(kb)&&kb>0){rssSamples++;peakRssKb=Math.max(peakRssKb,kb);peakByPhase[when]=Math.max(peakByPhase[when]||0,kb);memorySamples.push({phase:when,kb});}
 }catch(e){memoryErrors.push(String(e).slice(0,300))}finally{busy=false}};
 phase='page startup';await page.goto(origin);await page.waitForFunction(()=>window.probe);
 await rss();timer=setInterval(rss,600);
 phase='cold';report.coldInit=await page.evaluate(()=>probe.init(false,false));console.log('cold',report.coldInit);save();
 phase='warm';report.warmInit=await page.evaluate(()=>probe.init(true,false));console.log('warm',report.warmInit);save();
 for(const f of files){
  phase=basename(f);const practical=basename(f).startsWith('practical'),target=practical?3840:0,modes=practical?[true]:[true,false];
  await page.locator('#file').setInputFiles(f);
  const res=await page.evaluate(async({target,modes})=>{probe.resetHeartbeat();const a=await probe.restore(document.querySelector('#file').files[0],target,256,modes);let heartbeat=probe.heartbeat();return {...a,heartbeat,finalResults:await Promise.all(a.finalResults.map(async x=>{const data=new Uint8Array(await x.blob.arrayBuffer());let s='';for(let i=0;i<data.length;i+=8192)s+=String.fromCharCode(...data.subarray(i,i+8192));return {...x,blob:btoa(s)}}))}}, {target,modes});
  for(const r of res.finalResults){const dest=basename(f,extname(f))+'_'+(target?'4K':'2x')+'_'+(r.plus?'Plus':'Natural')+(target?'.jpg':'.png');writeFileSync(resolve(output,dest),Buffer.from(r.blob,'base64'));delete r.blob;}
  report.tests.push({file:basename(f),...res});console.log('fixture',report.tests.at(-1));save();
 }
 phase='unavailable-model';
 denyModel=true;
 const test=await c.newPage();await test.goto(origin);await test.waitForFunction(()=>window.probe);
 report.negatives.modelUnavailable=await test.evaluate(()=>probe.init(false,false).then(()=>({unexpectedSuccess:true}),err=>({error:String(err)})));
 console.log('unavailable model',report.negatives.modelUnavailable);
 denyModel=false;
 phase='recover-model';report.negatives.recoverModel=await test.evaluate(()=>probe.init(false,false).then(x=>({ok:true,device:x.info})).catch(e=>({error:String(e)})));console.log('recovery',report.negatives.recoverModel);
 await test.close();
 phase='offline';await c.setOffline(true);const offline=await c.newPage();report.negatives.offlineNavigation=await offline.goto(origin).then(()=>({unexpectedSuccess:true}),e=>({error:String(e).slice(0,200)}));await offline.close();await c.setOffline(false);
 phase='offline-recovered';const recovery=await c.newPage();report.negatives.offlineRecovered=await recovery.goto(origin).then(()=>true,()=>false);await recovery.close();
 console.log('offline',report.negatives.offlineNavigation,'recovery',report.negatives.offlineRecovered);
 save();
 }catch(e){console.error(e);process.exitCode=1;}finally{if(timer)clearInterval(timer);if(context)await context.close();if(browser)await browser.close();await new Promise(resolve=>server.close(resolve))}
