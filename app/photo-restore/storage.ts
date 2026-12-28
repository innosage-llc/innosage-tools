// Temporary output files are on-device, isolated to this tab. Keep original
// File objects read-only, and do not retain a batch of full-resolution blobs.
import {blobDigest} from './catalog.ts';
export type DestinationCopy = {folder:FileSystemDirectoryHandle;name:string;digest:string};
export async function copyUnchanged(copy:DestinationCopy,folder:FileSystemDirectoryHandle){
  try{if(!(await copy.folder.isSameEntry(folder)))return false;return await blobDigest(await(await folder.getFileHandle(copy.name)).getFile())===copy.digest;}catch{return false;}
}
export type SavedOutput = { name:string; width:number;height:number; handle?:FileSystemFileHandle; blob?:Blob; };
export type OutputEntry = SavedOutput & {key:string};
export async function getBlob(output:SavedOutput):Promise<Blob>{
  if(output.handle)return output.handle.getFile();
  if(output.blob)return output.blob;
  throw Error('Local output is no longer available.');
}
const folderPrefix='photo-restore-review-';
const ownFolder=/^photo-restore-review-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export async function clearAbandoned(){
  if(!navigator.storage?.getDirectory||!navigator.locks)return;
  const root=await navigator.storage.getDirectory();
  for await(const [name,handle] of root.entries()){
    if(handle.kind!=='directory'||!ownFolder.test(name))continue;
    // Only remove directories with no active tab holding their exact lock.
    await navigator.locks.request(name,{ifAvailable:true},async lock=>{
      if(lock)await root.removeEntry(name,{recursive:true}).catch(()=>undefined);
    });
  }
}
export class LocalResults {
  private root?:FileSystemDirectoryHandle;
  private folder?:FileSystemDirectoryHandle;
  private name=folderPrefix+crypto.randomUUID();
  private release?:()=>void;
  private opened?:Promise<FileSystemDirectoryHandle>;
  private async acquire(){
    if(!navigator.storage?.getDirectory||!navigator.locks)throw Error('Safe private browser file storage is unavailable. Use desktop Chromium.');
    await clearAbandoned();
    const root=await navigator.storage.getDirectory();
    let release!:()=>void;
    const hold=new Promise<void>(resolve=>{release=resolve;});
    await new Promise<void>((resolve,reject)=>{
      void navigator.locks.request(this.name,async()=>{resolve();await hold;}).catch(reject);
    });
    this.release=release;this.root=root;
    try{this.folder=await root.getDirectoryHandle(this.name,{create:true});return this.folder;}
    catch(error){this.release();this.release=undefined;throw error;}
  }
  async open(){
    if(this.folder)return this.folder;
    if(!this.opened)this.opened=this.acquire().catch(e=>{this.opened=undefined;throw e;});
    return this.opened;
  }
  async write(blob:Blob,name:string,width:number,height:number):Promise<SavedOutput>{
    const folder=await this.open();
    const handle=await freshHandle(folder,name);
    try{await writeBlob(handle,blob);return {name:handle.name,width,height,handle};}
    catch(error){await folder.removeEntry(handle.name).catch(()=>undefined);throw error;}
  }
  async remove(result:SavedOutput){
    // Never remove user-selected destination outputs: only our own private
    // temporary files. Their handles are checked before removing.
    if(!this.folder||!result.handle)return;
    const candidate=await this.folder.getFileHandle(result.name).catch(()=>null);
    if(candidate&&await candidate.isSameEntry(result.handle))await this.folder.removeEntry(result.name).catch(()=>undefined);
  }
  async clear(){
    // If opening was in flight, wait for its lock before removal.
    await this.opened?.catch(()=>undefined);
    if(this.root&&this.folder)await this.root.removeEntry(this.name,{recursive:true}).catch(()=>undefined);
    this.folder=undefined;this.root=undefined;this.opened=undefined;
    this.release?.();this.release=undefined;
  }
}
async function exists(folder:FileSystemDirectoryHandle,name:string){
  try{await folder.getFileHandle(name);return true;}catch(error){
    if(error instanceof DOMException&&error.name==='NotFoundError'){
      try{await folder.getDirectoryHandle(name);return true;}catch(e){if(e instanceof DOMException&&e.name==='NotFoundError')return false;throw e;}
    }
    if(error instanceof DOMException&&error.name==='TypeMismatchError')return true;
    throw error;
  }
}
async function freshHandle(folder:FileSystemDirectoryHandle,name:string,external=false){
  // Avoid silent collisions. Web File System Access lacks an atomic exclusive
  // create; choose a random suffix if any conflicting entry exists.
  const dot=name.lastIndexOf('.');
  let next=external?name.slice(0,dot)+'_'+crypto.randomUUID()+name.slice(dot):name;
  while(await exists(folder,next))next=name.slice(0,dot)+'_'+crypto.randomUUID().slice(0,8)+name.slice(dot);
  return folder.getFileHandle(next,{create:true});
}
export async function copyOutput(result:SavedOutput,dest:FileSystemDirectoryHandle){
  const blob=await getBlob(result);
  const handle=await freshHandle(dest,result.name,true);
  // No deletion of user-selected destination entries on error: exclusive
  // create is unavailable, and another process might have raced us.
  await writeBlob(handle,blob);
  return {name:handle.name,folder:dest,digest:await blobDigest(blob)};
}
async function writeBlob(handle:FileSystemFileHandle,blob:Blob){
  const writable=await handle.createWritable();
  try{await writable.write(blob);await writable.close();}
  catch(e){await writable.abort().catch(()=>undefined);throw e;}
}
// Streaming uncompressed ZIP32. Encoded JPEG/PNG seldom compress further;
// the ZIP is written to private disk one source file/chunk at a time.
const max=0xffffffff;
const encoder=new TextEncoder();
const crcTable=Uint32Array.from({length:256},(_,n)=>{for(let j=0;j<8;j++)n=(n&1)?0xedb88320^(n>>>1):n>>>1;return n>>>0;});
function crcStep(crc:number,chunk:Uint8Array){for(const b of chunk)crc=crcTable[(crc^b)&255]^(crc>>>8);return crc>>>0;}
function le(n:number){const b=new Uint8Array(n);return {b,v:new DataView(b.buffer)};}
export async function streamZip(outputs:SavedOutput[], write:(chunk:Uint8Array)=>Promise<void>){
  if(outputs.length>=65535)throw Error('ZIP contains too many files');
  let offset=0;const directory:Uint8Array[]=[];
  async function emit(chunk:Uint8Array){if(offset+chunk.length>max)throw Error('ZIP exceeds 4 GiB. Choose an export folder or smaller batch.');await write(chunk);offset+=chunk.length;}
  const names=new Set<string>();
  for(const out of outputs){
    if(names.has(out.name.toLowerCase()))throw Error('Duplicate ZIP name'); names.add(out.name.toLowerCase());
    const name=encoder.encode(out.name),file=await getBlob(out),start=offset;
    if(file.size>max||name.byteLength>65535)throw Error('ZIP limit exceeded');
    const header=le(30);header.v.setUint32(0,0x04034b50,true);header.v.setUint16(4,20,true);header.v.setUint16(6,0x0808,true);header.v.setUint16(26,name.length,true);
    await emit(header.b);await emit(name);
    const reader=file.stream().getReader();let crc=0xffffffff,actual=0;
    try{for(;;){const {done,value}=await reader.read();if(done)break;crc=crcStep(crc,value);actual+=value.byteLength;await emit(value);}}finally{reader.releaseLock();}
    crc=(crc^0xffffffff)>>>0;if(actual!==file.size)throw Error('Local file changed');
    const desc=le(16);desc.v.setUint32(0,0x08074b50,true);desc.v.setUint32(4,crc,true);desc.v.setUint32(8,actual,true);desc.v.setUint32(12,actual,true);await emit(desc.b);
    const cd=le(46);cd.v.setUint32(0,0x02014b50,true);cd.v.setUint16(4,20,true);cd.v.setUint16(6,20,true);cd.v.setUint16(8,0x0808,true);cd.v.setUint32(16,crc,true);cd.v.setUint32(20,actual,true);cd.v.setUint32(24,actual,true);cd.v.setUint16(28,name.length,true);cd.v.setUint32(42,start,true);directory.push(cd.b,name);
  }
  const start=offset;for(const chunk of directory)await emit(chunk);const size=offset-start;
  const end=le(22);end.v.setUint32(0,0x06054b50,true);end.v.setUint16(8,outputs.length,true);end.v.setUint16(10,outputs.length,true);end.v.setUint32(12,size,true);end.v.setUint32(16,start,true);await emit(end.b);
}
export async function zipToDisk(storage:LocalResults,outputs:SavedOutput[],cancelled:()=>boolean=()=>false) {
  const folder=await storage.open(),handle=await freshHandle(folder,'Photo-Restore.zip'),writable=await handle.createWritable();
  try{await streamZip(outputs,chunk=>{if(cancelled())throw new DOMException("ZIP cancelled","AbortError");return writable.write(chunk as Uint8Array<ArrayBuffer>);});await writable.close();return {file:await handle.getFile(),dispose:async()=>{await folder.removeEntry(handle.name).catch(()=>undefined);}};}
  catch(error){await writable.abort().catch(()=>undefined);await folder.removeEntry(handle.name).catch(()=>undefined);throw error;}
}
