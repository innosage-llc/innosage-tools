import {strict as assert} from 'node:assert';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {runFinish} from './finish.mjs';
test('Natural and Clarity+ match exact desktop V0.2 Finish on identical, already-sized synthetic RGB buffers',()=>{
 const w=67,h=45,a=new Uint8Array(w*h*3),b=new Uint8Array(a.length);
 for(let i=0;i<a.length;i++){a[i]=(i*17+Math.floor(i/9))%256;b[i]=(i*13+Math.floor(i/2)+37)%256;}
 for(const [plus,sha] of [[false,'f67a532fcbe017417748801ba34d1dd28dd8dcb89275e5dd6aed4ebb6f725d5f'],[true,'92961f00cd357b87c1bb852ae5f9c13c6082a8341013bee00255eb727a589031']]){
   assert.equal(createHash('sha256').update(runFinish(a,b,w,h,plus)).digest('hex'),sha);
 }
});
