// A dedicated model-only worker. It never receives a photo or user filename.
// Source bytes come directly from AMD's explicit 1:1 mirror of the xinntao
// release. The original checkpoint is verified before interpreting any byte.
// The graph has zeroed initializers; there is no pickle or general ZIP parser.
export const MODEL = Object.freeze({
  source:'https://modelscope.cn/models/amd/realesrgan-x4plus/resolve/2addd562faa69c3b152882f5337ae6c5e2f0fb75/RealESRGAN_x4plus.pth',
  fallbackSource:'https://huggingface.co/amd/realesrgan-x4plus/resolve/bda69abcaf525425b371622349e975245ae090c2/RealESRGAN_x4plus.pth',
  checkpointSize:67040989,checkpointSha:'4fa0d38905f75ac06eb49a7951b426670021be3018265fd191d2125df9d682f1',
  onnxSize:67052869,onnxSha:'da7e34e305aea7aa4bb80f0c211844b6f0c2963f316d28b4bd3c30570cb00063',
  frameSize:103024,frameSha:'9e5f0fc95cc69cd828308794965297103514d29e0412fe985f236fe98360833f',
  recipeSize:17596,recipeSha:'a237c12b4726172cbbbd5ddb7e99f847983d6929b059e002a6390fb81e34fc6a',
  tensorBytes:66791948,tensorCount:702,
});
const cacheName='photo-restore-models';
const cacheFile='x4plus-'+MODEL.onnxSha+'.onnx';
const lockName='photo-restore-model-'+MODEL.onnxSha;
const offlineAssets='/tools/photo-restore-engine/';
export class ModelIntegrityError extends Error {}
export const sha256=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),v=>v.toString(16).padStart(2,'0')).join('');
export async function verify(bytes,size,digest){
  if(bytes.byteLength!==size)throw Error('Incorrect local model size; choose the original checkpoint or verified ONNX.');
  if(await sha256(bytes)!==digest)throw Error('Model checksum mismatch. Download the official checkpoint again.');
}
export async function boundedRead(stream,size,report=()=>{}){
  if(!stream)throw Error('Model stream unavailable.');
  const result=new Uint8Array(size);const reader=stream.getReader();let offset=0;
  try{
    while(true){
      const {done,value}=await reader.read();
      if(done)break;
      if(offset+value.byteLength>size)throw new ModelIntegrityError('Model response exceeds the verified size.');
      result.set(value,offset);offset+=value.byteLength;report(offset/size);
    }
    if(offset!==size)throw Error('Model download incomplete. Retry or import the official checkpoint.');
    return result;
  }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}
