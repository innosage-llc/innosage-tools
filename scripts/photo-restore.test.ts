import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {dimensions,outputDimensions,qualify,mergeEntries,readEntry,outputName,reserveName} from '../app/photo-restore/catalog.ts';
import {streamZip} from '../app/photo-restore/storage.ts';

test('qualification is reversible, exact target boundaries and safety limits are honored',()=>{
  for(const edge of [2048,3840])assert.equal(qualify({width:edge,height:100},edge===2048?'2k':'4k').kind,'qualified');
  assert.equal(qualify({width:2048,height:100},'4k').kind,'eligible');
  assert.equal(qualify({width:2048,height:100},'2x').kind,'eligible');
  assert.equal(qualify({width:1080,height:1620},'4k').kind,'eligible');
  assert.deepEqual(outputDimensions({width:1080,height:1620},'4k'),{width:2560,height:3840});
  assert.deepEqual(outputDimensions({width:640,height:960},'2k'),{width:1365,height:2048});
  assert.deepEqual(outputDimensions({width:96,height:64},'2x'),{width:192,height:128});
  for (const [width,height,expected] of [
    [1920,1440,{width:3840,height:2880}],
    [1440,1920,{width:2880,height:3840}],
    [1920,1920,{width:3840,height:3840}],
    [640,640,{width:3840,height:3840}],
  ] as const) {
    assert.equal(qualify({width,height},'4k').kind,'eligible');
    assert.deepEqual(outputDimensions({width,height},'4k'),expected);
  }
  assert.equal(qualify({width:1500,height:1600},'2k').kind,'eligible');
  assert.equal(qualify({width:3000,height:3000},'2x').kind,'eligible');
  assert.deepEqual(outputDimensions({width:3000,height:3000},'2x'),{width:6000,height:6000});
  assert.equal(qualify({width:3000,height:3001},'2x').kind,'range');
  assert.match(qualify({width:3000,height:3001},'2x').reason??'',/36 MP/);
  assert.match(qualify({width:3000,height:3001},'2x').reasonZh??'',/36 百万像素/);
  assert.equal(qualify({width:4096,height:2000},'2x').kind,'eligible');
  assert.equal(qualify({width:4097,height:2000},'2x').kind,'range');
  assert.equal(qualify({width:4097,height:2000},'4k').kind,'qualified');
  assert.equal(qualify({width:3001,height:3000},'4k').kind,'eligible');
  assert.equal(qualify({width:3839,height:3839},'4k').kind,'eligible');
  assert.equal(qualify({width:3840,height:3840},'4k').kind,'qualified');
  assert.equal(qualify({width:0,height:100},'4k').kind,'range');
  assert.equal(qualify({width:31,height:100},'2x').kind,'range');
});
function fakeJpeg(w:number,h:number,ori=1){
  const bytes=new Uint8Array(2+36+13+2);const v=new DataView(bytes.buffer);
  v.setUint16(0,0xffd8);v.setUint16(2,0xffe1);v.setUint16(4,34);v.setUint32(6,0x45786966);v.setUint16(10,0);v.setUint16(12,0x4949);v.setUint16(14,42,true);v.setUint32(16,8,true);v.setUint16(20,1,true);v.setUint16(22,274,true);v.setUint16(24,3,true);v.setUint32(26,1,true);v.setUint16(30,ori,true);
  v.setUint16(38,0xffc0);v.setUint16(40,11);v.setUint8(42,8);v.setUint16(43,h);v.setUint16(45,w);v.setUint16(51,0xffda);
  return bytes;
}
test('metadata parser honors EXIF 6 before eligibility; corrupt headers and other types fail',async()=>{
  assert.deepEqual(dimensions(fakeJpeg(96,64,6).buffer),{width:64,height:96});
  assert.throws(()=>dimensions(new Uint8Array([1,2,3]).buffer));
  assert.throws(()=>dimensions(fakeJpeg(96,64).slice(0,39).buffer));
  const source=await readFile('spikes/photo-restore-m0/testdata/practical-portrait1080x1620.jpg');
  assert.deepEqual(dimensions(Uint8Array.from(source).buffer),{width:1080,height:1620});
});
test('content-based dedup preserves distinct same-named photos and never changes originals',async()=>{
  const a=new File([fakeJpeg(96,64)],'same.jpg'),b=new File([fakeJpeg(96,64,6)],'same.jpg'),c=new File([fakeJpeg(96,64)],'renamed.jpg');
  const before=await a.arrayBuffer(),one=await readEntry(a),two=await readEntry(b),duplicate=await readEntry(c);
  assert.equal(mergeEntries([one],[two,duplicate]).length,2);
  assert.equal(one.id,duplicate.id);
  assert.deepEqual(await a.arrayBuffer(),before);
});
test('names sanitize traversal / reserved names, preserve mode and output format, reserve case-insensitively',()=>{
  assert.equal(outputName('a.jpg','4k','plus','png'),'a_4K_Plus.png');
  assert.match(outputName('CON.jpg','2x','natural','jpg'),/^photo-CON_2x_Natural.jpg$/);
  const set=new Set<string>();assert.equal(reserveName('A.jpg',set),'A.jpg');assert.equal(reserveName('a.JPG',set),'a_2.JPG');
});
test('ZIP is streamed with valid CRC and central directory, rejects duplicate names',async()=>{
  const out={name:'a.png',width:96,height:64,blob:new Blob(['123456789'])};
  const chunks:Uint8Array[]=[];
  await streamZip([out,{...out,name:'b.png'}],async c=>{chunks.push(c.slice());});
  const bytes=Buffer.concat(chunks);
  assert.equal(bytes.readUInt32LE(0),0x04034b50);assert.equal(bytes.readUInt32LE(bytes.length-22),0x06054b50);
  assert.equal(bytes.readUInt16LE(bytes.length-12),2);
  const start=bytes.readUInt32LE(bytes.length-6);
  assert.equal(bytes.readUInt32LE(start),0x02014b50);assert.equal(bytes.readUInt32LE(start+16),0xcbf43926);
  await assert.rejects(streamZip([out,out],async()=>{}),/Duplicate ZIP name/);
});
