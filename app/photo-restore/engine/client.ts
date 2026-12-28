export type RestoreOptions = { target: 0 | 2048 | 3840; plus: boolean; format: 'jpg' | 'png' };
export type RestoreProgress = { phase: 'model' | 'initialize' | 'inference' | 'finish' | 'export'; fraction: number };
export type RestoreResult = { blob: Blob; width: number; height: number; tiles: number; totalMs: number };
type Handler = (progress: RestoreProgress) => void;
type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; progress?: Handler };
export class PhotoRestoreEngine {
  private worker?: Worker;
  private pending?: Pending;
  private generation = 0;
  private loaded = false;
  get ready() { return this.loaded; }

  private getWorker() {
    if (this.worker) return this.worker;
    const generation = ++this.generation;
    const worker = new Worker('/tools/photo-restore-engine/worker.mjs', { type: 'module' });
    worker.onmessage = ({ data }) => {
      if (generation !== this.generation) return;
      const p = this.pending;
      if (!p) return;
      if (data.progress) { p.progress?.(data.progress); return; }
      this.pending = undefined;
      if (data.error) p.reject(new Error(data.error));
      else p.resolve(data.value);
    };
    worker.onerror = () => { if (generation === this.generation) this.reset(new Error('Local GPU worker failed; retry initialization.')); };
    worker.onmessageerror = () => { if (generation === this.generation) this.reset(new Error('Local GPU worker communication failed.')); };
    this.worker = worker;
    return worker;
  }

  private run<T>(command: string, args: unknown[], progress?: Handler): Promise<T> {
    if (this.pending) return Promise.reject(new Error('Another local operation is active.'));
    return new Promise<T>((resolve,reject) => {
      try {
        const worker = this.getWorker();
        this.pending = { resolve: value => resolve(value as T), reject, progress };
        worker.postMessage({ command,args });
      } catch (error) { this.pending = undefined; reject(error); }
    });
  }
  async init(onProgress?: Handler, localModel?: Blob): Promise<void> {
    if (this.pending) throw new Error('Another local operation is active.');
    if (this.loaded && !localModel) return;
    this.loaded = false;
    const operation = this.run('init', [localModel], onProgress);
    const generation = this.generation;
    try {
      await operation;
      if (generation !== this.generation) throw new DOMException('Initialization cancelled', 'AbortError');
      this.loaded = true;
    } catch (e) {
      if (generation === this.generation) this.reset(e instanceof Error ? e : new Error(String(e)));
      throw e;
    }
  }
  async restore(file: Blob, options: RestoreOptions, onProgress?: Handler): Promise<RestoreResult> {
    if (!this.loaded) throw new Error('Select and load the verified local model first.');
    return this.run<RestoreResult>('restore', [file, options], onProgress);
  }
  private reset(error: Error) {
    ++this.generation;
    this.worker?.terminate();
    this.worker = undefined;
    this.loaded = false;
    const p = this.pending;
    this.pending = undefined;
    p?.reject(error);
  }
  cancel() { this.reset(new DOMException('Restoration cancelled', 'AbortError')); }
  dispose() { this.cancel(); }
}