async function fetchBytes(url,size,report){
  // A stalled connection can try the other pinned source. Slow but active
  // transfers keep progressing; there is no total transfer-duration cutoff.
  const controller=new AbortController();let idle;
  const refresh=()=>{clearTimeout(idle);idle=setTimeout(()=>controller.abort(),30000);};
  refresh();
  try{
    const response=await fetch(url,{credentials:'omit',referrerPolicy:'no-referrer',mode:'cors',cache:'no-store',signal:controller.signal});
    if(!response.ok)throw Error('Model download unavailable. Retry or import the original checkpoint.');
    if(Number(response.headers.get('content-length'))>size){await response.body?.cancel().catch(()=>{});throw new ModelIntegrityError('Model response exceeds the verified size.');}
    refresh();
    return await boundedRead(response.body,size,fraction=>{refresh();report?.(fraction);});
  }finally{clearTimeout(idle);}
}
export function pasteWeights(checkpoint,frame,rows){
  // Both the frame and recipe are checksum-pinned before calling this function.
  if(rows.length!==MODEL.tensorCount||checkpoint.length!==MODEL.checkpointSize||frame.length!==MODEL.onnxSize)throw Error('Unexpected model recipe shape.');
  let last=0,total=0;
  const order=[...rows].sort((a,b)=>a[0]-b[0]);
  for(const row of order){
    if(!Array.isArray(row)||row.length!==3||!row.every(Number.isSafeInteger))throw Error('Invalid tensor recipe.');
    const [dest,len,src]=row;
    if(dest<last||len<=0||src<0||dest+len>frame.length||src+len>checkpoint.length)throw Error('Invalid tensor offsets.');
    last=dest+len;total+=len;
  }
  if(total!==MODEL.tensorBytes)throw Error('Unexpected tensor size.');
  for(const [dest,len,src] of order){
    for(let i=dest;i<dest+len;i++)if(frame[i]!==0)throw Error('Graph must have zero weight slots.');
    frame.set(checkpoint.subarray(src,src+len),dest);
  }
  return frame;
}
async function fromCheckpoint(bytes,progress){
  await verify(bytes,MODEL.checkpointSize,MODEL.checkpointSha);
  progress('verify',.2);
  const [frameZip,recipeBytes]=await Promise.all([
    fetchBytes(offlineAssets+'model-graph.gz',MODEL.frameSize),
    fetchBytes(offlineAssets+'model-offsets.json',MODEL.recipeSize),
  ]);
  await verify(frameZip,MODEL.frameSize,MODEL.frameSha);
  await verify(recipeBytes,MODEL.recipeSize,MODEL.recipeSha);
  const frame=await boundedRead(new Blob([frameZip]).stream().pipeThrough(new DecompressionStream('gzip')),MODEL.onnxSize);
  const rows=JSON.parse(new TextDecoder().decode(recipeBytes));
  const onnx=pasteWeights(bytes,frame,rows);
  await verify(onnx,MODEL.onnxSize,MODEL.onnxSha);
  progress('verify',1);
  return new Blob([onnx],{type:'application/octet-stream'});
}
async function cacheDirectory(create=false){
  return (await navigator.storage.getDirectory()).getDirectoryHandle(cacheName,{create});
}
async function readCache(){
  try{
    const directory=await cacheDirectory();
    const file=await(await directory.getFileHandle(cacheFile)).getFile();
    if(file.size!==MODEL.onnxSize)return null;
    const bytes=await file.arrayBuffer();
    if(await sha256(bytes)!==MODEL.onnxSha)return null;
    return new Blob([bytes],{type:'application/octet-stream'});
  }catch{return null;}
}
async function saveCache(blob){
  try{
    const directory=await cacheDirectory(true);
    const handle=await directory.getFileHandle(cacheFile,{create:true});
    const sink=await handle.createWritable();
    try{await sink.write(blob);await sink.close();}
    catch(e){await sink.abort().catch(()=>{});throw e;}
    return true;
  }catch{return false;} // Storage denial/eviction must not prevent this session.
}
async function prepare(file,progress){
  // Do not download incompatible-device assets or initialize a software GPU.
  if(!navigator.gpu||typeof OffscreenCanvas!=='function')throw Error('Hardware WebGPU required. Open in a compatible desktop Chrome or Edge.');
  const adapter=await navigator.gpu.requestAdapter({powerPreference:'high-performance'});
  if(!adapter||adapter.info?.isFallbackAdapter)throw Error('Hardware WebGPU required. Open in a compatible desktop Chrome or Edge.');
  const perform=async()=>{
    if(!file){
      progress('checking',0);
      const cached=await readCache();
      if(cached){progress('cache',1);return{blob:cached,persisted:true,source:'cache'};}
    }
    let blob;
    if(file){
      if(!(file instanceof Blob))throw Error('Invalid local model.');
      if(file.size===MODEL.onnxSize){
        progress('verify',0);await verify(await file.arrayBuffer(),MODEL.onnxSize,MODEL.onnxSha);blob=file;progress('verify',1);
      }else if(file.size===MODEL.checkpointSize){
        progress('verify',0);blob=await fromCheckpoint(new Uint8Array(await file.arrayBuffer()),progress);
      }else throw Error('Incorrect local model size; choose the original checkpoint or verified ONNX.');
    }else{
      progress('download',0,'modelscope');
      let checkpoint;
      try{checkpoint=await fetchBytes(MODEL.source,MODEL.checkpointSize,v=>progress('download',v,'modelscope'));}
      catch(error){
        if(error instanceof ModelIntegrityError)throw error;
        // Both URLs are the exact same AMD-published checkpoint. Only a
        // transport failure permits fallback; an integrity failure does not.
        progress('download',0,'huggingface');
        try{checkpoint=await fetchBytes(MODEL.fallbackSource,MODEL.checkpointSize,v=>progress('download',v,'huggingface'));}
        catch(error){if(error instanceof ModelIntegrityError)throw error;throw Error('Model download unavailable or incomplete. Retry or import the original checkpoint.');}
      }
      progress('verify',0);
      blob=await fromCheckpoint(checkpoint,progress);
    }
    progress('cache',0);
    const persisted=await saveCache(blob);progress('cache',1);
    return{blob,persisted,source:file?'file':'download'};
  };
  // Cache writes are serialized across tabs. No Web Locks means no guaranteed
  // multi-tab coordination; do not write a shared model cache in that case.
  if(!navigator.locks)throw Error('Private browser storage coordination unavailable. Use current desktop Chrome or Edge.');
  return navigator.locks.request(lockName,{mode:'exclusive'},perform);
}
if(typeof WorkerGlobalScope!=='undefined'&&self instanceof WorkerGlobalScope){
  self.onmessage=async({data})=>{
    if(data?.command!=='prepare')return;
    try{
      const value=await prepare(data.file,(phase,fraction,source)=>self.postMessage({progress:{phase,fraction,source}}));
      // Return a blob snapshot, not a mutable file handle; worker is disposed
      // before the image-processing worker ever sees a photo.
      self.postMessage({value});
    }catch(e){self.postMessage({error:e instanceof Error?e.message:'Model setup failed.'});}
  };
}
