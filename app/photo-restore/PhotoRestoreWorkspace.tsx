'use client';

import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { FolderOpen, Images, ImagePlus, Minus, Plus, Maximize, Download, Trash2, Square, ShieldCheck, ImageIcon } from 'lucide-react';
import styles from './PhotoRestoreWorkspace.module.css';

export type WorkspaceItem = {
  id: string;
  name: string;
  width: number;
  height: number;
  thumbnailUrl?: string;
  status: 'ready' | 'processing' | 'done' | 'error' | 'pending';
  message?: string;
  progress?: number;
};
export type WorkspaceProps = {
  items: WorkspaceItem[];
  selectedId: string | null;
  originalUrl?: string;
  enhancedUrl?: string;
  outputWidth?: number;
  outputHeight?: number;
  mode: 'natural' | 'plus';
  size: '2k' | '4k' | '2x';
  format: 'jpg' | 'png';
  qualifiedCount: number;
  outOfRangeCount: number;
  busy: boolean;
  importing?: boolean;
  modelStatus: string;
  modelReady: boolean;
  status: string;
  progress: number;
  destination: string;
  canProcess: boolean;
  hasResult: boolean;
  onImport: (files: File[], folder: boolean) => void;
  onSelect: (id: string) => void;
  onRemove: () => void;
  onClear: () => void;
  onMode: (mode: WorkspaceProps['mode']) => void;
  onSize: (size: WorkspaceProps['size']) => void;
  onFormat: (format: WorkspaceProps['format']) => void;
  onChooseDestination: () => void;
  onUseDownloads?: () => void;
  onProcessSelected: () => void;
  onProcessBatch: () => void;
  onStop: () => void;
  onExportSelected: () => void;
  onLoadModel?: (file?: File) => void;
  modelCached?: boolean;
  language?: 'zh' | 'en';
  onLanguage?: (language: 'zh' | 'en') => void;
  onSample?: () => void;
  skippedReasons?: string[];
  onNeedThumbnail?: (id: string) => void;
  onExportBatch?: () => void;
  hasBatch?: boolean;
};

function clamp(value: number, low: number, high: number) {
  return Math.max(low, Math.min(high, value));
}

