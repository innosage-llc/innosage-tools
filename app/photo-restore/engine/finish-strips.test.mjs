import test from 'node:test';
import assert from 'node:assert/strict';
import {runFinish} from '../../../public/photo-restore-engine/finish.mjs';

test('15-row finishing halos reproduce both full-image native finishing modes',()=>{
 const w=277,h=301, a=new Uint8Array(w*h*3),b=new Uint8Array(a.length);
 let seed=42;for(let i=0;i<a.length;i++){seed=(Math.imul(seed,1664525)+1013904223)>>>0;a[i]=seed>>>24;b[i]=Math.min(255,Math.max(0,a[i]+((seed>>>16)%25)-12));}
 for(const plus of [false,true]){
   const full=runFinish(a,b,w,h,plus),strip=new Uint8Array(a.length);
   for(let y=0;y<h;y+=128){
     const count=Math.min(128,h-y),start=Math.max(0,y-15),end=Math.min(h,y+count+15);
     const f=runFinish(a.subarray(start*w*3,end*w*3),b.subarray(start*w*3,end*w*3),w,end-start,plus);
     strip.set(f.subarray((y-start)*w*3,(y-start+count)*w*3),y*w*3);
   }
   let max=0,differ=0;for(let i=0;i<full.length;i++){const d=Math.abs(full[i]-strip[i]);max=Math.max(d,max);if(d)differ++;}
   console.log({plus,max,differ,samples:full.length});
   assert(max<=1);
   assert(differ<full.length*.001);
 }
});
