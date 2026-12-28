import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {MODEL,ModelIntegrityError,sha256,verify,boundedRead,pasteWeights} from '../../../public/model-setup/photo-restore.mjs';
import {photoRestoreAssets} from '../../../scripts/tools-export.mjs';
const folder=new URL('../../../public/photo-restore-engine/',import.meta.url);
const zipped=await readFile(new URL('model-graph.gz',folder));
const recipeBytes=await readFile(new URL('model-offsets.json',folder));
const recipe=JSON.parse(recipeBytes);
const frame=gunzipSync(zipped);
// Minimal bounded protobuf reader for inspection, never model deserialization.
function* fields(bytes,start,end){
  function varint(offset){
    let value=0,shift=0;
    for(let count=0;count<6&&offset<end;count++){
      const b=bytes[offset++];value+=(b&127)*2**shift;
      if(b<128)return[value,offset];shift+=7;
    }
    throw Error('Bad varint');
  }
  while(start<end){
    let [tag,p]=varint(start);const field=tag>>>3,wire=tag&7;let i=p,j;
    if(wire===0){[,j]=varint(p);}
    else if(wire===2){let n;[n,i]=varint(p);j=i+n;}
    else if(wire===1)j=i+8;
    else if(wire===5)j=i+4;
    else throw Error('Unknown wire');
    assert.ok(j<=end&&j>start);
    yield {field,wire,i,j};start=j;
  }
}
test('public graph and recipe are pinned, exactly 702 zeroed learned tensors; constants are only architecture',async()=>{
  assert.equal(zipped.length,MODEL.frameSize);assert.equal(await sha256(zipped),MODEL.frameSha);
  assert.equal(recipeBytes.length,MODEL.recipeSize);assert.equal(await sha256(recipeBytes),MODEL.recipeSha);assert.equal(frame.length,MODEL.onnxSize);
  const model=[...fields(frame,0,frame.length)];const graph=model.find(f=>f.field===7);assert.ok(graph);
  const entries=[...fields(frame,graph.i,graph.j)];
  const tensors=entries.filter(f=>f.field===5);assert.equal(tensors.length,MODEL.tensorCount);
  const actual=[];
  for(const t of tensors){
    const attrs=[...fields(frame,t.i,t.j)];
    const raws=attrs.filter(f=>f.field===9&&f.wire===2);assert.equal(raws.length,1);
    const f=raws[0];
    assert.ok(frame.subarray(f.i,f.j).every(v=>v===0));actual.push([f.i,f.j-f.i]);
  }
  assert.deepEqual(actual.sort((a,b)=>a[0]-b[0]),recipe.map(([a,b])=>[a,b]).sort((a,b)=>a[0]-b[0]));
  // Tensor-valued attributes outside initializer slots encode only RRDB
  // residual gain 0.2 and 2x nearest-neighbor scale; no learned values.
  const constants=[];
  for(const n of entries.filter(f=>f.field===1)){
    for(const a of fields(frame,n.i,n.j)){
      if(a.field!==5)continue;
      for(const t of fields(frame,a.i,a.j)){
        if(t.field!==5)continue;
        const raw=[...fields(frame,t.i,t.j)].find(f=>f.field===9&&f.wire===2);assert.ok(raw);
        const r=frame.subarray(raw.i,raw.j);assert.equal(r.length%4,0);
        const values=[];for(let i=0;i<r.length;i+=4)values.push(r.readFloatLE(i));constants.push(values);
      }
    }
  }
  assert.equal(constants.length,94);
  for(const v of constants)assert.ok(v.length===1&&Math.abs(v[0]-.2)<1e-7||v.join(',')==='1,1,2,2');
  assert.equal(photoRestoreAssets.has('photo-restore-engine/model-graph.gz'),true);
});
test('bounded acquisition rejects truncation/oversize and checksum mismatch',async()=>{
  const chunk=b=>new Blob([Uint8Array.from(b)]).stream();
  assert.deepEqual(await boundedRead(chunk([1,2,3]),3),Uint8Array.from([1,2,3]));
  await assert.rejects(boundedRead(chunk([1,2]),3),/incomplete/);
  await assert.rejects(boundedRead(chunk([1,2,3,4]),3),ModelIntegrityError);
  await assert.rejects(verify(new Uint8Array(2),3,'x'),/size/);
  await assert.rejects(verify(new Uint8Array(3),3,'x'),/checksum/);
});
test('copy never interprets an unverified shape, refuses overlaps or nonzero slots',()=>{
  // No trained weights in this fixture, entirely zero synthetic bytes.
  const checkpoint=new Uint8Array(MODEL.checkpointSize);
  assert.throws(()=>pasteWeights(checkpoint,new Uint8Array(1),recipe),/shape/);
  const bad=recipe.map(x=>[...x]);bad[0][0]=-1;
  assert.throws(()=>pasteWeights(checkpoint,Uint8Array.from(frame),bad),/offsets/);
  bad[0][0]=bad[1][0];
  assert.throws(()=>pasteWeights(checkpoint,Uint8Array.from(frame),bad),/offsets/);
  const nonzero=Uint8Array.from(frame);nonzero[recipe[0][0]]=1;
  assert.throws(()=>pasteWeights(checkpoint,nonzero,recipe),/zero weight slots/);
});
test('optional original checkpoint reconstructs accepted model byte-for-byte', {skip:!process.env.PHOTO_RESTORE_PTH_FILE},async()=>{
  const source=await readFile(process.env.PHOTO_RESTORE_PTH_FILE);
  await verify(source,MODEL.checkpointSize,MODEL.checkpointSha);
  const reconstructed=pasteWeights(source,Uint8Array.from(frame),recipe);
  await verify(reconstructed,MODEL.onnxSize,MODEL.onnxSha);
});