function ComparisonView({ selected, originalUrl, enhancedUrl, outputWidth, outputHeight, zh }: {
  selected?: WorkspaceItem;
  originalUrl?: string;
  enhancedUrl?: string;
  outputWidth?: number;
  outputHeight?: number;
  zh: boolean;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const photo = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const [bounds, setBounds] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState<number | null>(null);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [split, setSplit] = useState(50);
  const t = (ch: string, en: string) => zh ? ch : en;
  const width = (enhancedUrl && outputWidth) || selected?.width || 1;
  const height = (enhancedUrl && outputHeight) || selected?.height || 1;
  const fit = Math.min(bounds.width / width, bounds.height / height, 8);
  const scale = zoom ?? fit;
  const imageWidth = width * scale;
  const imageHeight = height * scale;
  const limitX = Math.max(0, (imageWidth - bounds.width) / 2);
  const limitY = Math.max(0, (imageHeight - bounds.height) / 2);
  const x = clamp(offset.x, -limitX, limitX);
  const y = clamp(offset.y, -limitY, limitY);

  useEffect(() => {
    if (!viewport.current) return;
    const element = viewport.current;
    const observer = new ResizeObserver(([entry]) => setBounds({
      width: entry.contentRect.width,
      height: entry.contentRect.height,
    }));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  function changeZoom(factor: number) {
    setZoom(clamp(scale * factor, Math.min(fit, .05), 8));
  }

  // Explicitly use non-passive wheel listener to stop page scroll during photo zoom.
  useEffect(() => {
    const element = viewport.current;
    if (!element || !originalUrl) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      setZoom(current => clamp((current ?? fit) * Math.exp(-event.deltaY / 500), Math.min(fit, .05), 8));
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [fit, originalUrl]);

  function panStart(event: ReactPointerEvent<HTMLDivElement>) {
    if (!originalUrl || event.button !== 0 || (event.target as Element).closest('[role="slider"]')) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, y: event.clientY, left: x, top: y };
  }
  function panMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!drag.current) return;
    setOffset({
      x: clamp(drag.current.left + event.clientX - drag.current.x, -limitX, limitX),
      y: clamp(drag.current.top + event.clientY - drag.current.y, -limitY, limitY),
    });
  }
  function moveDivider(event: ReactPointerEvent<HTMLElement>) {
    const rect = photo.current?.getBoundingClientRect();
    if (rect && rect.width > 0) setSplit(clamp((event.clientX - rect.left) / rect.width * 100, 0, 100));
  }

  return <section className={styles.center} aria-label={t('照片预览', 'Photo preview')}>
    <div className={styles.previewHeader}>
      <div className={styles.filename} title={selected?.name}>{selected?.name ?? t('照片预览', 'Photo preview')}</div>
      <div className={styles.zoomControls}>
        <button type="button" disabled={!originalUrl} title={t('适合窗口', 'Fit image')} onClick={() => { setOffset({x: 0,y: 0}); setZoom(null); }}><Maximize size={14} />{t('适合', 'Fit')}</button>
        <button type="button" disabled={!originalUrl} title={t('实际像素 (输出)', 'Actual pixels (output)')} onClick={() => { setOffset({x:0,y:0}); setZoom(1); }}>100%</button>
        <button type="button" aria-label={t('缩小', 'Zoom out')} disabled={!originalUrl} onClick={() => changeZoom(.8)}><Minus size={16}/></button>
        <button type="button" aria-label={t('放大', 'Zoom in')} disabled={!originalUrl} onClick={() => changeZoom(1.25)}><Plus size={16}/></button>
        {!!originalUrl && <span>{Math.round(scale * 100)}%</span>}
      </div>
    </div>
    <div ref={viewport} className={styles.viewport} data-testid="photo-viewport" tabIndex={originalUrl ? 0 : undefined} aria-label={t('拖动或方向键移动照片，滚轮缩放','Drag or use arrow keys to pan, scroll to zoom')} onKeyDown={event => {
      if (event.target !== event.currentTarget) return;
      const dx = event.key === 'ArrowLeft' ? -40 : event.key === 'ArrowRight' ? 40 : 0;
      const dy = event.key === 'ArrowUp' ? -40 : event.key === 'ArrowDown' ? 40 : 0;
      if (dx || dy) { event.preventDefault(); setOffset({x:clamp(x+dx,-limitX,limitX),y:clamp(y+dy,-limitY,limitY)}); }
    }}
      onPointerDown={panStart} onPointerMove={panMove} onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }} onLostPointerCapture={() => {drag.current = null;}}>
      {selected && originalUrl ? <div ref={photo} className={styles.photoPlane} data-testid="photo-plane" style={{
        width: imageWidth, height: imageHeight, left: bounds.width / 2 + x - imageWidth / 2, top: bounds.height / 2 + y - imageHeight / 2,
      }}>
        {/* Input and output use the same plane, never independent object-fit transforms. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={originalUrl} alt={t('原图', 'Original photo')} draggable={false} className={styles.photo}/>
        {enhancedUrl && <>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={enhancedUrl} alt={t('增强后', 'Restored photo')} draggable={false} className={styles.photo} style={{clipPath: `inset(0 0 0 ${split}%)`}}/>
          <div className={styles.divider} role="slider" tabIndex={0} aria-label={t('原图与增强图对比分割线', 'Original/restored comparison divider')} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(split)} style={{left: `${split}%`}}
            onPointerDown={(event) => {event.stopPropagation(); event.currentTarget.setPointerCapture(event.pointerId); moveDivider(event);}}
            onPointerMove={(event) => {if (event.currentTarget.hasPointerCapture(event.pointerId)) moveDivider(event);}}
            onKeyDown={(event) => {
              const value = event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? split - 2 : event.key === 'ArrowRight' || event.key === 'ArrowUp' ? split + 2 : event.key === 'Home' ? 0 : event.key === 'End' ? 100 : null;
              if (value !== null) {event.preventDefault(); setSplit(clamp(value, 0, 100));}
            }}><span aria-hidden="true">‹ ›</span></div>
        </>}
      </div> : <div className={styles.placeholder}><ImageIcon size={38} strokeWidth={1.2}/><p>{t('添加照片开始增强', 'Add photos to begin')}</p><span>{t('也可以将照片拖到此处', 'or drop photos here')}</span></div>}
      {enhancedUrl && <div className={styles.overlayLabels}><span>{t('原图', 'Original')}</span><span>{t('增强后', 'Restored')}</span></div>}
    </div>
  </section>;
}

export function PhotoRestoreWorkspace(props: WorkspaceProps) {
  const zh = props.language !== 'en';
  const t = (ch: string, en: string) => zh ? ch : en;
  const folder = useRef<HTMLInputElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const modelFile = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const requested = useRef(new Set<string>());
  const { items, onNeedThumbnail } = props;
  useEffect(() => {
    const root = list.current;
    if (!root || !onNeedThumbnail) return;
    const currentIds = new Set(items.map(item => item.id));
    for (const id of requested.current) if (!currentIds.has(id)) requested.current.delete(id);
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const id = (entry.target as HTMLElement).dataset.itemId;
        if (id && !requested.current.has(id)) {
          requested.current.add(id);
          onNeedThumbnail(id);
        }
        observer.unobserve(entry.target);
      }
    }, { root });
    for (const item of items) {
      if (!item.thumbnailUrl && !requested.current.has(item.id)) {
        const row = root.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(item.id)}"]`);
        if (row) observer.observe(row);
      }
    }
    return () => observer.disconnect();
  }, [items, onNeedThumbnail]);

  const [dragging, setDragging] = useState(false);
  const [dropReading, setDropReading] = useState(false);
  const [dropError, setDropError] = useState(false);
  const selected = props.items.find(item => item.id === props.selectedId);
  const importing = !!props.importing || dropReading;
  const disabled = props.busy || importing;
  const completed = props.items.filter(item => item.status === 'done').length;
  const failed = props.items.filter(item => item.status === 'error').length;
  const stateLabel = (state: WorkspaceItem['status']) => ({
    ready: t('待处理','Ready'), pending: t('待处理','Pending'), processing: t('处理中','Processing'),
    done: t('已完成','Done'), error: t('失败','Failed'),
  }[state]);
  const showModelControl = !!props.onLoadModel && !props.modelReady && !props.busy;

  return <div className={styles.workspace} lang={zh ? 'zh-CN' : 'en'} onDragOver={event => {
    if (!disabled && Array.from(event.dataTransfer.types).includes('Files')) {event.preventDefault(); setDragging(true);}
  }} onDragLeave={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false); }} onDrop={async event => {
    event.preventDefault(); setDragging(false);
    if (disabled) return;
    setDropError(false);
    const data = event.dataTransfer;
    const entries = Array.from(data.items ?? []).map(item => item.webkitGetAsEntry?.()).filter((entry): entry is FileSystemEntry => !!entry);
    const plainFiles = Array.from(data.files);
    const directory = entries.some(entry => entry.isDirectory);
    if (!directory) { if (plainFiles.length) props.onImport(plainFiles, false); return; }
    // Only immediate files of explicitly dropped directories, never recurse into
    // nested folders. The folder picker offers the same current-folder semantics.
    setDropReading(true);
    try {
      const dropped: File[] = [];
      const add = async (entry: FileSystemEntry) => {
        if (entry.isFile) dropped.push(await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject)));
      };
      for (const entry of entries) {
        if (entry.isDirectory) {
          const reader = (entry as FileSystemDirectoryEntry).createReader();
          for (;;) {
            const children = await new Promise<FileSystemEntry[]>((resolve,reject) => reader.readEntries(resolve,reject));
            if (!children.length) break;
            for (const child of children) await add(child);
          }
        } else await add(entry);
      }
      if (dropped.length) props.onImport(dropped, false);
      else setDropError(true);
    } catch { setDropError(true); }
    finally { setDropReading(false); }
  }} data-dragging={dragging || undefined}>
    <header className={styles.header}>
      <div className={styles.brand}>
        <div className={styles.mark}><Images size={22}/></div>
        <div><h1>Photo Restore</h1><p>{t('本地增强 · 保留原片', 'Local enhancement · Originals preserved')}</p></div>
      </div>
      <div className={styles.readiness} aria-live="polite"><ShieldCheck size={15}/><div><span>{props.modelStatus}</span>{!props.modelReady && <p>{t('首次准备模型约 67 MB，之后优先使用本地缓存。', 'First model setup downloads ~67 MB; later uses prefer the local cache.')}</p>}{props.modelReady&&<p>{props.modelCached?t('已保存模型缓存','Model cached locally'):t('仅本次会话可用','Model available for this session')}</p>}</div></div>
      <div className={styles.importControls}>
        {props.onLanguage && <button type="button" aria-label={t('切换为英文', 'Switch to Chinese')} onClick={() => props.onLanguage?.(zh ? 'en' : 'zh')}>{zh ? 'EN' : '中文'}</button>}
        <input ref={element => { folder.current = element; element?.setAttribute('webkitdirectory', ''); }} type="file" multiple hidden aria-label={t('导入文件夹', 'Import folder')} onChange={event => {
          props.onImport(Array.from(event.currentTarget.files ?? []), true); event.currentTarget.value = '';
        }}/>
        <input ref={files} type="file" multiple accept=".jpg,.jpeg,.png,.bmp,.tif,.tiff" hidden aria-label={t('添加照片', 'Add photos')} onChange={event => {
          props.onImport(Array.from(event.currentTarget.files ?? []), false); event.currentTarget.value = '';
        }}/>
        <button type="button" disabled={disabled} onClick={() => {
          if (folder.current && 'webkitdirectory' in folder.current) folder.current.click();
          else files.current?.click();
        }}><FolderOpen size={17}/>{t('导入文件夹','Import folder')}</button>
        <button type="button" disabled={disabled} onClick={() => files.current?.click()}><ImagePlus size={17}/>{t('添加照片','Add photos')}</button>
        {props.onSample && <button type="button" disabled={disabled} onClick={props.onSample}>{t('试用示例','Try sample')}</button>}
      </div>
    </header>
    <div className={styles.panes}>
      <aside className={styles.queue} aria-label={t('处理队列','Processing queue')}>
        <div className={styles.panelTitle}><h2>{t('处理队列','Processing queue')}</h2><span>{props.items.length}</span></div>
        <div className={styles.queueSummary}>{t('已达标', 'Already qualified')} <b>{props.qualifiedCount}</b><br/>{t('超出范围或不支持','Out of range or unsupported')} <b>{props.outOfRangeCount}</b></div>
        {props.skippedReasons && props.skippedReasons.length > 0 && <details className={styles.skipped} open={!props.items.length||undefined}><summary>{t('查看跳过原因','See skipped reasons')}</summary><ul>{props.skippedReasons.map((reason,index) => <li key={index}>{reason}</li>)}</ul></details>}
        <div className={styles.list} ref={list}>
          {props.items.map(item => <button key={item.id} data-item-id={item.id} type="button" aria-pressed={item.id === props.selectedId} onClick={() => props.onSelect(item.id)} className={styles.row} title={item.name}>
            <div className={styles.thumbnail}>{item.thumbnailUrl ? (
              /* eslint-disable-next-line @next/next/no-img-element */
              <img loading="lazy" src={item.thumbnailUrl} alt="" draggable={false}/>
            ) : <ImageIcon size={19}/>}</div>
            <div className={styles.rowText}><b>{item.name}</b><small>{item.width} × {item.height}</small><span className={item.status === 'error' ? styles.error : undefined}>{stateLabel(item.status)}{item.progress != null && item.status === 'processing' ? ` · ${Math.round(item.progress)}%` : ''}</span>{item.message && <small className={styles.rowMessage}>{item.message}</small>}</div>
          </button>)}
          {!props.items.length && <p className={styles.emptyQueue}>{importing ? t('正在读取照片…', 'Reading photos…') : props.outOfRangeCount ? t('没有可处理的照片。请查看跳过原因，或调整输出尺寸。', 'No eligible photos. See skipped reasons or change the output size.') : props.qualifiedCount ? t('所有照片均已达到所选分辨率，无需增强。', 'All photos already meet the selected resolution. No restoration needed.') : t('暂无照片', 'No photos yet')}</p>}
        </div>
        <div className={styles.queueActions}><button type="button" disabled={!selected || disabled} onClick={props.onRemove}><Trash2 size={14}/>{t('移除','Remove')}</button><button type="button" disabled={disabled || !(props.items.length + props.qualifiedCount + props.outOfRangeCount)} onClick={props.onClear}>{t('清空','Clear')}</button></div>
      </aside>
      <ComparisonView key={`${props.selectedId ?? ''}:${props.enhancedUrl ?? ''}`} selected={selected} originalUrl={props.originalUrl} enhancedUrl={props.enhancedUrl} outputWidth={props.outputWidth} outputHeight={props.outputHeight} zh={zh}/>
      <aside className={styles.settings} aria-label={t('增强设置','Restore settings')}>
        <div className={styles.panelTitle}><h2>{t('增强设置','Restore settings')}</h2></div>
        <fieldset disabled={disabled}>
          <legend>{t('增强模式','Enhancement mode')}</legend>
          <div className={styles.segments}>
            <button type="button" aria-pressed={props.mode === 'natural'} onClick={() => props.onMode('natural')}>{t('自然','Natural')}</button>
            <button type="button" aria-pressed={props.mode === 'plus'} onClick={() => props.onMode('plus')}>{t('清晰 +','Clarity+')}</button>
          </div>
          <p className={styles.hint}>{props.mode === 'plus' ? t('加强细节与清晰度','Stronger detail and clarity') : t('保留自然质感','Preserve a natural look')}</p>
        </fieldset>
        <fieldset disabled={disabled}>
          <legend>{t('输出尺寸','Output size')}</legend>
          <div className={styles.segments}>
            {(['2k','4k','2x'] as const).map(size => <button type="button" key={size} aria-pressed={props.size === size} onClick={() => props.onSize(size)}>{size === '2x' ? '2×' : size.toUpperCase()}</button>)}
          </div>
          <p className={styles.dimensions}>{selected ? `${selected.width}×${selected.height} → ${props.outputWidth ?? '—'}×${props.outputHeight ?? '—'}` : '—'}</p>
        </fieldset>
        <fieldset disabled={disabled}>
          <legend>{t('输出格式','Output format')}</legend>
          <div className={styles.segments}>
            {(['jpg','png'] as const).map(format => <button type="button" aria-pressed={props.format === format} key={format} onClick={() => props.onFormat(format)}>{format.toUpperCase()}</button>)}
          </div>
        </fieldset>
        <fieldset disabled={disabled}>
          <legend>{t('保存位置','Destination')}</legend>
          <div className={styles.destination} title={props.destination}>{props.destination}</div>
          <button type="button" onClick={props.onChooseDestination}><FolderOpen size={14}/>{t('选择保存位置','Choose destination')}</button>{props.onUseDownloads&&<button type="button" onClick={props.onUseDownloads}>{t('使用浏览器下载','Use browser downloads')}</button>}
        </fieldset>
        {showModelControl && <div className={styles.modelControl}>
          <button type="button" className={styles.primary} disabled={importing} onClick={() => props.onLoadModel?.()}>{t('准备模型（免费）','Prepare model (free)')}</button>
          <p>{t('首次点击从 AMD 的魔搭模型库下载约 67 MB（网络失败时尝试同一模型的 Hugging Face 来源），校验并本机缓存。下载方仅收到常规连接信息（如 IP），不会收到照片、文件名；不需账号。缓存可能被浏览器清理。','First click downloads ~67 MB from AMD’s ModelScope repository (Hugging Face mirror on network failure), verifies it and caches locally if possible. Download hosts receive normal connection data (such as IP), not photos or filenames. No account required. Browser cache may be cleared.')}</p>
          <details><summary>{t('下载失败？手动导入模型','Download failed? Import model manually')}</summary>
            <p><a href="https://modelscope.cn/models/amd/realesrgan-x4plus/resolve/2addd562faa69c3b152882f5337ae6c5e2f0fb75/RealESRGAN_x4plus.pth" target="_blank" rel="noopener noreferrer">{t('魔搭下载 PTH','Download PTH from ModelScope')}</a> · <a href="https://github.com/xinntao/Real-ESRGAN/releases/download/v0.1.0/RealESRGAN_x4plus.pth" target="_blank" rel="noopener noreferrer">{t('下载原作者的 PTH','Download original PTH')}</a></p>
            <input ref={modelFile} type="file" accept=".onnx,.pth" hidden onChange={event => {const file = event.currentTarget.files?.[0]; if (file) props.onLoadModel?.(file);event.currentTarget.value = '';}}/>
            <button type="button" disabled={importing} onClick={() => modelFile.current?.click()}>{t('导入已下载模型','Import downloaded model')}</button>
          </details>
          <p><a href="https://modelscope.cn/models/amd/realesrgan-x4plus" target="_blank" rel="noopener noreferrer">{t('魔搭模型来源','ModelScope source')}</a> · <a href="https://huggingface.co/amd/realesrgan-x4plus/blob/bda69abcaf525425b371622349e975245ae090c2/README.md" target="_blank" rel="noopener noreferrer">{t('模型来源与许可（Real-ESRGAN）','Model provenance & license (Real-ESRGAN)')}</a></p>
        </div>}
        <div className={styles.operations}>
          <div className={styles.progressLabel}><span>{t('处理进度','Progress')}</span><span>{Math.round(clamp(props.progress, 0, 100))}%</span></div>
          <progress aria-label={t('处理进度','Processing progress')} value={clamp(props.progress, 0, 100)} max={100}/>
          <button type="button" disabled={!props.canProcess || disabled || !selected} onClick={props.onProcessSelected}>{t('仅增强当前照片','Enhance selected photo')}</button>
          {props.busy ? <button type="button" className={styles.primary} onClick={props.onStop}><Square size={14}/>{t('停止','Stop')}</button> :
            <button type="button" className={styles.primary} disabled={!props.canProcess || importing || !props.items.length} onClick={props.onProcessBatch}>{t('批量增强并导出','Enhance & export batch')} ({props.items.length})</button>}
          {props.hasBatch && props.onExportBatch && <button type="button" disabled={disabled} onClick={props.onExportBatch}><Download size={14}/>{t('保存已完成的批次','Save completed batch')}</button>}
          {props.hasResult && <button type="button" disabled={disabled} onClick={props.onExportSelected}><Download size={14}/>{t('保存增强结果','Save restored photo')}</button>}
        </div>
        <p className={styles.privacy}>{t('仅在本机处理。照片不会上传。增强结果可能估算细节，原片不会被修改。临时结果保存在浏览器本机存储，清空队列会释放；异常关闭后下次启动清理。','Processed on this device. Photos are not uploaded. Restored details are estimates; originals remain unchanged. Temporary results use private browser storage; Clear removes them and abandoned sessions are cleaned on the next launch.')}</p>
      </aside>
    </div>
    <footer className={styles.footer}><span role="status">{dropReading ? t('正在读取文件夹…','Reading folder…') : dropError ? t('未读取到文件。请重新选择文件夹或照片。','No files could be read. Choose a folder or photos again.') : props.status}</span><span>{t('完成','Done')} {completed} · {t('已达标','Qualified')} {props.qualifiedCount} · {t('失败','Failed')} {failed}</span><span>WebGPU · Real-ESRGAN x4plus</span></footer>
  </div>;
}
