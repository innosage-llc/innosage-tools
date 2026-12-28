'use client';

import { useCallback,useEffect,useMemo,useRef,useState } from 'react';
import {PhotoRestoreWorkspace,type WorkspaceItem} from './PhotoRestoreWorkspace';
import {PhotoRestoreEngine,type RestoreProgress} from './engine/client';
import {ModelSetupClient,type SetupProgress} from './engine/setup-client';
import {type CatalogEntry,type Mode,type Size,type Format,eligibleEntries,mergeEntries,qualify,readEntry,resultKey,outputDimensions,outputName,reserveName,target} from './catalog';
import {LocalResults,type SavedOutput,getBlob,zipToDisk,copyOutput,copyUnchanged,clearAbandoned,type DestinationCopy} from './storage';

type ItemState = Pick<WorkspaceItem,'status'|'message'|'progress'>;
function message(e:unknown){return e instanceof Error?e.message:String(e);}
function isCancelled(e:unknown){return e instanceof DOMException&&e.name==='AbortError';}
function progressValue(p:RestoreProgress){
  const starts={model:0,initialize:30,inference:0,finish:84,export:94};
  const sizes={model:30,initialize:70,inference:84,finish:10,export:6};
  return Math.round(starts[p.phase]+sizes[p.phase]*p.fraction);
}
function saveDownload(blob:Blob,name:string,dispose?:()=>Promise<void>){
  const url=URL.createObjectURL(blob),a=document.createElement('a');
  a.href=url;a.download=name;a.style.display='none';document.body.append(a);a.click();a.remove();
  setTimeout(()=>{URL.revokeObjectURL(url);void dispose?.();},60_000);
}
export default function PhotoRestore(){
  const [catalog,setCatalog]=useState<CatalogEntry[]>([]);
  const [invalid,setInvalid]=useState<string[]>([]);
  const [size,setSize]=useState<Size>('4k'),[mode,setMode]=useState<Mode>('plus'),[format,setFormat]=useState<Format>('jpg');
  const [selectedId,setSelectedId]=useState<string|null>(null);
  const [states,setStates]=useState<Record<string,ItemState>>({});
  const [results,setResults]=useState<Record<string,SavedOutput>>({});
  const [thumbs,setThumbs]=useState<Record<string,string>>({});
  const [originalUrl,setOriginalUrl]=useState<{id:string;url:string}>(),[enhancedUrl,setEnhancedUrl]=useState<{key:string;url:string}>();
  const [busy,setBusy]=useState(false),[importing,setImporting]=useState(false),[modelReady,setModelReady]=useState(false);
  const [loadedModel,setLoadedModel]=useState(false);
  const [language,setLanguage]=useState<'zh'|'en'>('zh');
  const [modelStatus,setModelStatus]=useState('准备本地模型 / Prepare local model'),[status,setStatus]=useState('添加照片，准备开始 / Add photos to begin');
  const [progress,setProgress]=useState(0);
  const [destination,setDestination]=useState<FileSystemDirectoryHandle>();
  const [batch,setBatch]=useState<string[]>([]);
  const [destCopies,setDestCopies]=useState<Record<string,DestinationCopy>>({});
  const engineRef=useRef<PhotoRestoreEngine|null>(null),storeRef=useRef<LocalResults|null>(null),model=useRef<Blob|null>(null),setupRef=useRef<ModelSetupClient|null>(null);
  const [modelCached,setModelCached]=useState(false);
  const locked=useRef(false),stopped=useRef(false),mounted=useRef(true),thumbPending=useRef(new Set<string>()),thumbURLs=useRef(new Map<string,string>());
  const importId=useRef(0);
  const eng=()=>engineRef.current??(engineRef.current=new PhotoRestoreEngine());
  const storage=()=>storeRef.current??(storeRef.current=new LocalResults());
  const tr=(zh:string,en:string)=>language==='zh'?zh:en;
  const emptyStatus=(entries:CatalogEntry[],value:Size,invalidCount:number)=>invalidCount||entries.some(i=>qualify(i,value).kind==='range')
    ?tr('没有可处理的照片。请查看跳过原因。','No eligible photos. See skipped reasons.')
    :entries.length?tr('所有照片均已达到所选分辨率。','All photos already meet the selected resolution.')
    :tr('暂无照片','No photos yet');
  const visible=useMemo(()=>eligibleEntries(catalog,size),[catalog,size]);
  const effectiveSelected=visible.some(i=>i.id===selectedId)?selectedId:visible[0]?.id??null;
  const selected=useMemo(()=>visible.find(i=>i.id===effectiveSelected),[visible,effectiveSelected]);
  const currentKey=effectiveSelected?resultKey(effectiveSelected,size,mode,format):'';
  const result=results[currentKey];
  const output=selected?outputDimensions(selected,size):undefined;
  const batchOutputs=batch.map(key=>results[key]).filter(Boolean);
  const range=catalog.filter(i=>qualify(i,size).kind==='range');
  const qualifiedCount=catalog.filter(i=>qualify(i,size).kind==='qualified').length;
  const invalidZh:Record<string,string>={
    'Invalid PNG dimensions':'PNG 尺寸无效，请导入有效图片。',
    'Only JPEG and PNG are supported':'仅支持 JPEG 和不透明 PNG。请转换格式后重新导入。',
    'PNG EXIF orientation is not supported':'暂不支持带 EXIF 方向信息的 PNG。请先旋转至正确方向并另存为 JPEG 或 PNG。',
    'Invalid JPEG header':'JPEG 图片无效，请导入有效图片。',
    'Invalid JPEG or header exceeds 2 MiB':'JPEG 图片无效或元数据超过 2 MiB。请另存后重新导入。',
    'File exceeds 128 MiB safety limit':'文件超过 128 MiB 限制。请使用桌面版处理。'
  };
  const reasons=[...new Set(range.map(i=>{
    const q=qualify(i,size);
    return (language==='zh'?q.reasonZh:q.reason)??tr('不支持的照片','Unsupported photo');
  })),...invalid.map(reason=>language==='zh'?(invalidZh[reason]??tr('读取失败：','')+reason):reason)];
  const items:WorkspaceItem[]=visible.map(i=>({id:i.id,name:i.name,width:i.width,height:i.height,thumbnailUrl:thumbs[i.id],...(states[resultKey(i.id,size,mode,format)]?.status==='error'?states[resultKey(i.id,size,mode,format)]:results[resultKey(i.id,size,mode,format)]?{status:'done' as const,progress:100}:states[resultKey(i.id,size,mode,format)]??{status:'ready' as const})}));
  useEffect(()=>{
    mounted.current=true;
    const urls=thumbURLs.current;void clearAbandoned().catch(()=>undefined);
    return ()=>{mounted.current=false;stopped.current=true;engineRef.current?.dispose();setupRef.current?.cancel();void storeRef.current?.clear();for(const url of urls.values())URL.revokeObjectURL(url);urls.clear();};
  },[]);
  // Only the selected image/result has a full-resolution URL.
  useEffect(()=>{
    if(!selected){setOriginalUrl(undefined);return;}
    const url=URL.createObjectURL(selected.file);setOriginalUrl({id:selected.id,url});return()=>URL.revokeObjectURL(url);
  },[selected]);
  useEffect(()=>{
    let active=true,url:string|undefined;
    setEnhancedUrl(undefined);
    if(result)void getBlob(result).then(blob=>{if(active){url=URL.createObjectURL(blob);setEnhancedUrl({key:currentKey,url});}}).catch(()=>{if(active)setStatus('Local output unavailable; process again.');});
    return()=>{active=false;if(url)URL.revokeObjectURL(url);};
  },[result,currentKey]);
  function clearThumb(id:string){
    const url=thumbURLs.current.get(id);if(url)URL.revokeObjectURL(url);thumbURLs.current.delete(id);thumbPending.current.delete(id);
    setThumbs(prev=>{const next={...prev};delete next[id];return next;});
  }
  const thumbnail=useCallback((id:string)=>{
    const entry=visible.find(i=>i.id===id);
    if(!entry||thumbPending.current.has(id)||thumbURLs.current.has(id))return;
    thumbPending.current.add(id);const generation=importId.current;
    void createImageBitmap(entry.file,{imageOrientation:'from-image',resizeWidth:Math.max(1,Math.round(entry.width*112/Math.max(entry.width,entry.height))),resizeHeight:Math.max(1,Math.round(entry.height*112/Math.max(entry.width,entry.height)))}).then(async bitmap=>{
      const canvas=document.createElement('canvas');canvas.width=bitmap.width;canvas.height=bitmap.height;canvas.getContext('2d')?.drawImage(bitmap,0,0);bitmap.close();
      const blob=await new Promise<Blob|null>(resolve=>canvas.toBlob(resolve,'image/jpeg',.78));canvas.width=1;
      if(blob&&mounted.current&&generation===importId.current){const url=URL.createObjectURL(blob);thumbURLs.current.set(id,url);setThumbs(old=>({...old,[id]:url}));}
    }).catch(()=>{}).finally(()=>thumbPending.current.delete(id));
  },[visible]);

  async function importFiles(files:File[],folder:boolean){
    if(locked.current)return;
    // Native V0.2 folder import uses immediate children, not recursive scan.
    const inputs=folder?files.filter(f=>!f.webkitRelativePath||f.webkitRelativePath.split('/').length===2):files;
    locked.current=true;setImporting(true);setStatus(tr('正在读取照片信息…','Reading local photo metadata…'));
    const incoming:CatalogEntry[]=[],errors:string[]=[];
    try{
      for(let n=0;n<inputs.length;n++){
        if(!mounted.current)break;
        try{incoming.push(await readEntry(inputs[n]));}catch(e){errors.push(message(e));}
        setProgress(Math.round(100*(n+1)/Math.max(inputs.length,1)));
      }
      const merged=mergeEntries(catalog,incoming);setCatalog(merged);setInvalid(old=>[...old,...errors]);
      const eligible=eligibleEntries(merged,size);
      setSelectedId(eligible.some(i=>i.id===selectedId)?selectedId:eligible[0]?.id??null);
      setStatus(eligible.length?tr(`导入完成 · ${eligible.length} 张待增强`,`Import complete · ${eligible.length} eligible photos`):emptyStatus(merged,size,invalid.length+errors.length));
    }finally{locked.current=false;setImporting(false);setProgress(0);}
  }
  async function loadSample(){
    // Built-in generated pattern, produced locally, no sample asset fetch.
    const c=document.createElement('canvas');c.width=960;c.height=640;const ctx=c.getContext('2d');if(!ctx)return;
    const sky=ctx.createLinearGradient(0,0,0,640);sky.addColorStop(0,'#80b2e1');sky.addColorStop(1,'#e9d8a2');ctx.fillStyle=sky;ctx.fillRect(0,0,960,640);
    ctx.fillStyle='#f4dc83';ctx.beginPath();ctx.arc(720,100,62,0,Math.PI*2);ctx.fill();ctx.fillStyle='#527b83';ctx.beginPath();ctx.moveTo(0,420);ctx.lineTo(220,150);ctx.lineTo(430,360);ctx.lineTo(620,120);ctx.lineTo(960,460);ctx.lineTo(960,640);ctx.lineTo(0,640);ctx.fill();
    ctx.fillStyle='#d3ddbe';ctx.fillRect(0,480,960,160);ctx.fillStyle='#203642';ctx.font='24px sans-serif';ctx.fillText('Photo Restore · Synthetic Sample',26,606);
    const blob=await new Promise<Blob|null>(resolve=>c.toBlob(resolve,'image/jpeg',.94));c.width=1;if(blob)await importFiles([new File([blob],'Photo-Restore-Sample.jpg',{type:blob.type})],false);
  }
  function changeSize(value:Size){
    if(locked.current)return;
    setSize(value);const next=eligibleEntries(catalog,value);setSelectedId(next.some(i=>i.id===selectedId)?selectedId:next[0]?.id??null);
    setProgress(0);setStatus(next.length?tr('输出尺寸已更新','Output size updated'):emptyStatus(catalog,value,invalid.length));
  }
  function removeSelected(){
    if(locked.current||!effectiveSelected)return;
    importId.current++;clearThumb(effectiveSelected);
    const rest=catalog.filter(i=>i.id!==effectiveSelected);setCatalog(rest);
    const next={...results};for(const key of Object.keys(next))if(key.startsWith(effectiveSelected+'/')){void storage().remove(next[key]);delete next[key];}setResults(next);
    setSelectedId(eligibleEntries(rest,size)[0]?.id??null);
  }
  async function clear(){
    if(locked.current)return;locked.current=true;
    importId.current++;for(const id of thumbURLs.current.keys())clearThumb(id);
    setCatalog([]);setInvalid([]);setSelectedId(null);setStates({});setResults({});setBatch([]);setDestCopies({});setStatus(tr('队列已清空，原片未改动','Queue cleared; originals untouched'));setProgress(0);try{await storeRef.current?.clear();}finally{locked.current=false;}
  }

  async function initialize(file?:File){
    if(locked.current)return;
    locked.current=true;setBusy(true);stopped.current=false;setModelReady(false);setLoadedModel(false);setStatus(tr('正在检查本地模型…','Checking for cached model…'));setModelStatus(tr('正在准备…','Preparing…'));
    try{
      if(file||!model.current){
        const setup=setupRef.current??(setupRef.current=new ModelSetupClient());
        const prepared=await setup.prepare(file,(p:SetupProgress)=>{
          const v=p.phase==='checking'?0:p.phase==='download'?Math.round(65*p.fraction):p.phase==='verify'?Math.round(65+15*p.fraction):Math.round(80+5*p.fraction);
          setProgress(v);
          if(p.phase==='download'){const source=p.source==='huggingface'?'Hugging Face':tr('魔搭','ModelScope');setStatus(tr(`正在从 ${source} 下载模型 ${Math.round(p.fraction*100)}%（约 67 MB）`,`Downloading model ${Math.round(p.fraction*100)}% from ${source} (~67 MB)`));}
          else if(p.phase==='verify')setStatus(tr('正在校验并准备模型…','Verifying and preparing model…'));
          else if(p.phase==='cache')setStatus(tr('正在读取或保存本地模型缓存…','Reading or saving local model cache…'));
        });
        if(stopped.current||!mounted.current)throw new DOMException('Cancelled','AbortError');
        model.current=prepared.blob;setModelCached(prepared.persisted);
      }
      setStatus(tr('正在初始化本地 GPU…','Initializing local GPU…'));
      await eng().init(p=>setProgress(Math.round(85+15*progressValue(p)/100)),model.current!);
      if(stopped.current||!mounted.current)throw new DOMException('Cancelled','AbortError');
      setLoadedModel(true);setModelReady(true);setModelStatus(tr('模型就绪 · 本地 GPU','Model ready · Local GPU'));setStatus(tr('模型就绪','Model ready'));
    }catch(e){
      setLoadedModel(false);
      setModelStatus(tr('模型未就绪 · 重试','Model not ready · retry'));
      const reason=message(e);
      const localized=reason.includes('Hardware WebGPU')?'此设备不支持硬件 WebGPU。请使用兼容的电脑 Chrome 或 Edge。':reason.includes('Incorrect local model size')?'模型文件大小不正确。请选择官方 PTH 或校验通过的 ONNX。':reason.includes('checksum mismatch')||reason.includes('exceeds the verified size')?'模型校验失败。请重新下载官方文件。':reason.includes('download unavailable')||reason.includes('download incomplete')?'模型下载未完成。请重试，或下载官方 PTH 后导入。':reason;
      setStatus(stopped.current||isCancelled(e)?tr('模型准备已停止，可重试','Model setup stopped; retry when ready'):tr(localized,reason));
    }finally{locked.current=false;setBusy(false);setProgress(0);}
  }
  async function chooseDestination(){
    if(locked.current)return;
    const picker=(window as Window & {showDirectoryPicker?:(opts:{mode:'readwrite'})=>Promise<FileSystemDirectoryHandle>}).showDirectoryPicker;
    if(!picker){setStatus(tr('此浏览器不支持目录选择，使用本地 ZIP 下载','Folder picker unavailable. Batch ZIP download will be used.'));return;}
    locked.current=true;
    try{const d=await picker.call(window,{mode:'readwrite'});setDestination(d);setStatus(tr('已选择本地导出目录','Local output folder selected'));}catch(e){if(!isCancelled(e))setStatus(message(e));}
    finally{locked.current=false;}
  }
  async function downloadBatch(outputs:SavedOutput[]){
    setStatus(tr('正在打包本地 ZIP…','Creating local ZIP…'));
    const zip=await zipToDisk(storage(),outputs,()=>stopped.current);if(!stopped.current)saveDownload(zip.file,'Photo-Restore.zip',zip.dispose);else await zip.dispose();
    setStatus(tr(`已准备 ZIP（${outputs.length} 张）`,`ZIP prepared (${outputs.length} photos)`));
  }
  async function run(all:boolean){
    if(locked.current||!model.current)return;
    const selectedItems=all?visible:visible.filter(i=>i.id===effectiveSelected);
    if(!selectedItems.length)return;
    locked.current=true;stopped.current=false;setBusy(true);setProgress(0);
    const done:Record<string,SavedOutput>={...results};
    const copies={...destCopies};
    const completed:string[]=[];let errors=0;
    const used=new Set(Object.values(results).map(o=>o.name.toLowerCase()));
    try{
      // Open local temp storage before spending GPU time; a directory can be
      // used if the browser disallows private storage.
      await storage().open();
      if(stopped.current||!mounted.current)throw new DOMException('Cancelled','AbortError');
      if(!eng().ready){
        setModelStatus(tr('重新初始化本地 GPU…','Reinitializing local GPU…'));
        await eng().init(p=>setProgress(progressValue(p)),model.current);
        setModelReady(true);setModelStatus(tr('模型就绪 · 本地 GPU','Model ready · Local GPU'));
      }
      for(let i=0;i<selectedItems.length&&!stopped.current;i++){
        const entry=selectedItems[i],key=resultKey(entry.id,size,mode,format);
        if(done[key]){
          try{await getBlob(done[key]);}catch{delete done[key];setResults({...done});}
          if(done[key]){
            try{
              if(all&&destination&&(!copies[key]||!(await copyUnchanged(copies[key],destination)))) {
                copies[key]=await copyOutput(done[key],destination);setDestCopies({...copies});
              }
              completed.push(key);setStates(old=>({...old,[key]:{status:'done',progress:100}}));
            }catch(e){errors++;setStates(old=>({...old,[key]:{status:'error',message:'Local restoration saved; export failed: '+message(e),progress:100}}));}
            continue;
          }
        }
        setSelectedId(entry.id);setStates(old=>({...old,[key]:{status:'processing',progress:0}}));
        setStatus(tr(`正在增强 ${i+1}/${selectedItems.length}`,`Restoring ${i+1}/${selectedItems.length}`));
        try{
          const restored=await eng().restore(entry.file,{target:target(size),plus:mode==='plus',format},p=>{
            const v=progressValue(p);setStates(old=>({...old,[key]:{status:'processing',progress:v}}));setProgress(Math.round((i+v/100)/selectedItems.length*100));
          });
          if(stopped.current||!mounted.current)break;
          const expected=outputDimensions(entry,size);
          if(expected.width!==restored.width||expected.height!==restored.height)throw Error('Oriented export dimensions mismatch');
          const name=reserveName(outputName(entry.name,size,mode,format),used);
          const saved=await storage().write(restored.blob,name,restored.width,restored.height);
          done[key]=saved;setResults({...done});
          if(all&&destination){copies[key]=await copyOutput(saved,destination);setDestCopies({...copies});}
          completed.push(key);
          setResults({...done});setStates(old=>({...old,[key]:{status:'done',progress:100}}));
        }catch(e){
          if(stopped.current||isCancelled(e)){setStates(old=>({...old,[key]:{status:'pending',progress:0}}));break;}
          errors++;setStates(old=>({...old,[key]:{status:'error',message:done[key]?'Local restoration saved; export failed: '+message(e):message(e),progress:done[key]?100:0}}));
          // Worker transport failure can invalidate the session; do not loop on
          // it. Individual decode failures leave the next file eligible.
          if(!eng().ready)break;
        }
      }
      if(all){setBatch(completed);if(!destination&&completed.length&&!stopped.current)await downloadBatch(completed.map(k=>done[k]));}
      setStatus(stopped.current?tr(`已停止 · 保留 ${completed.length} 张结果`,`Stopped · ${completed.length} results kept`):tr(`完成 ${completed.length} · 失败 ${errors}`,`Completed ${completed.length} · Failed ${errors}`));
      if(!stopped.current)setProgress(100);
    }catch(e){setStatus(isCancelled(e)||stopped.current?tr("已停止，已完成结果保留","Stopped; completed results kept"):message(e));}
    finally{
      setModelReady(eng().ready);if(!eng().ready)setModelStatus(tr('模型待重试加载','Model ready to reload'));
      setBusy(false);locked.current=false;
    }
  }
  function stop(){if(!locked.current||importing)return;stopped.current=true;setupRef.current?.cancel();eng().cancel();setModelReady(false);setStatus(tr('正在停止…','Stopping…'));}
  async function exportSelected(){
    if(!result||locked.current)return;
    locked.current=true;setImporting(true);
    try{const blob=await getBlob(result);if(destination){const copy=await copyOutput(result,destination);setDestCopies(old=>({...old,[currentKey]:copy}));setStates(old=>({...old,[currentKey]:{status:'done',progress:100}}));}else saveDownload(blob,result.name);setStatus(tr('导出已准备 · 原片未改动','Export ready · originals unchanged'));}
    catch(e){setStatus(message(e));}finally{locked.current=false;setImporting(false);}
  }
  async function exportBatch(){
    if(locked.current||!batchOutputs.length)return;locked.current=true;stopped.current=false;setBusy(true);
    try{await downloadBatch(batchOutputs);}catch(e){setStatus(message(e));}
    finally{locked.current=false;setBusy(false);}
  }
  return <PhotoRestoreWorkspace items={items} selectedId={effectiveSelected} originalUrl={originalUrl?.id===effectiveSelected?originalUrl.url:undefined} enhancedUrl={enhancedUrl?.key===currentKey?enhancedUrl.url:undefined}
    outputWidth={output?.width} outputHeight={output?.height} mode={mode} size={size} format={format}
    qualifiedCount={qualifiedCount} outOfRangeCount={range.length+invalid.length} skippedReasons={reasons}
    busy={busy} importing={importing} modelStatus={modelStatus} modelReady={modelReady} status={status} progress={progress}
    destination={destination?.name??tr('浏览器下载 / 批量 ZIP','Browser download / batch ZIP')}
    canProcess={visible.length>0&&loadedModel} hasResult={!!result} onImport={importFiles} onSelect={setSelectedId}
    onRemove={removeSelected} onClear={()=>void clear()} onMode={setMode} onSize={changeSize} onFormat={setFormat}
    onChooseDestination={()=>void chooseDestination()} onUseDownloads={destination?()=>{if(!locked.current)setDestination(undefined);}:undefined} onProcessSelected={()=>void run(false)} onProcessBatch={()=>void run(true)}
    onStop={stop} onExportSelected={()=>void exportSelected()} onLoadModel={file=>void initialize(file)} modelCached={modelCached}
    language={language} onLanguage={setLanguage} onSample={()=>void loadSample()} onNeedThumbnail={thumbnail}
    hasBatch={batchOutputs.length>0&&!destination} onExportBatch={()=>void exportBatch()}/>;
}
