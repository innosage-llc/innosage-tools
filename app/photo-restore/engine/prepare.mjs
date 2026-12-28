import {cpSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {gzipSync} from 'node:zlib';
import {resolve,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../../..');
const dist=join(root,'node_modules/onnxruntime-web/dist');
const output=join(root,'public/photo-restore-engine/runtime');
mkdirSync(output,{recursive:true});
for(const name of ['ort.webgpu.min.mjs','ort-wasm-simd-threaded.asyncify.mjs']) cpSync(join(dist,name),join(output,name));
// Cloudflare Pages has a 25 MiB individual asset limit. The WASM orchestration
// binary is decoded locally before being handed to ORT; no CPU EP is enabled.
const bytes=gzipSync(readFileSync(join(dist,'ort-wasm-simd-threaded.asyncify.wasm')),{level:9});
if(bytes.length>25*1024*1024)throw Error('Runtime exceeds Pages asset limit');
writeFileSync(join(output,'ort-wasm-simd-threaded.asyncify.wasm.gz'),bytes);
console.log('Prepared compressed local WebGPU runtime',bytes.length);
