export type SetupProgress = {phase:'checking'|'download'|'verify'|'cache';fraction:number;source?:'modelscope'|'huggingface'};
export type SetupResult = {blob:Blob;persisted:boolean;source:'cache'|'file'|'download'};
// Separate, tightly scoped worker. No photo, name or selection is transferred.
export class ModelSetupClient {
  private worker?:Worker;
  private reject?: (e:Error)=>void;
  prepare(file:Blob|undefined, progress:(p:SetupProgress)=>void):Promise<SetupResult>{
    if(this.worker)return Promise.reject(new Error('Model setup already running.'));
    return new Promise((resolve,reject)=>{
      const worker=new Worker('/tools/model-setup/photo-restore.mjs',{type:'module'});
      this.worker=worker;this.reject=reject;
      const finish=()=>{worker.terminate();this.worker=undefined;this.reject=undefined;};
      worker.onmessage=({data})=>{
        if(this.worker!==worker)return;
        if(data.progress){progress(data.progress);return;}
        finish();
        if(data.error)reject(new Error(data.error));else resolve(data.value as SetupResult);
      };
      worker.onerror=()=>{if(this.worker!==worker)return;finish();reject(new Error('Model setup worker failed. Retry or import the original checkpoint.'));};
      worker.onmessageerror=()=>{if(this.worker!==worker)return;finish();reject(new Error('Model setup worker communication failed.'));};
      // A slice removes the original local filename and metadata from File.
      try{worker.postMessage({command:'prepare',file:file?.slice()});}
      catch(e){finish();reject(e);}
    });
  }
  cancel(){const reject=this.reject;this.worker?.terminate();this.worker=undefined;this.reject=undefined;reject?.(new DOMException('Model setup cancelled','AbortError'));}
}
