
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
const bridge = readFileSync(new URL('../public/sidesend-link/bridge-sw.js',import.meta.url),'utf8');

test('one exact-address transport frame from temporary same-origin Worker; denies replay and unrelated destinations',{timeout:30000},async()=>{
  const swPath='/tools/sidesend-link/bridge-sw.js';
  const expected='http://192.168.41.21:48862/v1/hello';
  const wrong='http://192.168.41.22:48862/v1/hello';
  const forward='http://192.168.41.21:48862/v1/forward';
  const forwardSizes=[];
  let staticFrames=0, req=0, wrongReq=0;
  const site=createServer((q,r)=>{
    if(q.url==='/tools/sidesend'){
      r.writeHead(200,{'Content-Type':'text/html','Content-Security-Policy':"default-src 'none'; frame-src 'self'; connect-src 'self'; worker-src 'self'"}).end('<!doctype html><title>Bridge fixture</title>');
    }else if(q.url===swPath){
      // Loopback test origin only. The checked-in worker pins the stage origins.
      r.writeHead(200,{'Content-Type':'text/javascript'}).end(bridge.replace('https://staging.innosage-tools.pages.dev',origin));
    }else{
      if(q.url.startsWith('/tools/sidesend-link/'))staticFrames++;
      r.writeHead(404).end();
    }
  });
  await new Promise(resolve=>site.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+site.address().port;
  const browser=await chromium.launch();
  try{
    const page=await browser.newPage({serviceWorkers:'allow'});
    await page.route(expected,route=>{req++;return route.fulfill({status:200,headers:{'Access-Control-Allow-Origin':origin,'Content-Type':'application/json'},body:'{"marker":"fixture"}'});});
    await page.route(forward,route=>{
      const size=route.request().postData()?.length;
      forwardSizes.push(size);
      return route.fulfill({status:200,headers:{'Access-Control-Allow-Origin':origin,'Content-Type':'application/json'},
        body:'x'.repeat(size===700_000?700_000:710_001)});
    });
    await page.route(wrong,route=>{wrongReq++;return route.abort();});
    await page.goto(origin+'/tools/sidesend');
    const r=await page.evaluate(async({swPath,wrong})=>{
      const reg=await navigator.serviceWorker.register(swPath,{scope:'/tools/sidesend-link/'});
      for(let i=0;i<100&&reg.active?.state!=='activated';i++)await new Promise(r=>setTimeout(r,40));
      if(!reg.active)throw Error('no-worker');
      const arm=()=>new Promise((res,rej)=>{
        const timer=setTimeout(()=>rej(Error('arm-timeout')),5000);
        const c=new MessageChannel();
        c.port1.onmessage=e=>{clearTimeout(timer);c.port1.close();res(e.data.path);};
        reg.active.postMessage({t:'sidesend-link/open-v1',ip:'192.168.41.21'},[c.port2]);
      });
      const path=await arm();
      const frame=document.createElement('iframe');frame.src=path;frame.hidden=true;
      const frames=await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('bridge-timeout')),7000);
        const p=new MessageChannel();
        const result={};
        p.port1.onmessage=e=>{
          if(e.data.t==='ready'){
            p.port1.postMessage({t:'request',id:1,path:'hello'});
            p.port1.postMessage({t:'request',id:2,path:'forward',body:'a'.repeat(700_000)});
            p.port1.postMessage({t:'request',id:3,path:'forward',body:'b'.repeat(710_000)});
            p.port1.postMessage({t:'request',id:4,path:'forward',body:'c'.repeat(710_001)});
            return;
          }
          const { id,t,body }=e.data;
          result[id]=id===1?body:{t,length:body?.length??0};
          if(result[1]&&result[2]&&result[3]){
            clearTimeout(timer);p.port1.close();resolve(result);
          }
        };
        frame.onload=()=>frame.contentWindow.postMessage('sidesend-link/bind-v1',location.origin,[p.port2]);
        document.body.append(frame);
      });
      const policy=await frame.contentWindow.fetch(wrong).then(()=>false,()=>true);
      const replayFrame=document.createElement('iframe');
      replayFrame.src=path;
      await new Promise(resolve=>{replayFrame.onload=resolve;document.body.append(replayFrame);});
      const replay=await replayFrame.contentWindow.document?.title?.includes('SideSend local link');
      return {frames,policy,replay:!!replay,framePath:/^\/tools\/sidesend-link\/[a-f0-9]{32}\.html$/.test(path)};
    },{swPath,wrong});
    assert.deepEqual(r,{frames:{1:'{"marker":"fixture"}',2:{t:'response',length:700_000},3:{t:'error',length:0}},
      policy:true,replay:false,framePath:true});
    assert.deepEqual(forwardSizes.sort((a,b)=>a-b),[700_000,710_000],'request above 710 KB never contacted host');
    assert.equal(req,1);
    assert.equal(wrongReq,0);
    assert.equal(staticFrames,0,'opaque frame nav never needed an HTTP request to site server');
  }finally{await browser.close();await new Promise(resolve=>site.close(resolve));}
});
