const worker=new Worker('./worker.mjs',{type:'module'});let next=0;const waiting=new Map();
worker.onmessage=e=>{const {id,error,value}=e.data;const p=waiting.get(id);waiting.delete(id);error?p.reject(Error(error)):p.resolve(value)};
worker.onerror=e=>{for(const p of waiting.values())p.reject(Error(e.message));waiting.clear();};
let maxGap=0,ticks=0,last=performance.now();setInterval(()=>{const n=performance.now();maxGap=Math.max(maxGap,n-last);last=n;ticks++;},20);
function cmd(command,args){const id=next++;return new Promise((resolve,reject)=>{waiting.set(id,{resolve,reject});worker.postMessage({id,command,args});});}
window.probe={
 init:(reuse=false,profile=false)=>cmd('init',[reuse,profile]),
 restore:(file,target=0,tile=256,modes=[true,false])=>cmd('restore',[file,target,tile,modes]),
 heartbeat:()=>({maxGap,ticks}),resetHeartbeat:()=>{maxGap=0;ticks=0;last=performance.now();}
};
document.querySelector('#run').onclick=async()=>{try{const f=document.querySelector('#file').files[0];if(!f)throw Error('Select photo');const init=await window.probe.init();const out=await window.probe.restore(f);document.querySelector('#status').textContent=JSON.stringify({...out,finalResults:out.finalResults.map(x=>({...x,blob:undefined})),init},null,2);for(const r of out.finalResults){const a=document.createElement('a');a.href=URL.createObjectURL(r.blob);a.textContent=r.plus?'Download Clarity+':'Download Natural';a.download=f.name+'.png';document.body.appendChild(a);}}catch(e){document.querySelector('#status').textContent=String(e)}}
