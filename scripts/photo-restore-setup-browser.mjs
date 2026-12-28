// Opt-in real, public upstream model download. No photos/weights uploaded.
// Running the default offline repository gate never downloads a model.
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {createServer} from 'node:http';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve,sep,extname,join} from 'node:path';
import {MODEL} from '../public/model-setup/photo-restore.mjs';
import {createHash} from 'node:crypto';
import pngjs from 'pngjs';
const out=resolve(process.env.PHOTO_RESTORE_EVIDENCE_DIR||'test-results/photo-restore-setup');
await mkdir(out,{recursive:true});
const supplied=process.env.PHOTO_RESTORE_REVIEW_ORIGIN;
let server;
const staticRoot=resolve('out');
const mime={'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.json':'application/json','.css':'text/css','.woff2':'font/woff2','.png':'image/png','.gz':'application/gzip'};
if(!supplied){
  const headerSpec=await readFile(join(staticRoot,'_headers'),'utf8');
  const workerCsp=headerSpec.match(/\/tools\/model-setup\/photo-restore\.mjs\n  Content-Security-Policy: ([^\n]+)/)?.[1];assert.ok(workerCsp);
  server=createServer(async(req,res)=>{
    try{
      const p=new URL(req.url,'http://localhost').pathname.replace(/^\/tools\/?/,'');
      const file=resolve(staticRoot,(p||'index')+(extname(p)?'':'.html'));
      if(!file.startsWith(staticRoot+sep))throw Error('bad path');
      const headers={'content-type':mime[extname(file)]||'application/octet-stream'};
      if(p==='model-setup/photo-restore.mjs')headers['Content-Security-Policy']=workerCsp;
      res.writeHead(200,headers).end(await readFile(file));
    }catch{res.writeHead(404).end();}
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
}
const origin=supplied||'http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({channel:process.env.PHOTO_RESTORE_BROWSER||'chrome',headless:process.platform!=='win32',args:['--disable-background-networking','--no-first-run']});
const report={browser:browser.version(),origin,checks:{},requests:[],errors:[],metrics:{}};
const cdp=await browser.newBrowserCDPSession();report.renderer=(await cdp.send('SystemInfo.getInfo')).gpu.auxAttributes?.glRenderer;
let phase='initial',denyModel=false,denyPrimary=false,delayModel=false,badPrimary='';
function permitted(request){
  const u=new URL(request.url());
  const read=['GET','HEAD'].includes(request.method())&&!request.postData()&&![u.href,...Object.values(request.headers())].some(v=>/synthetic-private-canary-photo/i.test(v));
  if(u.origin===origin)return read&&(!u.search||(/^\/tools\/(?:icon[12]|apple-icon)\.png$/.test(u.pathname)&&[...u.searchParams.keys()].every(k=>/^(?:icon[12]|apple-icon)\.[a-z0-9]+\.png$/.test(k))))&&(/^\/tools\/photo-restore\/?$/.test(u.pathname)||/^\/tools\/_next\/static\//.test(u.pathname)||/^\/tools\/photo-restore-engine\//.test(u.pathname)||u.pathname==='/tools/model-setup/photo-restore.mjs'||/^\/tools\/(?:favicon.ico|apple-icon.png|icon[12].png)$/.test(u.pathname));
  if(!read||request.headers()['referer']||phase!=='setup')return false;
  if([MODEL.source,MODEL.fallbackSource].includes(request.url()))return true;
  let p=request.redirectedFrom();while(p?.redirectedFrom())p=p.redirectedFrom();
  return u.protocol==='https:'&&(u.hostname==='cdn-lfs-cn-1.modelscope.cn'&&p?.url()===MODEL.source||u.hostname.endsWith('.cdn.hf.co')&&p?.url()===MODEL.fallbackSource);
}
let context;
async function start(){
  context=await browser.newContext({acceptDownloads:true,viewport:{width:1240,height:814},serviceWorkers:'block'});
  context.on('requestfailed',r=>console.log('request failed',new URL(r.url()).hostname,r.failure()?.errorText));
  context.on('request',r=>{
    const u=new URL(r.url());const allowed=permitted(r);
    report.requests.push({phase,host:u.host,path:u.origin===origin?u.pathname:[MODEL.source,MODEL.fallbackSource].includes(r.url())?u.pathname:'[redacted signed CDN path]',method:r.method(),body:!!r.postData(),referrer:!!r.headers()['referer'],allowed});
  });
  await context.route('**/*',async route=>{
    const r=route.request();
    if(!permitted(r))return route.abort();
    if(r.url()===MODEL.source&&delayModel){await new Promise(r=>setTimeout(r,5000));}
    if([MODEL.source,MODEL.fallbackSource].includes(r.url())&&denyModel||r.url()===MODEL.source&&denyPrimary)return route.abort();
    if(r.url()===MODEL.source&&badPrimary)return route.fulfill({status:200,contentType:'application/octet-stream',headers:{'access-control-allow-origin':'*'},body:Buffer.alloc(MODEL.checkpointSize+(badPrimary==='oversize'?1:0))});
    try{await route.continue();}catch{/* cancelled request */}
  });
  const page=await context.newPage();page.setDefaultTimeout(90000);
  page.on('pageerror',e=>report.errors.push(String(e)));
  page.on('console',m=>{if(m.type()==='error')console.log('Browser console error:',m.text().replace(/https:\/\/[^ ]+/g,'[URL]'));});
  await page.goto(origin+'/tools/photo-restore');
  await page.getByRole('button',{name:'切换为英文'}).click();
  return page;
}
const ready=p=>p.getByText('Model ready · Local GPU',{exact:true}).waitFor({timeout:180000});
const prepare=p=>p.getByRole('button',{name:'Prepare model (free)',exact:true});
const cacheInfo=p=>p.evaluate(async data=>{
  const root=await navigator.storage.getDirectory();
  try{
    const d=await root.getDirectoryHandle('photo-restore-models');
    const file=await(await d.getFileHandle('x4plus-'+data+'.onnx')).getFile();
    const sha=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer())),v=>v.toString(16).padStart(2,'0')).join('');
    return{size:file.size,sha};
  }catch{return null;}
},MODEL.onnxSha);
async function restore(page,large=false){
  phase='photo';
  const png=new pngjs.PNG({width:large?1920:128,height:large?1440:96});
  for(let i=0;i<png.data.length;i+=4){png.data[i]=i%249;png.data[i+1]=(i*3)%243;png.data[i+2]=(i*7)%231;png.data[i+3]=255;}
  const bytes=pngjs.PNG.sync.write(png);
  await page.getByRole('button',{name:large?'4K':'2×',exact:true}).click();
  await page.getByLabel('Add photos',{exact:true}).setInputFiles({name:'synthetic-private-canary-photo.png',mimeType:'image/png',buffer:bytes});
  await page.getByRole('button',{name:'Enhance selected photo',exact:true}).click();
  const save=page.getByRole('button',{name:'Save restored photo',exact:true});
  await save.waitFor({timeout:180000});
  const [download]=await Promise.all([page.waitForEvent('download'),save.click()]);
  const image=new Uint8Array(await readFile(await download.path()));
  const dimensions=await page.evaluate(async b=>{const i=await createImageBitmap(new Blob([Uint8Array.from(b)],{type:'image/jpeg'}));const out=[i.width,i.height];i.close();return out;},Array.from(image));
  assert.deepEqual(dimensions,large?[3840,2880]:[256,192]);
  return {dimensions,bytes:image.length,sha:createHash('sha256').update(image).digest('hex')};
}
try{
  let page=await start();
  await page.waitForTimeout(600);
  assert.equal(report.requests.filter(r=>r.host!==new URL(origin).host).length,0,'No automatic model download');
  assert.equal(await cacheInfo(page),null);report.checks.noAutoDownload=true;
  await page.screenshot({path:join(out,'setup-before.png')});
  // Explicit cold setup: live direct publisher download.
  const second=await context.newPage();await second.goto(origin+'/tools/photo-restore');await second.getByRole('button',{name:'切换为英文'}).click();
  phase='setup';const startMs=Date.now();await prepare(page).click();await prepare(second).click();const observer=setInterval(async()=>{try{console.log('setup status',await page.getByRole('status').textContent());}catch{}},5000);try{await ready(page);}finally{clearInterval(observer);}
  report.metrics.coldMs=Date.now()-startMs;await ready(second);await second.close();report.checks.concurrentTabsShareSingleDownload=true;report.checks.coldCache=await cacheInfo(page);
  assert.deepEqual(report.checks.coldCache,{size:MODEL.onnxSize,sha:MODEL.onnxSha});
  assert.equal(report.requests.filter(r=>r.host==='modelscope.cn').length,1);
  assert.equal(report.requests.filter(r=>r.host==='cdn-lfs-cn-1.modelscope.cn').length,1);
  assert.equal(report.requests.filter(r=>r.host==='huggingface.co').length,0);
  await page.screenshot({path:join(out,'setup-ready.png')});
  report.metrics.coldRestoration=await restore(page);
  if(process.env.PHOTO_RESTORE_SETUP_LARGE==='1'){await page.getByRole('button',{name:'Clear',exact:true}).click();const largeStart=Date.now();report.metrics.cold4K={...await restore(page,true),elapsedMs:Date.now()-largeStart};await page.screenshot({path:join(out,'setup-4k-ready.png')});}
  // Reloading is explicit; no second download when user prepares a cached model.
  phase='reload';await page.reload();await page.getByRole('button',{name:'切换为英文'}).click();
  const extBefore=report.requests.filter(r=>r.host!==new URL(origin).host).length;
  phase='setup';denyModel=true;const warmMs=Date.now();await prepare(page).click();await ready(page);report.metrics.warmMs=Date.now()-warmMs;
  assert.equal(report.requests.filter(r=>r.host!==new URL(origin).host).length,extBefore);
  await context.setOffline(true);
  report.metrics.warmOfflineRestoration=await restore(page);
  assert.equal(report.metrics.warmOfflineRestoration.sha,report.metrics.coldRestoration.sha);
  report.checks.warmReuse=true;
  await context.setOffline(false);
  await context.close();
  // Fresh profile: simulated primary transport failure, actual second source.
  denyModel=false;denyPrimary=true;
  phase='initial';page=await start();phase='setup';
  const startFallback=Date.now();await prepare(page).click();await ready(page);
  report.metrics.hfFallbackMs=Date.now()-startFallback;
  assert.deepEqual(await cacheInfo(page),{size:MODEL.onnxSize,sha:MODEL.onnxSha});
  assert.ok(report.requests.some(r=>r.host==='huggingface.co'));
  assert.ok(report.requests.some(r=>r.host.endsWith('.cdn.hf.co')));
  report.metrics.hfRestoration=await restore(page);
  assert.equal(report.metrics.hfRestoration.sha,report.metrics.coldRestoration.sha);
  report.checks.samePinnedFallback=true;await context.close();denyPrimary=false;

  // Exact-size corrupt response must fail closed, never retry a second source.
  phase='initial';page=await start();phase='setup';badPrimary='checksum';
  const hfBefore=report.requests.filter(r=>r.host==='huggingface.co').length;
  await prepare(page).click();await page.getByRole('status').filter({hasText:'Model checksum mismatch'}).waitFor();
  assert.equal(report.requests.filter(r=>r.host==='huggingface.co').length,hfBefore);
  assert.equal(await cacheInfo(page),null);report.checks.checksumFailureNoFallback=true;
  await context.close();badPrimary='';
  phase='initial';page=await start();phase='setup';badPrimary='oversize';
  const hfBeforeOversize=report.requests.filter(r=>r.host==='huggingface.co').length;
  await prepare(page).click();await page.getByRole('status').filter({hasText:'Model response exceeds the verified size'}).waitFor();
  assert.equal(report.requests.filter(r=>r.host==='huggingface.co').length,hfBeforeOversize);
  assert.equal(await cacheInfo(page),null);report.checks.oversizeNoFallback=true;
  await context.close();badPrimary='';

  // Fresh browser profile: interruption, unavailable network and manual fallback.
  phase='initial';page=await start();phase='setup';delayModel=true;denyModel=true;
  const started=new Promise(resolve=>{const listener=r=>{if(r.url()===MODEL.source){context.off('request',listener);resolve();}};context.on('request',listener);});
  await prepare(page).click();await Promise.race([started,new Promise((_,reject)=>setTimeout(()=>reject(Error('No download request')),15000))]);await page.getByRole('button',{name:'Stop',exact:true}).click();
  await page.getByRole('status').filter({hasText:'Model setup stopped'}).waitFor();
  assert.equal(await cacheInfo(page),null);report.checks.cancelNoCache=true;
  delayModel=false;await prepare(page).click();
  await page.getByRole('status').filter({hasText:'Model download unavailable'}).waitFor();
  assert.equal(await cacheInfo(page),null);report.checks.deniedNetworkNoCache=true;
  await page.evaluate(async sha=>{const root=await navigator.storage.getDirectory(),dir=await root.getDirectoryHandle('photo-restore-models',{create:true});const f=await dir.getFileHandle('x4plus-'+sha+'.onnx',{create:true});const w=await f.createWritable();await w.write(new Uint8Array([1,2,3]));await w.close();},MODEL.onnxSha);
  await prepare(page).click();await page.getByRole('status').filter({hasText:'Model download unavailable'}).waitFor();assert.equal((await cacheInfo(page)).size,3);report.checks.corruptCacheRejected=true;
  const pth=process.env.PHOTO_RESTORE_PTH_FILE;
  if(pth){
    phase='manual';await page.locator('input[accept=".onnx,.pth"]').setInputFiles(pth);await ready(page);
    assert.deepEqual(await cacheInfo(page),{size:MODEL.onnxSize,sha:MODEL.onnxSha});
    report.metrics.manualRestoration=await restore(page);
    assert.equal(report.metrics.manualRestoration.sha,report.metrics.coldRestoration.sha);report.checks.officialPthLocalFallback=true;
  }
  assert.deepEqual(report.requests.filter(r=>!r.allowed),[]);
  assert.deepEqual(report.errors,[]);
  console.log(JSON.stringify({checks:report.checks,metrics:report.metrics,requests:report.requests.length}));
}finally{await writeFile(join(out,'setup-report.json'),JSON.stringify(report,null,2));if(context)await context.close();await browser.close();if(server)await new Promise(r=>server.close(r));}
