// Real WebGPU regression for native 4K and 2× size parity.
// Supply the already-verified private ONNX; never fetch or distribute weights.
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {createHash} from 'node:crypto';
import {readFile,writeFile,mkdir,mkdtemp,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join,resolve,extname,sep} from 'node:path';
import pngjs from 'pngjs';
const model=process.env.PHOTO_RESTORE_MODEL_FILE;
if(!model)throw Error('Set PHOTO_RESTORE_MODEL_FILE to the verified local ONNX');
const out=resolve(process.env.PHOTO_RESTORE_EVIDENCE_DIR||'test-results/photo-restore-large');await mkdir(out,{recursive:true});
const supplied=process.env.PHOTO_RESTORE_REVIEW_ORIGIN;let server;
const mime={'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css','.png':'image/png','.jpg':'image/jpeg','.woff2':'font/woff2','.gz':'application/gzip'};
if(!supplied){const root=resolve('out');
  server=createServer(async(req,res)=>{try{const p=new URL(req.url,'http://localhost').pathname.replace(/^\/tools\//,'');const f=resolve(root,p+(extname(p)?'':'.html'));if(!f.startsWith(root+sep))throw Error();const bytes=await readFile(f);res.writeHead(200,{'content-type':mime[extname(f)]||'application/octet-stream'}).end(bytes);}catch{res.writeHead(404).end();}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
}
const origin=supplied||'http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({channel:process.env.PHOTO_RESTORE_BROWSER||'chrome',headless:process.platform!=='win32',args:['--disable-background-networking','--no-first-run']});
const context=await browser.newContext({acceptDownloads:true,viewport:{width:1240,height:814},serviceWorkers:'block'});
const page=await context.newPage();page.setDefaultTimeout(60000);
const requests=[],violations=[],errors=[];let sampling=false,phase='boot',timer;
const report={requests,violations,errors,peakKbByPhase:{},cases:[],checks:{}};
const cdp=await browser.newBrowserCDPSession();const gpu=await cdp.send('SystemInfo.getInfo');report.renderer=gpu.gpu.auxAttributes?.glRenderer;report.browser=browser.version();
await context.route('**/*',async route=>{
  const req=route.request(),u=new URL(req.url());const allowed=u.origin===origin&&['GET','HEAD'].includes(req.method())&&!req.postData()&&
  (/^\/tools\/photo-restore\/?$/.test(u.pathname)||/^\/tools\/_next\/static\//.test(u.pathname)||u.pathname==='/tools/model-setup/photo-restore.mjs'||
  /^\/tools\/photo-restore-engine\/(?:[a-z0-9.\-]+\.mjs|runtime\/[a-z0-9.\-]+)$/i.test(u.pathname)||/^\/tools\/(?:favicon.ico|apple-icon.png|icon[12].png)$/.test(u.pathname))&&
  !/\.onnx|\.pth|private-fixture/i.test(u.href)&&(!u.search||(/^\/tools\/(?:icon[12]|apple-icon)\.png$/.test(u.pathname)&&[...u.searchParams.keys()].every(k=>/^(?:icon[12]|apple-icon)\.[a-z0-9]+\.png$/.test(k))));
  requests.push({path:u.pathname,method:req.method(),allowed});if(allowed)await route.continue();else{violations.push(u.pathname);await route.abort();}
});
page.on('pageerror',e=>errors.push(String(e)));
async function sample(){if(sampling)return;sampling=true;try{
  if(process.platform==='darwin'){const ids=(await cdp.send('SystemInfo.getProcessInfo')).processInfo.map(x=>x.id);const sum=execFileSync('ps',['-o','rss=','-p',ids.join(',')],{encoding:'utf8'}).trim().split(/\s+/).map(Number).reduce((a,b)=>a+b,0);report.peakKbByPhase[phase]=Math.max(sum,report.peakKbByPhase[phase]||0);}
  if(process.platform==='win32'){const ids=(await cdp.send('SystemInfo.getProcessInfo')).processInfo.map(x=>x.id);const sum=Number(execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',`(Get-Process -Id ${ids.join(',')} -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum`],{encoding:'utf8'}).trim())/1024;report.peakKbByPhase[phase]=Math.max(sum,report.peakKbByPhase[phase]||0);}
}catch{/* sampled metric */}finally{sampling=false;}}
const tmp=await mkdtemp(join(tmpdir(),'photo-restore-large-'));const button=name=>page.getByRole('button',{name,exact:true});
const file=page.getByLabel('Add photos',{exact:true}),chooser=page.locator('input[accept=".onnx,.pth"]');
function pattern(w,h,seed){const im=new pngjs.PNG({width:w,height:h});for(let y=0;y<h;y++)for(let x=0;x<w;x++){
 const i=4*(y*w+x);const band=(Math.floor(x/80)+Math.floor(y/80))%2;const r=(x*7+y*3+seed)%101;
 im.data[i]=(band?155:42)+r;im.data[i+1]=Math.floor(60+180*y/h);im.data[i+2]=Math.floor(50+140*x/w);im.data[i+3]=255;
 }return pngjs.PNG.sync.write(im);}
function addOrientation(jpeg,orientation){
 const exif=Buffer.alloc(36);exif.writeUInt16BE(0xffe1,0);exif.writeUInt16BE(34,2);exif.write('Exif\0\0',4,'ascii');exif.write('II',10,'ascii');exif.writeUInt16LE(42,12);exif.writeUInt32LE(8,14);exif.writeUInt16LE(1,18);exif.writeUInt16LE(274,20);exif.writeUInt16LE(3,22);exif.writeUInt32LE(1,24);exif.writeUInt16LE(orientation,28);
 return Buffer.concat([jpeg.subarray(0,2),exif,jpeg.subarray(2)]);
}
const hash=async f=>createHash('sha256').update(await readFile(f)).digest('hex');
async function createSource({name,w,h,orientation,seed}){
 const raw=pattern(w,h,seed);let data=raw;
 if(orientation){
   const jpeg=await page.evaluate(async input=>{
     const image=await createImageBitmap(new Blob([Uint8Array.from(input)],{type:'image/png'}));const c=document.createElement('canvas');c.width=image.width;c.height=image.height;c.getContext('2d').drawImage(image,0,0);image.close();
     const b=await new Promise(r=>c.toBlob(r,'image/jpeg',.94));c.width=1;return Array.from(new Uint8Array(await b.arrayBuffer()));
   },Array.from(raw));
   data=addOrientation(Buffer.from(jpeg),orientation);
 }
 const path=join(tmp,name);await writeFile(path,data);return path;
}
async function clear(){
 await button('Clear').click();await page.waitForFunction(()=>document.querySelectorAll('[data-item-id]').length===0);
}
async function execute(test){
 phase=test.label;const path=await createSource(test);const before=await hash(path);await button(test.size).click();
 await file.setInputFiles(path);await page.waitForFunction(()=>document.querySelectorAll('[data-item-id]').length===1);
 assert.equal(await button('Enhance selected photo').isEnabled(),true, 'ordinary aspect ratio must be eligible');
 // Sample main-thread responsiveness without changing product behavior.
 await page.evaluate(()=>{let last=performance.now();window.__probe={max:0,n:0};window.__probeTimer=setInterval(()=>{const now=performance.now(),p=window.__probe;p.max=Math.max(p.max,now-last);p.n++;last=now;},20);});
 const start=Date.now();await button('Enhance selected photo').click();
 await page.getByRole('button',{name:'Save restored photo'}).waitFor({timeout:360000});
 const [download]=await Promise.all([page.waitForEvent('download',{timeout:120000}),button('Save restored photo').click()]);
 const elapsedMs=Date.now()-start;const responsiveness=await page.evaluate(()=>{clearInterval(window.__probeTimer);return window.__probe;});
 const bytes=await readFile(await download.path());
 const decoded=await page.evaluate(async array=>{const bitmap=await createImageBitmap(new Blob([Uint8Array.from(array)],{type:'image/jpeg'}));const d=[bitmap.width,bitmap.height];bitmap.close();return d;},Array.from(bytes));
 assert.deepEqual(decoded,test.expected);assert.equal(await hash(path),before);
 const row={label:test.label,input:[test.w,test.h],orientation:test.orientation||1,expected:test.expected,decoded,elapsedMs,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),responsiveness,peakKb:report.peakKbByPhase[phase]||null};
 report.cases.push(row);console.log(JSON.stringify(row));await writeFile(join(out,test.label+'.jpg'),bytes);
 if(test.label==='4k-landscape-4by3')await page.screenshot({path:join(out,'4k-landscape-review.png')});
 await clear();
}
try{
 await page.goto(origin+'/tools/photo-restore');await page.getByRole('button',{name:'切换为英文'}).click();
 await chooser.setInputFiles(model);await page.getByText('Model ready · Local GPU',{exact:true}).waitFor({timeout:90000});
 timer=setInterval(()=>void sample(),500);
 const tests=[
 {label:'4k-landscape-4by3',name:'private-fixture-landscape.png',w:1920,h:1440,seed:1,size:'4K',expected:[3840,2880]},
 {label:'4k-square',name:'private-fixture-square.png',w:1536,h:1536,seed:2,size:'4K',expected:[3840,3840]},
 {label:'4k-exif6-portrait',name:'private-fixture-rotated.jpg',w:1920,h:1440,seed:3,orientation:6,size:'4K',expected:[2880,3840]},
 {label:'2x-native-36mp-boundary',name:'private-fixture-2x.png',w:3000,h:3000,seed:4,size:'2×',expected:[6000,6000]},
 ];
 const subset=process.env.PHOTO_RESTORE_LARGE_CASES?.split(',');
 for(const test of tests)if(!subset||subset.includes(test.label))await execute(test);
 phase='cancel';
 const longTest=await createSource({name:'private-fixture-cancel.png',w:1920,h:1440,seed:13});const before=await hash(longTest);
 await button('4K').click();await file.setInputFiles(longTest);await page.waitForFunction(()=>document.querySelectorAll('[data-item-id]').length===1);
 await button('Enhance selected photo').click();await page.waitForFunction(()=>document.querySelector('progress')?.value>0);await button('Stop').click();
 await page.getByRole('button',{name:/Enhance & export batch/}).waitFor({timeout:30000});assert.equal(await page.getByRole('button',{name:'Save restored photo'}).count(),0);assert.equal(await hash(longTest),before);report.checks.cancelWithoutOutput=true;
 assert.deepEqual(violations,[]);assert.deepEqual(errors,[]);report.checks.noUnexpectedNetwork=true;report.checks.originalsUnchanged=true;
 console.log('PASS large restore parity');
}finally{
 if(timer)clearInterval(timer);
 await writeFile(join(out,'benchmark.json'),JSON.stringify(report,null,2));await context.close();await browser.close();if(server)await new Promise(r=>server.close(r));await rm(tmp,{recursive:true,force:true});
}
