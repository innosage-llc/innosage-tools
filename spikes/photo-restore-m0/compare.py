"""Compare same-format native and WebGPU 2x outputs on synthetic M0 fixtures.
Reports exact pixel error stats and visual contact sheets at unscaled 100% crops.
No numerical threshold substitutes for human perceptual review."""
import argparse, math,json, hashlib 
from pathlib import Path
from PIL import Image, ImageDraw, ImageChops,ImageStat
def digest(p):return hashlib.sha256(p.read_bytes()).hexdigest()
def run(desktop,browser,out):
 out.mkdir(parents=True,exist_ok=True)
 rows=[]
 fns=sorted(p.name for p in desktop.glob('*_2x_*.png'))
 if len(fns)!=12:raise ValueError('expected 12 reference PNGs')
 sheet=Image.new('RGB',(660,125*len(fns)),(248,247,244));d=ImageDraw.Draw(sheet)
 for n,f in enumerate(fns):
  ref=desktop/f; other=browser/f
  with Image.open(ref) as ia,Image.open(other) as ib:
   a=ia.convert('RGB');b=ib.convert('RGB')
  if a.size!=b.size:raise ValueError(f+' dimension mismatch '+str([a.size,b.size]))
  delta=ImageChops.difference(a,b);hist=[sum(delta.histogram()[k::256]) for k in range(256)]
  cnt=sum(hist);mae=sum(k*x for k,x in enumerate(hist))/cnt;mse=sum(k*k*x for k,x in enumerate(hist))/cnt
  p99=next(i for i in range(256) if sum(hist[:i+1])>=cnt*.99)
  rows.append(dict(file=f,dimensions=a.size,reference_sha256=digest(ref),browser_sha256=digest(other),rgb_mae=round(mae,4),psnr_db=round(10*math.log10(255**2/mse),3) if mse else None,p99_abs_error=p99,max_abs_error=max(k for k,x in enumerate(hist) if x)))
  w,h=a.size;box=((w-144)//2,(h-82)//2,(w-144)//2+144,(h-82)//2+82)
  if w<144:box=(0,(h-82)//2,w,(h-82)//2+82)
  y=n*125;d.text((8,y+3),f,fill='#222');d.text((8,y+21),'V0.2 / native',fill='#333');d.text((174,y+21),'Browser',fill='#333');d.text((340,y+21),'Difference x4',fill='#333');d.text((505,y+21),'Export dimensions',fill='#333')
  sheet.paste(a.crop(box),(8,y+39));sheet.paste(b.crop(box),(174,y+39));sheet.paste(delta.crop(box).point(lambda x:min(255,x*4)),(340,y+39));d.text((505,y+50),str(a.size),fill='#333')
 (out/'quality-comparison.json').write_text(json.dumps(rows,indent=2)+'\n')
 sheet.save(out/'100pct-crops.png')
 return rows
if __name__=='__main__':
 p=argparse.ArgumentParser();p.add_argument('native',type=Path);p.add_argument('browser',type=Path);p.add_argument('out',type=Path);args=p.parse_args();print(json.dumps(run(args.native,args.browser,args.out),indent=2))
