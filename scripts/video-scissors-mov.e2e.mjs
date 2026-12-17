// Run after npm run build on Mac with native Chrome, ffmpeg, and ffprobe.
// Optional argument: immutable isolated Pages preview; no other external origin.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { chromium } from 'playwright';

const mime = { '.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.txt':'text/plain', '.gz':'application/gzip' };
const root = resolve('out');
async function serve() {
  const server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url, 'http://localhost').pathname.replace(/^\/tools\//, '');
      const file = resolve(root, path + (extname(path) ? '' : '.html'));
      if (!file.startsWith(root + sep)) throw new Error('Outside static export');
      const bytes = await readFile(file);
      response.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream' }).end(bytes);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise(resolveListening => server.listen(0, '127.0.0.1', resolveListening));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

const hosted = process.argv[2];
if (hosted) assert.match(hosted, /^https:\/\/[a-f0-9]{8}\.innosage-tools\.pages\.dev$/);
const local = hosted ? null : await serve();
const origin = hosted ?? local.origin;
const temp = await mkdtemp(join(tmpdir(), 'video-scissors-mov-'));
const run = (app, args) => execFileSync(app,args,{ maxBuffer:24_000_000 });
const probe = path => JSON.parse(run('ffprobe',['-v','error','-show_streams','-show_format','-of','json',path]));
const video = path => run('ffmpeg',['-v','error','-i',path,'-map','0:V:0','-c','copy','-f','hash','-']).toString().trim();
const time = path => JSON.parse(run('ffprobe',['-v','error','-select_streams','V:0','-show_entries','packet=pts_time,dts_time,duration_time','-of','json',path])).packets;

function gen(name, v, a, offset=false) {
  const path = join(temp,name);
  run('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=320x240:rate=24:duration=6',
    ...(offset ? ['-itsoffset','0.6'] : []),'-f','lavfi','-i','sine=frequency=880:sample_rate=48000:duration='+(offset?'5.4':'6'),
    '-c:v',v,...(v==='hevc_videotoolbox'?['-tag:v','hvc1']:[]),'-c:a',a,'-pix_fmt','yuv420p',path]);
  return path;
}

function levels(path) {
  const pcm = run('ffmpeg',['-v','error','-i',path,'-map','0:a:0','-ac','1','-ar','48000','-f','f32le','pipe:1']);
  return (from,to) => {
    const a = Math.round(from*48000), b = Math.round(to*48000);
    assert(b*4<=pcm.length,'PCM interval must exist after export');
    let sum = 0;
    for(let i=a;i<b;i++) sum += pcm.readFloatLE(4*i)**2;
    return Math.sqrt(sum/(b-a));
  };
}

