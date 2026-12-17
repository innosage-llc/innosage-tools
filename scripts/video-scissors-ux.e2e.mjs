// Run after npm run build on Mac with native Chrome, ffmpeg, and ffprobe.
// Optional argument: immutable isolated Pages preview; no other external origin.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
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

const output = resolve('.deploy/video-scissors-ux');
await mkdir(output, {recursive:true});
const run=(app,args)=>execFileSync(app,args,{maxBuffer:24000000});
const source=join(temp,'synthetic-ux.MOV');
run('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=320x240:rate=24:duration=6','-f','lavfi','-i',
  'sine=frequency=820:sample_rate=48000:duration=6','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',source]);
let browser;
try{
  browser=await chromium.launch({channel:'chrome'});
  const page=await browser.newPage({viewport:{width:1366,height:900},acceptDownloads:true});
  const bad=[];
  page.on('request',r=>{const u=new URL(r.url());if(/^https?:$/.test(u.protocol) && (u.origin!==origin||!['GET','HEAD'].includes(r.method())||r.postData()))bad.push([u.origin,r.method()]);});
  assert.equal((await page.goto(origin+'/tools/video-scissors')).status(),200);
  const choose=page.getByRole('button',{name:'Choose MP4 or MOV',exact:true});
  await choose.waitFor();
  assert.equal(await page.getByRole('slider',{name:'Original timeline'}).count(),0);
  assert.equal(await page.getByRole('radio',{name:'Mute all',exact:true}).count(),0);
  await page.screenshot({path:join(output,'empty.png')});
  await choose.focus();
  const [selection]=await Promise.all([page.waitForEvent('filechooser'),choose.press('Enter')]);
  await selection.setFiles({name:'synthetic-ux.MOV',mimeType:'video/quicktime',buffer:await readFile(source)});
  await page.getByText('Video ready. Clip times use the original video.',{exact:true}).waitFor();
  assert.equal(await page.getByRole('button',{name:'Change video',exact:true}).isVisible(),true);
  const slider=page.getByRole('slider',{name:'Original timeline'});
  const sourcePlayer=page.getByLabel('Original video preview',{exact:true});
  await page.getByRole('button',{name:'Play video',exact:true}).click();
  await page.getByRole('button',{name:'Pause video',exact:true}).click();
  await sourcePlayer.evaluate(v=>{if(!v.paused)throw new Error('Playback did not pause')});
  const seek=async seconds=>{
    await slider.fill(String(seconds));
    await page.waitForFunction(t=>Math.abs(document.querySelector('video[aria-label="Original video preview"]')?.currentTime-t)<.02,seconds);
    await page.waitForFunction(t=>Math.abs(Number(document.querySelector('#scissors-timeline').value)-t)<.02,seconds);
  };
  await slider.focus();
  await slider.press('Home');
  await slider.press('ArrowRight');
  assert(Number(await slider.inputValue())>0);
  await seek(2);
  await page.getByRole('button',{name:'Edit video track',exact:true}).click();
  await page.getByRole('button',{name:'Split selected video clip at playhead'}).click();
  assert.equal(await page.getByTestId('video-track').locator('[data-region]').count(),2);
  await page.getByRole('button',{name:'Select video clip 2',exact:true}).click();
  await seek(4);
  await page.getByRole('button',{name:'Clip 2 end at playhead',exact:true}).click();
  assert.equal(Number(await page.getByLabel('Clip 2 end time in seconds',{exact:true}).inputValue()),4);
  await page.getByRole('button',{name:'Resize video region 2 end'}).press('ArrowRight');
  assert.equal(Number(await page.getByLabel('Clip 2 end time in seconds',{exact:true}).inputValue()),4.1);
  await page.getByRole('button',{name:'Keep full video',exact:true}).click();
  assert.equal(await page.getByRole('button',{name:'Select original video',exact:true}).count(),1);
  await page.getByRole('button',{name:'Edit audio track',exact:true}).click();
  await page.getByRole('radio',{name:'Mute ranges',exact:true}).check();
  await seek(1.123);
  await page.getByRole('button',{name:'Set mute range 1 start at playhead'}).click();
  await seek(2.789);
  await page.getByRole('button',{name:'Set mute range 1 end at playhead'}).click();
  assert.equal(Number(await page.getByLabel('Mute 1 start seconds').inputValue()),1.123);
  assert.equal(Number(await page.getByLabel('Mute 1 end seconds').inputValue()),2.789);
  await page.getByRole('button',{name:'Resize audio region 1 end'}).press('ArrowLeft');
  assert.equal(Number(await page.getByLabel('Mute 1 end seconds').inputValue()),2.689);
  await page.getByRole('button',{name:'Resize audio region 1 end'}).press('ArrowRight');
  assert.equal(await page.getByTestId('mute-track').locator('[data-region]').count(),1);
  await seek(2);
  await page.getByRole('button',{name:'Split selected mute region at playhead'}).click();
  assert.equal(await page.getByTestId('mute-track').locator('[data-region]').count(),2);
  await page.getByRole('button',{name:'Select mute region 2',exact:true}).click();
  await page.getByRole('button',{name:'Remove mute range 2',exact:true}).click();
  await seek(2.789);
  await page.getByRole('button',{name:'Set mute range 1 end at playhead'}).click();
  await page.getByRole('button',{name:'Add mute range',exact:true}).click();
  assert.equal(await page.getByTestId('mute-track').locator('[data-region]').count(),2);
  await page.getByRole('button',{name:'Remove mute range 2',exact:true}).click();
  assert.equal(await page.getByTestId('mute-track').locator('[data-region]').count(),1);
  const download=page.getByRole('button',{name:'Download MP4',exact:true});
  assert.equal(await download.isDisabled(),true);
  for(const width of [1366,390]){
    await page.setViewportSize({width,height:900});
    const layout=await page.evaluate(()=>({
      page:document.documentElement.scrollWidth,
      player:document.querySelector('[aria-label="Preview and timeline"]').getBoundingClientRect().width,
      audio:document.querySelector('[aria-label="Edit tracks and export"]').getBoundingClientRect().width,
    }));
    assert(layout.page<=width && layout.player>240 && layout.audio>240);
    await page.evaluate(()=>new Promise(resolveFrame=>requestAnimationFrame(()=>requestAnimationFrame(resolveFrame))));
    await page.screenshot({path:join(output,`range-${width}.png`)});
    if(width===390) await page.getByRole('region',{name:'Edit tracks and export'}).screenshot({path:join(output,'mobile-audio.png')});
  }
  const save=async(name,status,action='Apply mute')=>{
    await page.getByRole('button',{name:action,exact:true}).click();
    await page.getByText(status,{exact:true}).waitFor();
    await page.getByLabel('Edited video preview',{exact:true}).waitFor();
    const [item]=await Promise.all([page.waitForEvent('download'),download.click()]);
    const path=join(temp,name);
    await item.saveAs(path);
    return path;
  };
  const mixed=await save('mixed.mp4','Selected ranges muted. Preview or download your MP4.');
  // Seeking an original boundary must not reinterpret time in a rendered preview.
  await seek(4);
  await page.getByRole('button',{name:'Edited',exact:true}).click();
  await page.getByLabel('Edited video preview',{exact:true}).waitFor();
  const pcm=(path,a,b)=>{
    const bytes=run('ffmpeg',['-v','error','-i',path,'-map','0:a:0','-ac','1','-ar','48000','-f','f32le','-']);
    let sum=0;
    const start=Math.round(a*48000),end=Math.round(b*48000);
    for(let i=start;i<end;i++)sum+=bytes.readFloatLE(i*4)**2;
    return Math.sqrt(sum/(end-start));
  };
  const levels=[pcm(mixed,.2,1),pcm(mixed,1.2,2.7),pcm(mixed,3,5.9)];
  assert(levels[0]>.02 && levels[1]===0 && levels[2]>.02);
  await page.getByRole('button',{name:'Mute entire audio track',exact:true}).click();
  assert(await page.getByRole('radio',{name:'Mute all',exact:true}).isChecked());
  assert.equal(await download.isDisabled(),true);
  const all=await save('all.mp4','All audio muted. Preview or download your MP4.');
  assert.equal(pcm(all,0,5.9),0);
  const hash=path=>run('ffmpeg',['-v','error','-i',path,'-map','0:V:0','-c','copy','-f','hash','-']).toString();
  assert.equal(hash(source),hash(all));
  assert.equal(hash(source),hash(mixed));
  await page.getByRole('button',{name:'Reset mute',exact:true}).click();
  assert.equal(await download.isDisabled(),true);
  assert.equal(await page.getByRole('radio',{name:'Keep audio',exact:true}).isChecked(),true);
  assert.equal(await page.getByRole('button',{name:'Restore audio',exact:true}).isEnabled(),true);
  await page.getByRole('button',{name:'Restore audio',exact:true}).click();
  await page.getByText('Original audio restored.',{exact:true}).waitFor();
  await seek(2);
  await page.getByRole('button',{name:'Edit video track',exact:true}).click();
  await page.getByRole('button',{name:'Add clip segment',exact:true}).click();
  await page.getByLabel('Clip 1 end time in seconds',{exact:true}).fill('4');
  await page.getByRole('button',{name:'Edit audio track',exact:true}).click();
  await seek(2.5);
  await page.getByRole('radio',{name:'Mute ranges',exact:true}).check();
  await page.getByLabel('Mute 1 end seconds').fill('3');
  const combined=await save('combined.mp4','Selected ranges muted. Preview or download your MP4.','Cut & mute');
  const durationOf=path=>Number(run('ffprobe',['-v','error','-show_entries','format=duration','-of','csv=p=0',path]).toString());
  assert(Math.abs(durationOf(combined)-2)<.07);
  assert(pcm(combined,.1,.3)>.02 && pcm(combined,.6,.9)===0 && pcm(combined,1.2,1.7)>.02);
  const editedPlayer=page.getByLabel('Edited video preview',{exact:true});
  await editedPlayer.evaluate(v=>{v.currentTime=.37});
  await page.waitForFunction(()=>Math.abs(Number(document.querySelector('#scissors-timeline').value)-2.37)<.02);
  await page.getByRole('button',{name:'Edit video track',exact:true}).click();
  await page.getByLabel('Clip 1 end time in seconds',{exact:true}).fill('4.5');
  assert.equal(await download.isDisabled(),true);
  assert.equal(await page.getByText('Ready to download',{exact:true}).count(),0);
  assert.equal(await page.getByRole('button',{name:'Last render',exact:true}).isVisible(),true);
  const newer=await save('newer.mp4','Selected ranges muted. Preview or download your MP4.','Cut & mute');
  assert(Math.abs(durationOf(newer)-2.5)<.07);
  await page.getByRole('button',{name:'Keep full video',exact:true}).click();
  assert.equal(await download.isDisabled(),true);
  const restored=await save('restored.mp4','Selected ranges muted. Preview or download your MP4.','Restore full video with mute');
  assert(Math.abs(durationOf(restored)-6)<.07);
  assert.equal(hash(restored),hash(source));
  assert(pcm(restored,2,2.3)>.02 && pcm(restored,2.6,2.9)===0 && pcm(restored,3.2,4)>.02);
  await page.getByRole('button',{name:'Edit video track',exact:true}).click();
  await page.getByRole('button',{name:'Add clip segment',exact:true}).click();
  await page.getByRole('button',{name:'Keep full video',exact:true}).click();
  assert.equal(await download.isEnabled(),true);
  assert.deepEqual(bad,[]);
  console.log({keyboardPicker:true,keyboardTimeline:true,videoAndAudioLaneSplit:true,playPause:true,markStartEnd:true,originalEdited:true,outputCursorSourceOffset:true,staleTrimDownloadBlocked:true,fullSourceRestorePreservesMute:true,combinedMuteFollowsSource:true,compactPx:390,desktopPx:1366,levels,mutedWhole:0,videoPacketHashes:'unchanged',outboundRequests:0});
}finally{
  await browser?.close();
  local?.server.close();
  await rm(temp,{recursive:true,force:true});
}
