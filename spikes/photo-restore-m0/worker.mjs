import * as ort from './node_modules/onnxruntime-web/dist/ort.webgpu.min.mjs';
import {runFinish} from './finish.mjs';
ort.env.wasm.wasmPaths=new URL('./node_modules/onnxruntime-web/dist/',self.location).href;
ort.env.wasm.numThreads=1;
ort.env.webgpu.powerPreference='high-performance';
let session, modelBytes, info, kernelCount=0, gpuTypes=new Set();
function now(){return performance.now()}
function rgb(data){const out=new Uint8Array(data.length/4*3);for(let i=0,j=0;i<data.length;i+=4,j+=3){if(data[i+3]!==255)throw Error('Transparent image unsupported');out[j]=data[i];out[j+1]=data[i+1];out[j+2]=data[i+2]}return out}
function canvasFor(data,w,h){const c=new OffscreenCanvas(w,h),ctx=c.getContext('2d'); const a=new Uint8ClampedArray(w*h*4);for(let i=0,j=0;i<data.length;i+=3,j+=4){a[j]=data[i];a[j+1]=data[i+1];a[j+2]=data[i+2];a[j+3]=255;}ctx.putImageData(new ImageData(a,w,h),0,0);return c;}
function resize(img,w,h){const c=new OffscreenCanvas(w,h);const ctx=c.getContext('2d');ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='high';ctx.drawImage(img,0,0,w,h);return rgb(ctx.getImageData(0,0,w,h).data);}
function reflect(i,n){while(i<0||i>=n)i=i<0?-i:2*(n-1)-i;return i;}
async function init(reuse=false, profile=false){
 const begin=now(); if(!navigator.gpu)throw Error('WebGPU unavailable. Use compatible desktop Chromium; no CPU or server fallback.');
 const adapter=await navigator.gpu.requestAdapter({powerPreference:'high-performance'});
 if(!adapter||adapter.info?.isFallbackAdapter)throw Error('Hardware WebGPU unavailable. No fallback.');
 info={vendor:adapter.info.vendor,architecture:adapter.info.architecture,device:adapter.info.device,description:adapter.info.description,maxBuffer:adapter.limits.maxBufferSize,maxStorageBufferBindingSize:adapter.limits.maxStorageBufferBindingSize,isFallbackAdapter:adapter.info.isFallbackAdapter};
 ort.env.webgpu.adapter=adapter;
 if(profile){ort.env.webgpu.profiling.mode='default';ort.env.webgpu.profiling.ondata=x=>{kernelCount++;gpuTypes.add(x.kernelType)}}
 let modelFetchMs=null;
 if(!modelBytes){let t=now();let candidate;try{const res=await fetch('x4plus.onnx',{cache:'no-cache'});if(!res.ok)throw Error('Bad response');candidate=await res.arrayBuffer();}catch(e){throw Error('Model asset unavailable. Reconnect and retry; no photo upload or alternate inference.');}modelFetchMs=now()-t;const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',candidate)),v=>v.toString(16).padStart(2,'0')).join('');if(digest!=='da7e34e305aea7aa4bb80f0c211844b6f0c2963f316d28b4bd3c30570cb00063')throw Error('Model checksum mismatch');modelBytes=candidate;}
 if(session){await session.release();session=null;}
 const t=now();
 session=await ort.InferenceSession.create(modelBytes,{executionProviders:['webgpu'],graphOptimizationLevel:'all',preferredOutputLocation:'gpu-buffer',extra:{session:{disable_cpu_ep_fallback:'1'}}});
 return {info,modelFetchMs,modelBytes:modelBytes.byteLength,sessionInitMs:now()-t,initTotalMs:now()-begin};
}
async function restore(file,target=0,tile=256,modes=[true,false]){
 if(!session)throw Error('Initialize first');
 const start=now(),p=10;const img=await createImageBitmap(file,{imageOrientation:'from-image'}),w=img.width,h=img.height;
 if(Math.min(w,h)<32)throw Error('Minimum edge 32 px');
 if(w*h>1800000)throw Error('M0 safety limit 1.8M source pixels');
 const r=resize(img,w,h),raw=new Uint8Array(w*h*16*3),rw=w*4;
 let tiles=0,location=null,inference=0;
 const inferStart=now();
 for(let y=0;y<h;y+=tile)for(let x=0;x<w;x+=tile){
   let tw=Math.min(tile,w-x),th=Math.min(tile,h-y),iw=tw+2*p,ih=th+2*p;
   const n=iw*ih,f=new Float32Array(3*n);
   for(let i=0;i<ih;i++)for(let j=0;j<iw;j++){const s=(reflect(y+i-p,h)*w+reflect(x+j-p,w))*3,idx=i*iw+j;f[idx]=r[s]/255;f[n+idx]=r[s+1]/255;f[n*2+idx]=r[s+2]/255;}
   const input=new ort.Tensor('float32',f,[1,3,ih,iw]); const t=now();
   const result=await session.run({data:input}); const out=result.output;location=out.location;
   if(location!=='gpu-buffer')throw Error('Output not GPU-backed; no implicit CPU fallback.');
   const data=await out.getData(true); inference+=now()-t;
   const ow=iw*4,oh=ih*4,plane=ow*oh;
   for(let i=0;i<th*4;i++)for(let j=0;j<tw*4;j++){
      const k=(i+p*4)*ow+j+p*4,pos=((y*4+i)*rw+x*4+j)*3;
      for(let c=0;c<3;c++)raw[pos+c]=Math.round(Math.max(0,Math.min(255,data[c*plane+k]*255)));
   }
   out.dispose();input.dispose();tiles++;
 }
 const inferenceTotal=now()-inferStart;
 const scale=target===0?2:target/Math.max(w,h);
 const ow=Math.round(w*scale),oh=Math.round(h*scale);let finalResults=[];
 const high=canvasFor(raw,w*4,h*4),original=resize(img,ow,oh),up=resize(high,ow,oh);img.close();high.width=1;high.height=1;
 for(let plus of modes){let t=now();const finish=runFinish(original,up,ow,oh,plus);let finishMs=now()-t;t=now();const final=canvasFor(finish,ow,oh);
 const blob=await final.convertToBlob(target===3840?{type:'image/jpeg',quality:.97}:{type:'image/png'});final.width=1;final.height=1;finalResults.push({plus,blob,finishMs,exportMs:now()-t,bytes:blob.size});}
 return {w,h,ow,oh,tiles,location,inferenceMs:inference,inferenceTotalMs:inferenceTotal,totalMs:now()-start,finalResults,kernelCount,gpuTypes:[...gpuTypes]};
}
self.onmessage=async({data:{id,command,args}})=>{try{const value=command==='init'?await init(...args):await restore(...args); postMessage({id,value})}catch(error){postMessage({id,error:String(error.stack||error)})}};
