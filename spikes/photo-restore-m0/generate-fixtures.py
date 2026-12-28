from pathlib import Path
from PIL import Image,ImageDraw
import math
root=Path(__file__).resolve().parent/'fixtures';root.mkdir(exist_ok=True)
w,h=96,64
def plate():return Image.new("RGB",(w,h),(231,220,189))
portrait=plate();d=ImageDraw.Draw(portrait)
d.ellipse((32,6,64,46),fill=(172,119,82),outline=(82,57,41));d.pieslice((27,-1,67,33),180,355,fill=(58,41,48))
d.ellipse((40,23,43,26),fill=(35,31,29));d.ellipse((54,23,57,26),fill=(35,31,29));d.line((49,26,46,33,50,33),fill=(122,80,55));d.arc((40,29,56,39),0,160,fill=(116,60,62));d.polygon([(15,63),(27,47),(39,43),(50,49),(57,43),(72,49),(83,63)], fill=(49,87,104));portrait.save(root/'01-portrait.png')
im=plate();im.putdata([tuple(max(0,min(255,int(c+23*math.sin(.44*y+.61*x)+16*math.cos((x*x+2*y*y)*.01)))) for c in (110+25*(x%3),140-15*(y%2),125)) for y in range(h) for x in range(w)]);im.save(root/'02-texture.png')
im=plate();d=ImageDraw.Draw(im);d.text((4,3),'M0 / 42',fill='#172334');d.text((4,21),'Fine 12:57',fill='#784335');d.text((4,41),'H2O 09',fill='#01209a');im.save(root/'03-small-text.png')
land=plate();d=ImageDraw.Draw(land)
for y in range(h):d.line((0,y,w,y),fill=(117+y,176+y//2,220-y//4))
d.ellipse((66,4,78,16),fill='#ffe49a');d.polygon([(0,42),(16,23),(27,31),(46,13),(70,34),(80,24),(96,38),(96,59),(0,59)],fill='#537a80');d.polygon([(0,40),(19,36),(36,42),(62,32),(95,38),(95,64),(0,64)],fill='#619086');d.polygon([(0,64),(17,48),(48,47),(64,39),(67,39),(51,50),(26,55),(14,64)],fill='#c8dbe6')
land.save(root/'05-landscape.png');land.save(root/'04-compressed.jpg',quality=14,subsampling=2)
ex=Image.Exif();ex[274]=6;land.save(root/'06-orient6.jpg',exif=ex,quality=95)
