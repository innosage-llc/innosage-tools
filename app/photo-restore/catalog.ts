import { sha256 } from '@noble/hashes/sha2.js';

export type Size = '2k'|'4k'|'2x';
export type Mode = 'natural'|'plus';
export type Format = 'jpg'|'png';
export type Dimensions = {width:number;height:number};
export type CatalogEntry = Dimensions & { id:string; name:string; file:File };
export const SOURCE_PIXELS = 14_745_600;
export const OUTPUT_PIXELS = 36_000_000;
export const MAX_FILE_BYTES = 128*1024*1024;
export const MAX_HEADER_BYTES = 2*1024*1024;
export const target = (size:Size):0|2048|3840 => size==='2k'?2048:size==='4k'?3840:0;
export const resultKey = (id:string,size:Size,mode:Mode,format:Format) => [id,size,mode,format].join('/');
function exifOrientation(view:DataView,start:number,end:number) {
  if(end-start<14||view.getUint32(start)!==0x45786966||view.getUint16(start+4)!==0)return 1;
  const t=start+6, little=view.getUint16(t)===0x4949;
  if(!little&&view.getUint16(t)!==0x4d4d)return 1;
  if(view.getUint16(t+2,little)!==42)return 1;
  const ifd=t+view.getUint32(t+4,little);
  if(ifd+2>end)return 1;
  const count=view.getUint16(ifd,little);
  for(let i=0,pos=ifd+2;i<count&&pos+12<=end;i++,pos+=12){
    if(view.getUint16(pos,little)===274&&view.getUint16(pos+2,little)===3&&view.getUint32(pos+4,little)===1) return view.getUint16(pos+8,little);
  }
  return 1;
}
export function dimensions(bytes:ArrayBuffer):Dimensions {
  const v=new DataView(bytes),len=v.byteLength;
  if(len>=33&&v.getUint32(0)===0x89504e47&&v.getUint32(4)===0x0d0a1a0a&&v.getUint32(8)===13&&v.getUint32(12)===0x49484452){
    const width=v.getUint32(16),height=v.getUint32(20);
    // PNG eXIf is TIFF data, without JPEG's Exif prefix. Skip unsupported
    // PNG-EXIF rather than guessing orientation from untrusted metadata.
    for(let pos=33;pos+12<=len;){
      const n=v.getUint32(pos),tag=v.getUint32(pos+4);
      if(tag===0x65584966) throw Error('PNG EXIF orientation is not supported');
      if(tag===0x49444154)break;
      if(n>len-pos-12)break;
      pos+=n+12;
    }
    if(!width||!height)throw Error('Invalid PNG dimensions');
    return {width,height};
  }
  if(len<4||v.getUint16(0)!==0xffd8)throw Error('Only JPEG and PNG are supported');
  let w=0,h=0,orientation=1,pos=2,scan=false;
  while(pos<len){
    if(v.getUint8(pos++)!==255)throw Error('Invalid JPEG header');
    while(pos<len&&v.getUint8(pos)===255)pos++;
    if(pos>=len)break;
    const marker=v.getUint8(pos++);
    if(marker===0xda){scan=true;break;}
    if(marker===0xd9)break;
    if(marker===0x01||(marker>=0xd0&&marker<=0xd7))continue;
    if(pos+2>len)break;
    const n=v.getUint16(pos),end=pos+n;
    if(n<2||end>len)break;
    if(marker===0xe1&&n>=8&&v.getUint32(pos+2)===0x45786966){try{orientation=exifOrientation(v,pos+2,end);}catch{/* malformed metadata is ignored */}}
    if([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)&&n>=8){
      h=v.getUint16(pos+3);w=v.getUint16(pos+5);
    }
    pos=end;
  }
  if(!scan||!w||!h)throw Error('Invalid JPEG or header exceeds 2 MiB');
  return orientation>=5&&orientation<=8?{width:h,height:w}:{width:w,height:h};
}
export function outputDimensions({width,height}:Dimensions,size:Size):Dimensions {
  const edge=target(size);
  const scale=edge?edge/Math.max(width,height):2;
  return {width:Math.round(width*scale),height:Math.round(height*scale)};
}
export type Qualification = {kind:'eligible'|'qualified'|'range';reason?:string;reasonZh?:string};
export function qualify(d:Dimensions,size:Size):Qualification {
  const edge=target(size);
  if(!Number.isSafeInteger(d.width)||!Number.isSafeInteger(d.height)||d.width<1||d.height<1)
    return {kind:'range',reason:'Invalid image dimensions. Import a valid JPEG or opaque PNG.',reasonZh:'图片尺寸无效。请导入有效的 JPEG 或不透明 PNG。'};
  if(edge&&Math.max(d.width,d.height)>=edge)return {kind:'qualified'};
  if(Math.min(d.width,d.height)<32)return {kind:'range',reason:'Source short edge must be at least 32 px.',reasonZh:'原图短边至少需要 32 像素。'};
  const out=outputDimensions(d,size);
  if(!edge&&Math.max(d.width,d.height)>4096)return {kind:'range',reason:'2× requires source long edge ≤4096 px. Choose 2K/4K to check if restoration is needed.',reasonZh:'2× 要求原图长边不超过 4096 像素。可切换 2K/4K 检查是否还需增强。'};
  if(out.width*out.height>OUTPUT_PIXELS)return {kind:'range',reason:`Requested output exceeds ${OUTPUT_PIXELS/1e6} MP. Try a smaller output size or the desktop app.`,reasonZh:`所选输出尺寸超过 ${OUTPUT_PIXELS/1e6} 百万像素。请选择较小的输出尺寸，或使用桌面版。`};
  if(d.width*d.height>SOURCE_PIXELS)return {kind:'range',reason:`Source exceeds ${SOURCE_PIXELS/1e6} MP browser limit. Use the desktop app for this image.`,reasonZh:`原图超过浏览器 ${SOURCE_PIXELS/1e6} 百万像素限制。请使用桌面版处理这张照片。`};
  return {kind:'eligible'};
}
export async function blobDigest(file:Blob){
  const hash=sha256.create(),reader=file.stream().getReader();
  try{for(;;){const {done,value}=await reader.read();if(done)break;hash.update(value);}}finally{reader.releaseLock();}
  return Array.from(hash.digest(),v=>v.toString(16).padStart(2,'0')).join('');
}
export async function readEntry(file:File):Promise<CatalogEntry>{
  if(file.size>MAX_FILE_BYTES)throw Error('File exceeds 128 MiB safety limit');
  const d=dimensions(await file.slice(0,MAX_HEADER_BYTES).arrayBuffer());
  return {id:await blobDigest(file),name:file.name,file,...d};
}
export function eligibleEntries(items:CatalogEntry[],size:Size){return items.filter(item=>qualify(item,size).kind==='eligible');}
export function mergeEntries(items:CatalogEntry[], incoming:CatalogEntry[]){
  const map=new Map(items.map(i=>[i.id,i]));for(const i of incoming)if(!map.has(i.id))map.set(i.id,i);return [...map.values()];
}
export function outputName(name:string,size:Size,mode:Mode,format:Format) {
  const stem=(name.replace(/\.[^.]+$/,'').replace(/[<>:"/\\|?*\x00-\x1F]/g,'_').replace(/[. ]+$/g,'')||'photo').slice(0,120);
  const safe=/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem)?'photo-'+stem:stem;
  return safe+'_'+(size==='2x'?'2x':size.toUpperCase())+'_'+(mode==='plus'?'Plus':'Natural')+'.'+format;
}
export function reserveName(base:string,used:Set<string>):string {
  let next=base,i=1;while(used.has(next.toLowerCase())){const dot=base.lastIndexOf('.');next=base.slice(0,dot)+'_'+(++i)+base.slice(dot);}
  used.add(next.toLowerCase());return next;
}