let browser;
try {
  browser = await chromium.launch({ channel:'chrome' });
  const page = await browser.newPage({acceptDownloads:true});
  const attempts = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (/^https?:$/.test(url.protocol) && (url.origin!==origin || !['GET','HEAD'].includes(request.method()) || request.postData())) {
      attempts.push({method:request.method(),origin:url.origin});
    }
  });
  const rootResponse = await page.goto(origin+'/tools/video-scissors');
  assert.equal(rootResponse.status(),200);
  if(hosted) assert((await rootResponse.headerValue('content-security-policy'))?.includes('wasm-unsafe-eval'));
  const picker = page.locator('input[type=file]');
  assert.match(await picker.getAttribute('accept'), /\.mp4,\.mov,video\/mp4,video\/quicktime/);
  const open = async (path,mimeType='video/quicktime',name=path.split(sep).at(-1)) => {
    await picker.setInputFiles({name,mimeType,buffer:await readFile(path)});
  };
  const ready = (label, expectedDuration=6, width=320) => page.waitForFunction(({label,expectedDuration,width}) => {
    const v = document.querySelector(`video[aria-label="${label}"]`);
    return v && v.readyState>=2 && v.videoWidth===width && Math.abs(v.duration-expectedDuration)<.07;
  },{label,expectedDuration,width});
  const file = await gen('delayed.MOV','libx264','aac',true);
  const pcmFile = await gen('camera.mov','libx264','pcm_s16le');
  const pcmBigEndian = await gen('quicktime.mov','libx264','pcm_s16be');
  const mp4 = await gen('regression.mp4','libx264','aac');
  const accept = async (path,type) => {
    await open(path,type);
    await page.getByText('Video ready. Clip times use the original video.',{exact:true}).waitFor();
    await ready('Original video preview');
    const sourceVideo = page.getByLabel('Original video preview',{exact:true});
    await sourceVideo.evaluate(async v => {
      v.muted=true; await v.play();
      await new Promise(resolvePlay => setTimeout(resolvePlay,180));
      v.pause();
      if(v.currentTime<=0)throw new Error('Original preview did not play');
      v.currentTime=0;
    });
  };
  const rendered = async (mode, expected, output, codec='h264', highRes=false) => {
    await page.getByRole('radio',{name:mode,exact:true}).check();
    if(mode==='Mute ranges'){
      await page.getByLabel('Mute 1 start seconds').fill(highRes ? '0.3' : '1.123');
      await page.getByLabel('Mute 1 end seconds').fill(highRes ? '0.75' : '2.789');
    }
    await page.getByRole('button',{name:mode==='Keep audio'?'Restore audio':'Apply mute',exact:true}).click();
    await page.getByText(expected,{exact:true}).waitFor({timeout:60000});
    await ready('Edited video preview', highRes ? 1.6 : 6, highRes ? 2160 : 320);
    const [dl] = await Promise.all([page.waitForEvent('download'),page.getByRole('button',{name:'Download cut MP4 video',exact:true}).click()]);
    assert.match(dl.suggestedFilename(), /^[^.]+-(muted|cut)\.mp4$/);
    const path = join(temp,output);
    await dl.saveAs(path);
    const info=probe(path);
    assert.equal(info.streams[0].codec_name,codec);
    if(codec==='hevc') assert.equal(info.streams[0].codec_tag_string,'hvc1');
    assert.equal(info.streams[1].codec_name,'aac');
    assert.equal(info.format.tags.major_brand,'isom');
    assert(Math.abs(Number(info.format.duration)-(highRes?1.6:6))<.07);
    return path;
  };
  const proofs=[];
  for (let [path, type, delayed] of [[file,'video/quicktime',true],[pcmFile,'application/octet-stream',false],[pcmBigEndian,'video/quicktime',false],[mp4,'video/mp4',false]]) {
    const source=probe(path);
    if(type!=='video/mp4') assert.equal(source.format.tags.major_brand,'qt  ');
    if(delayed) assert(Number(source.streams[1].start_time)>.55 && Number(source.streams[1].start_time)<.65);
    await accept(path,type);
    const masked = await rendered('Mute ranges','Selected ranges muted. Preview or download your MP4.','range.mp4');
    const range = levels(masked);
    const rms=[range(.75,1),range(1.2,2.7),range(3,4)];
    assert(rms[0]>.02 && rms[1]<.0001 && rms[2]>.02);
    if(delayed)assert(range(.05,.5)<.0001);
    const silent = await rendered('Mute all','All audio muted. Preview or download your MP4.','whole.mp4');
    assert.equal(levels(silent)(0,5.9),0);
    for(let out of [masked,silent]){
      assert.equal(video(out),video(path));
      assert.deepEqual(time(out),time(path),'MOV packet PTS and order unchanged');
    }
    if(type!=='video/mp4'){
      const restore = await rendered('Keep audio','Original audio restored.','restored.mp4');
      assert(levels(restore)(1.2,2.7)>.02 && video(restore)===video(path));
    }
    proofs.push({media:source.format.tags.major_brand,audio:source.streams[1].codec_name,sourceAudioStart:source.streams[1].start_time,rangeRms:rms,allRms:0,videoPacketsAndPts:'identical'});
  }
  const hevc=gen('iphone-hevc.mov','hevc_videotoolbox','aac');
  assert.equal(probe(hevc).streams[0].codec_name,'hevc');
  await open(hevc);
  await page.getByText(/This MOV supports local audio muting/).first().waitFor();
  await ready('Original video preview');
  assert.equal(await page.getByRole('button',{name:'Cut video segments',exact:true}).isDisabled(),true);
  const hevcPartial=await rendered('Mute ranges','Selected ranges muted. Preview or download your MP4.','hevc-range.mp4','hevc');
  const hevcLevels=levels(hevcPartial);
  assert(hevcLevels(.75,1)>.02 && hevcLevels(1.2,2.7)<.0001 && hevcLevels(3,4)>.02);
  const hevcSilent=await rendered('Mute all','All audio muted. Preview or download your MP4.','hevc-all.mp4','hevc');
  assert.equal(levels(hevcSilent)(0,5.9),0);
  for(const out of [hevcPartial,hevcSilent]){
    assert.equal(video(out),video(hevc));
    assert.deepEqual(time(out),time(hevc));
  }
  // Synthetic 4K60 Main10 HLG with rotation and explicit VUI signaling.
  const untagged = join(temp,'untagged.mov'), hlg = join(temp,'hlg-portrait.MOV');
  run('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=3840x2160:rate=60:d=1.6',
    '-f','lavfi','-i','sine=frequency=900:sample_rate=48000:duration=1.6',
    '-c:v','hevc_videotoolbox','-profile:v','main10','-tag:v','hvc1','-pix_fmt','p010le','-b:v','12M','-c:a','aac',untagged]);
  run('ffmpeg',['-v','error','-display_rotation:v:0','90','-i',untagged,'-c','copy',
    '-bsf:v','hevc_metadata=colour_primaries=9:transfer_characteristics=18:matrix_coefficients=9',
    '-color_primaries','bt2020','-color_trc','arib-std-b67','-colorspace','bt2020nc','-movflags','+faststart+write_colr',hlg]);
  const videoInfo=path=>JSON.parse(run('ffprobe',['-v','error','-select_streams','v','-show_entries',
    'stream=codec_name,profile,codec_tag_string,pix_fmt,color_transfer,color_primaries,color_space,color_range,width,height,r_frame_rate:stream_side_data=rotation',
    '-of','json',path])).streams[0];
  const hlgInfo=videoInfo(hlg);
  assert.equal(hlgInfo.color_transfer,'arib-std-b67');
  assert.equal(hlgInfo.color_primaries,'bt2020');
  assert.equal(hlgInfo.side_data_list?.[0]?.rotation,90);
  await open(hlg);
  await page.getByText(/This MOV supports local audio muting/).first().waitFor();
  await ready('Original video preview',1.6,2160);
  const hlgPartial=await rendered('Mute ranges','Selected ranges muted. Preview or download your MP4.','hlg-range.mp4','hevc',true);
  const amp=levels(hlgPartial);
  assert(amp(.05,.24)>.02 && amp(.35,.7)<.0001 && amp(.8,1.4)>.02);
  const hlgSilent=await rendered('Mute all','All audio muted. Preview or download your MP4.','hlg-all.mp4','hevc',true);
  assert.equal(levels(hlgSilent)(0,1.55),0);
  for (const out of [hlgPartial, hlgSilent]) {
    assert.equal(video(out),video(hlg));
    assert.deepEqual(time(out),time(hlg));
    assert.deepEqual(videoInfo(out),hlgInfo);
  }
  // A real HEVC MP4 (only MOV accepted for HEVC edits) must show facts
  // and a specific restriction, not a generic reason to use another file.
  await open(gen('hevc.mp4','hevc_videotoolbox','aac'),'video/mp4');
  await page.getByText(/Why muting is unavailable:.*HEVC muting currently requires QuickTime MOV/).waitFor();
  await page.getByText(/320 × 240 · 24 fps/).waitFor();
  await page.getByText(/HEVC · hvc1 · yuv420p · 8-bit/).waitFor();
  await open(gen('synthetic.webm','libvpx-vp9','libopus'),'video/quicktime','renamed.mov');
  await page.getByText(/no supported container header/).first().waitFor();
  assert.equal(await page.getByRole('radio',{name:'Mute all',exact:true}).isDisabled(),true);
  assert.deepEqual(attempts,[]);
  console.log(JSON.stringify({proofs,hevc:'mute-only hvc1; original video packet hash and timestamps unchanged', hlg4K60:'Main10 HLG BT.2020 color, 90° rotation, packet hashes and PTS/DTS preserved',webmWithFakeMovExtension:'rejected',externalOrUploadRequests:0}));
} finally {
  await browser?.close();
  local?.server.close();
  await rm(temp,{force:true,recursive:true});
}
