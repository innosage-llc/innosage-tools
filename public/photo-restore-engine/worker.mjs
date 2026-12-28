import * as ort from './runtime/ort.webgpu.min.mjs';
import {runFinish} from './finish.mjs';
ort.env.wasm.wasmPaths={mjs:new URL('./runtime/ort-wasm-simd-threaded.asyncify.mjs',self.location).href};
ort.env.wasm.numThreads=1;
ort.env.webgpu.powerPreference='high-performance';
let session, modelBytes, busy=false;
const progress=(phase,fraction)=>postMessage({progress:{phase,fraction}});
function now(){return performance.now()}
function rgb(data){const out=new Uint8Array(data.length/4*3);for(let i=0,j=0;i<data.length;i+=4,j+=3){if(data[i+3]!==255)throw Error('Transparent image unsupported');out[j]=data[i];out[j+1]=data[i+1];out[j+2]=data[i+2]}return out}
function canvasFor(data,w,h){const c=new OffscreenCanvas(w,h),ctx=c.getContext('2d'); const a=new Uint8ClampedArray(w*h*4);for(let i=0,j=0;i<data.length;i+=3,j+=4){a[j]=data[i];a[j+1]=data[i+1];a[j+2]=data[i+2];a[j+3]=255;}ctx.putImageData(new ImageData(a,w,h),0,0);return c;}
function resize(img,w,h){const c=new OffscreenCanvas(w,h);try{const ctx=c.getContext('2d');ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='high';ctx.drawImage(img,0,0,w,h);return rgb(ctx.getImageData(0,0,w,h).data);}finally{c.width=1;c.height=1;}}
function reflect(i,n){while(i<0||i>=n)i=i<0?-i:2*(n-1)-i;return i;}
async function init(model){
 if(!navigator.gpu || typeof OffscreenCanvas !== 'function')throw Error('WebGPU unavailable. Use compatible desktop Chromium; no CPU or server fallback.');
 const adapter=await navigator.gpu.requestAdapter({powerPreference:'high-performance'});
 if(!adapter||adapter.info?.isFallbackAdapter)throw Error('Hardware WebGPU unavailable. No fallback.');
 ort.env.webgpu.adapter=adapter;
 if(model){
  if(!(model instanceof Blob)||model.size!==67052869)throw Error('Incorrect local model size; select the verified x4plus ONNX.');
  progress('model',0);
  const candidate=await model.arrayBuffer();
  progress('model',.7);
  const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',candidate)),v=>v.toString(16).padStart(2,'0')).join('');
  if(digest!=='da7e34e305aea7aa4bb80f0c211844b6f0c2963f316d28b4bd3c30570cb00063')throw Error('Local model checksum mismatch.');
  modelBytes=candidate;progress('model',1);
 }
 if(!modelBytes)throw Error('Select the verified local model file first. No online model download.');
 progress('initialize',0);
 if(!ort.env.wasm.wasmBinary){
  const r=await fetch(new URL('./runtime/ort-wasm-simd-threaded.asyncify.wasm.gz',self.location),{credentials:'omit'});
  if(!r.ok||!r.body)throw Error('Local WebGPU runtime unavailable. Reconnect and retry.');
  ort.env.wasm.wasmBinary=await new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
 }
 if(session){await session.release();session=null;}
 session=await ort.InferenceSession.create(modelBytes,{executionProviders:['webgpu'],graphOptimizationLevel:'all',preferredOutputLocation:'gpu-buffer',extra:{session:{disable_cpu_ep_fallback:'1'}}});
 progress('initialize',1);
 return true;
}
async function restore(file,{target=0,plus=true,format='jpg'}={}){
 const tile=256;
 if(![0,2048,3840].includes(target)||!['jpg','png'].includes(format))throw Error('Invalid output setting');
 if(!session)throw Error('Initialize first');
 const start=now(),p=10;const img=await createImageBitmap(file,{imageOrientation:'from-image'});
 try{const w=img.width,h=img.height;
 if(Math.min(w,h)<32)throw Error('Minimum edge 32 px');
 if(w*h>14745600)throw Error('Safety limit: 14.75 million source pixels');
 if(!target&&Math.max(w,h)>4096)throw Error('2× source edge exceeds 4096 px');
 if(target && Math.max(w,h)>=target)throw Error('Photo already meets requested resolution');
 const scale=target===0?2:target/Math.max(w,h);
 const ow=Math.round(w*scale),oh=Math.round(h*scale);
 if(ow*oh>36000000)throw Error('Safety limit: 36 million output pixels');
 const bounded=w*h>1800000||ow*oh>10000000;
 let r=resize(img,w,h);const rw=w*4;
 // Preserve the verified compact-image path. Large images never allocate
 // the full x4 mosaic: each padded tile is sampled onto the final grid.
 const raw=bounded?null:new Uint8Array(w*h*16*3);
 const highTarget=bounded?new OffscreenCanvas(ow,oh):null;
 const highCtx=highTarget?.getContext('2d');
 if(highCtx){highCtx.imageSmoothingEnabled=true;highCtx.imageSmoothingQuality='high';}
 const sx=ow/w,sy=oh/h;

 let tiles=0;
 const count=Math.ceil(w/tile)*Math.ceil(h/tile);progress('inference',0);
 for(let y=0;y<h;y+=tile)for(let x=0;x<w;x+=tile){
   let tw=Math.min(tile,w-x),th=Math.min(tile,h-y),iw=tw+2*p,ih=th+2*p;
   const n=iw*ih,f=new Float32Array(3*n);
   for(let i=0;i<ih;i++)for(let j=0;j<iw;j++){const s=(reflect(y+i-p,h)*w+reflect(x+j-p,w))*3,idx=i*iw+j;f[idx]=r[s]/255;f[n+idx]=r[s+1]/255;f[n*2+idx]=r[s+2]/255;}
   const input=new ort.Tensor('float32',f,[1,3,ih,iw]);let out;
   try{const result=await session.run({data:input});out=result.output;
   if(out.location!=='gpu-buffer')throw Error('Output not GPU-backed; no implicit CPU fallback.');
   const data=await out.getData(true);
   const ow=iw*4,oh=ih*4,plane=ow*oh;
   if(raw){
    for(let i=0;i<th*4;i++)for(let j=0;j<tw*4;j++){
       const k=(i+p*4)*ow+j+p*4,pos=((y*4+i)*rw+x*4+j)*3;
       for(let c=0;c<3;c++)raw[pos+c]=Math.round(Math.max(0,Math.min(255,data[c*plane+k]*255)));
    }
   }else{
    const chunk=new Uint8Array(plane*3);
    for(let i=0;i<plane;i++)for(let c=0;c<3;c++)chunk[i*3+c]=Math.round(Math.max(0,Math.min(255,data[c*plane+i]*255)));
    const patch=canvasFor(chunk,ow,oh);
    // Each integer destination pixel belongs to one tile; the padded source
    // supplies interpolation taps across its edges. No fractional clip gaps.
    const left=Math.round(x*sx),top=Math.round(y*sy),right=Math.round((x+tw)*sx),bottom=Math.round((y+th)*sy);
    highCtx.save();highCtx.beginPath();highCtx.rect(left,top,right-left,bottom-top);highCtx.clip();
    highCtx.drawImage(patch,(x-p)*sx,(y-p)*sy,iw*sx,ih*sy);
    highCtx.restore();patch.width=1;patch.height=1;
   }
   }finally{out?.dispose();input.dispose();}tiles++;progress('inference',tiles/count);
 }
 r=null;
 progress('finish',0);
 let final;
 if(raw){
   const high=canvasFor(raw,w*4,h*4),original=resize(img,ow,oh),up=resize(high,ow,oh);high.width=1;high.height=1;
   final=canvasFor(runFinish(original,up,ow,oh,plus),ow,oh);
 }else{
   final=new OffscreenCanvas(ow,oh);
   const dst=final.getContext('2d');
   const original=new OffscreenCanvas(ow,oh),oc=original.getContext('2d');
   oc.imageSmoothingEnabled=true;oc.imageSmoothingQuality='high';oc.drawImage(img,0,0,ow,oh);
   // The 3 passes of radius 5 require 15 rows of halo. The native
   // finishing coefficients and arithmetic stay unchanged.
   const strip=128,halo=15;
   for(let y=0;y<oh;y+=strip){
     const count=Math.min(strip,oh-y),start=Math.max(0,y-halo),end=Math.min(oh,y+count+halo);
     const a=rgb(oc.getImageData(0,start,ow,end-start).data),b=rgb(highCtx.getImageData(0,start,ow,end-start).data);
     const f=runFinish(a,b,ow,end-start,plus);
     const core=f.subarray((y-start)*ow*3,(y-start+count)*ow*3);
     const patch=canvasFor(core,ow,count);dst.drawImage(patch,0,y);patch.width=1;patch.height=1;
     progress('finish',(y+count)/oh);
   }
   original.width=1;original.height=1;highTarget.width=1;highTarget.height=1;
 }
 progress('finish',1);progress('export',0);
 try{
  const type=format==='jpg'?'image/jpeg':'image/png';
  const blob=await final.convertToBlob({type,quality:.97});
  if(blob.type!==type||!blob.size)throw Error('Requested output encoder unavailable');
  progress('export',1);
  return {blob,width:ow,height:oh,tiles,totalMs:now()-start};
 }finally{final.width=1;final.height=1;}
 }finally{img.close();}
}
self.onmessage=async({data:{command,args}})=>{
 if(busy){postMessage({error:'Another local operation is active'});return;}
 busy=true;try{
  if(command!=='init'&&command!=='restore')throw Error('Invalid operation');
  const value=command==='init'?await init(...args):await restore(...args);
  postMessage({value});
 }catch(error){postMessage({error:error?.message||String(error)});}finally{busy=false;}
};
