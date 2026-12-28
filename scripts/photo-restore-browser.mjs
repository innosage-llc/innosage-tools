import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import pngjs from 'pngjs';
import http from 'node:http';
import {readFile,writeFile,mkdtemp,mkdir,rm} from 'node:fs/promises';
import {extname,resolve,sep,join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
const model=process.env.PHOTO_RESTORE_MODEL_FILE;
if(!model)throw Error('Set PHOTO_RESTORE_MODEL_FILE to the privately verified ONNX; no model is included');
const out=resolve(process.env.PHOTO_RESTORE_EVIDENCE_DIR||'test-results/photo-restore');await mkdir(out,{recursive:true});
const sup=process.env.PHOTO_RESTORE_REVIEW_ORIGIN;let server;
const mime={'.html':'text/html','.mjs':'text/javascript','.js':'text/javascript','.css':'text/css','.txt':'text/plain','.json':'application/json','.woff2':'font/woff2','.png':'image/png','.jpg':'image/jpeg','.gz':'application/gzip'};
if(!sup){const root=resolve('out');server=http.createServer(async(req,res)=>{
  try{const path=decodeURIComponent(new URL(req.url,'http://localhost').pathname).replace(/^\/tools(?:\/|$)/,'').replace(/^\/+|\/+$/g,'');const file=resolve(root,path+(extname(path)?'':'.html'));if(!file.startsWith(root+sep))throw Error('Invalid route');
    res.writeHead(200,{'content-type':mime[extname(file)]||'application/octet-stream'});res.end(await readFile(file));
  }catch{res.writeHead(404).end();}
});await new Promise(r=>server.listen(0,'127.0.0.1',r));}
const origin=sup||'http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({channel:process.env.PHOTO_RESTORE_BROWSER||'chrome',headless:process.platform!=='win32',args:['--disable-background-networking','--no-first-run']});
const context=await browser.newContext({acceptDownloads:true,viewport:{width:1240,height:814},serviceWorkers:'block'});
const page=await context.newPage();page.setDefaultTimeout(60000);
const violations=[],requests=[],errors=[];
await context.route('**/*',async route=>{
 const req=route.request(),u=new URL(req.url());
 const allowed=u.origin===origin&&['GET','HEAD'].includes(req.method())&&!req.postData()&&
  (/^\/tools\/photo-restore\/?$/.test(u.pathname)||/^\/tools\/_next\/static\//.test(u.pathname)||u.pathname==='/tools/model-setup/photo-restore.mjs'||
   /^\/tools\/photo-restore-engine\/(?:worker\.mjs|finish\.mjs|runtime\/[a-z0-9.\-]+)$/i.test(u.pathname)||
   /^\/tools\/(?:favicon.ico|apple-icon.png|icon[0-9]*.png)$/.test(u.pathname))&&
  !u.href.includes('synthetic-private')&&!/\.onnx|\.pth/i.test(u.pathname)&&(!u.search||(/^\/tools\/(?:icon[12]|apple-icon)\.png$/.test(u.pathname)&&[...u.searchParams.keys()].every(key=>/^(?:icon[12]|apple-icon)\.[a-z0-9]+\.png$/.test(key))));
 requests.push({path:u.pathname,method:req.method(),allowed});
 if(allowed)await route.continue();else{violations.push(u.pathname);await route.abort();}
});
page.on('pageerror',e=>errors.push(String(e)));
const report={requests,violations,errors,checks:{},peakAggregateRssKb:0};
const cdp=await browser.newBrowserCDPSession();
const gpu=await cdp.send('SystemInfo.getInfo');report.renderer=gpu.gpu.auxAttributes?.glRenderer;
let timer,busy=false,phase='';
async function rss(){if(busy)return;busy=true;try{if(process.platform==='darwin'){const ids=(await cdp.send('SystemInfo.getProcessInfo')).processInfo.map(x=>x.id);const sum=execFileSync('ps',['-o','rss=','-p',ids.join(',')],{encoding:'utf8'}).trim().split(/\s+/).map(Number).reduce((a,b)=>a+b,0);report.peakAggregateRssKb=Math.max(report.peakAggregateRssKb,sum);}}catch{/* sampling advisory */}finally{busy=false;}}
const choose=page.locator('input[accept=".onnx,.pth"]'),files=page.getByLabel('Add photos',{exact:true}),status=page.getByRole('status');
const button=(name)=>page.getByRole('button',{name,exact:true});
function png(w,h,seed=1,transparent=false){const im=new pngjs.PNG({width:w,height:h});for(let n=0;n<w*h;n++){const j=n*4;im.data[j]=(n*31+seed)%256;im.data[j+1]=(n*7+seed*3)%256;im.data[j+2]=(n*13+seed*7)%256;im.data[j+3]=transparent&&n===0?0:255;}return pngjs.PNG.sync.write(im);}
const input=(name,w,h,seed,transparent=false)=>({name,mimeType:'image/png',buffer:png(w,h,seed,transparent)});
const count=async(n)=>{await page.waitForFunction(v=>document.querySelectorAll('[data-item-id]').length===v,n);};
async function dimensions(bytes,type){return page.evaluate(async({b,type})=>{const image=await createImageBitmap(new Blob([Uint8Array.from(b)],{type}));const r=[image.width,image.height];image.close();return r;},{b:[...bytes],type});}
async function getDownload(action){const [file]=await Promise.all([page.waitForEvent('download',{timeout:180000}),action()]);return {name:file.suggestedFilename(),bytes:await readFile(await file.path())};}
async function clear(){await button('Clear').click();await count(0);}
async function waitDone(n){await page.waitForFunction(n=>[...document.querySelectorAll('[data-item-id]')].filter(e=>e.innerText.includes('Done')).length===n,n,{timeout:180000});}
const temp=await mkdtemp(join(tmpdir(),'photo-restore-e2e-'));
try{
 await page.goto(origin+'/tools/photo-restore');await page.getByRole('button',{name:'切换为英文'}).click();
 await choose.setInputFiles({name:'bad.onnx',mimeType:'application/octet-stream',buffer:Buffer.from('invalid')});
 await status.filter({hasText:/Incorrect local model size/i}).waitFor();report.checks.rejectModel=true;
 await choose.setInputFiles(model);await page.getByText('Model ready · Local GPU',{exact:true}).waitFor({timeout:60000});
 report.checks.realModel=true;
 await button('2×').click();
 // Content dedup despite different names; same filename+different content kept.
 await files.setInputFiles([input('synthetic-private-same.png',96,64,1),input('synthetic-private-same.png',96,64,2),input('duplicate-rename.png',96,64,1),input('qualified-2k.png',2048,32,3),input('qualified-4k.png',3840,32,4),input('transparent.png',96,64,6,true),{name:'broken.png',mimeType:'image/png',buffer:Buffer.from('broken')}]);
 await count(5);
 await button('2K').click();await count(3);
 await button('4K').click();await count(4);
 await button('2×').click();await count(5);
 report.checks.catalogBoundariesAndDedup=true;
 await clear();
 // Directory input must not recurse into the selected folder.
 const dir=join(temp,'folder');await mkdir(join(dir,'nested'),{recursive:true});
 await writeFile(join(dir,'only-immediate.png'),png(96,64,11));await writeFile(join(dir,'nested','ignored.png'),png(96,64,12));
 await page.getByLabel('Import folder',{exact:true}).setInputFiles(dir);await count(1);report.checks.folder=true;await clear();
 await files.setInputFiles([resolve('spikes/photo-restore-m0/testdata/practical-portrait1080x1620.jpg')]);await count(1);
 await button('4K').click();timer=setInterval(()=>void rss(),500);const begin=Date.now();
 await button('Enhance selected photo').click();await waitDone(1);
 const restored=await getDownload(()=>button('Save restored photo').click());assert.deepEqual(await dimensions(restored.bytes,'image/jpeg'),[2560,3840]);report.checks.portrait={elapsedMs:Date.now()-begin,bytes:restored.bytes.length,name:restored.name};
 const divider=page.getByRole('slider');assert.equal(await divider.getAttribute('aria-valuenow'),'50');await divider.focus();await page.keyboard.press('ArrowRight');assert.notEqual(await divider.getAttribute('aria-valuenow'),'50');
 await button('100%').click();const bounds=await page.getByTestId('photo-plane').boundingBox();assert.equal(Math.round(bounds.width),2560);assert.equal(Math.round(bounds.height),3840);await button('Fit').click();
 await page.screenshot({path:join(out,'desktop-review.png')});await page.setViewportSize({width:390,height:844});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);await page.screenshot({path:join(out,'narrow-review.png')});await page.setViewportSize({width:1240,height:814});report.checks.compareKeyboardAndNarrow=true;
 await clear();await button('2×').click();await button('PNG').click();await button('Natural').click();await context.setOffline(true);await files.setInputFiles([input('valid.png',96,64,7),input('transparent.png',96,64,8,true)]);await count(2);
 // Error isolation and actual PNG batch export, including transparency error.
 const pngzip=await getDownload(()=>page.getByRole('button',{name:/Enhance & export batch/}).click());assert.equal(pngzip.bytes.readUInt32LE(pngzip.bytes.length-22),0x06054b50);assert.equal(pngzip.bytes.readUInt16LE(pngzip.bytes.length-12),1);report.checks.errorIsolation=true;report.checks.warmOffline=true;await context.setOffline(false);
 await clear();await button('Clarity+').click();const first=join(temp,'first.png');await writeFile(first,png(96,64,9));await files.setInputFiles([first,resolve('spikes/photo-restore-m0/testdata/practical-portrait1080x1620.jpg')]);await count(2);
 // Only completed first photo remains on stop; no partial file.
 await page.getByRole('button',{name:/Enhance & export batch/}).click();await waitDone(1);await button('Stop').click();await button('Save completed batch').waitFor({timeout:60000});
 const partial=await getDownload(()=>button('Save completed batch').click());assert.equal(partial.bytes.readUInt16LE(partial.bytes.length-12),1);report.checks.stopKeepsCompleted=true;
 await clear();await button('JPG').click();await files.setInputFiles(Array.from({length:100},(_,i)=>input('batch-'+i+'.png',32,32,i+1)));await count(100);
 const batchStart=Date.now();phase='100 inputs';
 const multi=await getDownload(()=>page.getByRole('button',{name:/Enhance & export batch/}).click());assert.equal(multi.bytes.readUInt32LE(multi.bytes.length-22),0x06054b50);assert.equal(multi.bytes.readUInt16LE(multi.bytes.length-12),100);
 await writeFile(join(out,'batch.zip'),multi.bytes);
 report.checks.batch100={elapsedMs:Date.now()-batchStart,zipBytes:multi.bytes.length,entries:100};
 const repeated=await getDownload(()=>page.getByRole('button',{name:/Enhance & export batch/}).click());assert.equal(repeated.bytes.readUInt16LE(repeated.bytes.length-12),100);report.checks.cachedBatch=true;
 // A newly opened tab clears abandoned result directories without deleting
 // this active tab's locked private result directory.
 const stale='photo-restore-review-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
 const active=await page.evaluate(async(stale)=>{const root=await navigator.storage.getDirectory();await root.getDirectoryHandle(stale,{create:true});const names=[];for await(const [n] of root.entries())if(n.startsWith('photo-restore-review-')&&n!==stale)names.push(n);return names;},stale);
 assert.equal(active.length,1);
 const second=await context.newPage();await second.goto(origin+'/tools/photo-restore');
 await second.waitForFunction(async(stale)=>{const root=await navigator.storage.getDirectory();try{await root.getDirectoryHandle(stale);return false;}catch(e){return e.name==='NotFoundError';}},stale);
 assert.equal(await second.evaluate(async name=>{try{await(await navigator.storage.getDirectory()).getDirectoryHandle(name);return true;}catch{return false;}},active[0]),true);await second.close();report.checks.crossTabCleanup=true;
 await clear();
 await page.waitForFunction(async()=>{const root=await navigator.storage.getDirectory();for await(const [name] of root.entries())if(name.startsWith('photo-restore-review-'))return false;return true;});
 report.checks.clearRemovesTempResults=true;
 assert.deepEqual(violations,[]);assert.deepEqual(errors,[]);
 report.checks.noUnexpectedNetwork=true;
 console.log(JSON.stringify(report.checks,null,2));
}finally{if(timer)clearInterval(timer);report.lastPhase=phase;await writeFile(join(out,'benchmark.json'),JSON.stringify(report,null,2));await context.close();await browser.close();if(server)await new Promise(r=>server.close(r));await rm(temp,{recursive:true,force:true});}
