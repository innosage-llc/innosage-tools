from http.server import ThreadingHTTPServer,SimpleHTTPRequestHandler
from pathlib import Path
import os
os.chdir(Path(__file__).resolve().parent)
ALLOWED=('/','/index.html','/main.mjs','/worker.mjs','/finish.mjs','/x4plus.onnx','/node_modules/onnxruntime-web/dist/ort.webgpu.min.mjs','/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.mjs','/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm','/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs','/node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm')
class Handler(SimpleHTTPRequestHandler):
    extensions_map={**SimpleHTTPRequestHandler.extensions_map,'.mjs':'text/javascript','.onnx':'application/octet-stream','.wasm':'application/wasm'}
    def do_GET(self):
        if self.path not in ALLOWED:
            self.send_error(404); return
        super().do_GET()
    def end_headers(self):
        self.send_header('Content-Security-Policy',"default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self'; img-src blob:; style-src 'self'; base-uri 'none'; form-action 'none'; font-src 'none'; object-src 'none';")
        super().end_headers()
ThreadingHTTPServer(('127.0.0.1',8176),Handler).serve_forever()
