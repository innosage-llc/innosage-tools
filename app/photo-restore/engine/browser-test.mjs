// Run only with explicitly authorized private model and synthetic fixtures.
import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../../..');
const [model,fixture,width="2560",height="3840",tiles="35",target="3840"]=process.argv.slice(2);
if(!model||!fixture) throw Error('Usage: node browser-test.mjs PRIVATE_MODEL SYNTHETIC_FIXTURE');
const prefix='/tools/photo-restore-engine/';
const allowed=new Set(['worker.mjs','finish.mjs','runtime/ort.webgpu.min.mjs','runtime/ort-wasm-simd-threaded.asyncify.mjs','runtime/ort-wasm-simd-threaded.asyncify.wasm.gz']);
const server=createServer((req,res)=>{
 const name=req.url?.startsWith(prefix)?req.url.slice(prefix.length):'';
 if(req.method!=='GET'){res.writeHead(403);return res.end();}
 if(req.url==='/'){res.writeHead(200,{'Content-Type':'text/html'});return res.end('<input id="model" type="file"><input id="photo" type="file">');}
 if(!allowed.has(name)){res.writeHead(404);return res.end();}
 const path=resolve(root,'public/photo-restore-engine',name);
 if(!existsSync(path)){res.writeHead(404);return res.end();}
 res.writeHead(200,{'Content-Type':name.endsWith('.mjs')?'text/javascript':'application/octet-stream'});
 res.end(readFileSync(path));
});
await new Promise((r,j)=>{server.once('error',j);server.listen(0,'127.0.0.1',r);});
const origin='http://127.0.0.1:'+server.address().port;
let browser,timer;
try{
 browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
 const page=await browser.newPage();
 let peakAggregateRssKb=0,sampling=false;
 const cdp=await browser.newBrowserCDPSession();
 timer=setInterval(async()=>{if(sampling||process.platform!=='darwin')return;sampling=true;try{
  const ids=(await cdp.send('SystemInfo.getProcessInfo')).processInfo.map(x=>x.id);
  const rss=execFileSync('ps',['-o','rss=','-p',ids.join(',')],{encoding:'utf8'}).trim().split(/\s+/).map(Number).reduce((a,b)=>a+b,0);
  peakAggregateRssKb=Math.max(peakAggregateRssKb,rss);
 }catch{/* advisory only */}finally{sampling=false;}},500);

 const unexpected=[];
 await page.route('**/*',r=>{const u=new URL(r.request().url());if(u.origin===origin&&r.request().method()==='GET'&&!u.search&&(u.pathname==='/'||allowed.has(u.pathname.slice(prefix.length)))) return r.continue();unexpected.push(r.request().url());return r.abort();});
 await page.goto(origin);
 await page.locator('#model').setInputFiles(model);
 await page.locator('#photo').setInputFiles(fixture);
 const results=await page.evaluate(async(target)=>{
  const worker=new Worker('/tools/photo-restore-engine/worker.mjs',{type:'module'});
  const updates=[];
  const run=(command,args)=>new Promise((resolve,reject)=>{
   worker.onerror=reject;
   worker.onmessage=({data})=>{if(data.progress)updates.push(data.progress);else if(data.error)reject(Error(data.error));else resolve(data.value);};
   worker.postMessage({command,args});
  });
  let missing=false;try{await run('init',[]);}catch{missing=true;}
  let invalid=false;try{await run('init',[new Blob(['bad'])]);}catch{invalid=true;}
  await run('init',[document.querySelector('#model').files[0]]);
  const photo=document.querySelector('#photo').files[0];
  const out=await run('restore',[photo,{target,plus:true,format:'jpg'}]);
  const bitmap=await createImageBitmap(out.blob);
  const result={missing,invalid,updates,dimensions:[bitmap.width,bitmap.height],reported:[out.width,out.height],mime:out.blob.type,size:out.blob.size,tiles:out.tiles,totalMs:out.totalMs};
  bitmap.close();worker.terminate();return result;
 },Number(target));
 assert(results.missing&&results.invalid);
 assert.deepEqual(results.dimensions,[Number(width),Number(height)]);assert.deepEqual(results.reported,results.dimensions);
 assert.equal(results.mime,'image/jpeg');assert(results.size>1000);assert.equal(results.tiles,Number(tiles));
 assert(results.updates.some(p=>p.phase==='initialize'&&p.fraction===1));
 assert(results.updates.some(p=>p.phase==='inference'&&p.fraction===1));
 assert(results.updates.some(p=>p.phase==='export'&&p.fraction===1));
 assert.deepEqual(unexpected,[]);
 console.log(JSON.stringify({...results,updates:results.updates.length,unexpected,peakAggregateRssKb},null,2));
}finally{clearInterval(timer);await browser?.close();await new Promise(r=>server.close(r));}
