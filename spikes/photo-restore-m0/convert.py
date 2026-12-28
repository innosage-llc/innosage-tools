"""Private-only conversion of upstream x4plus checkpoint into ONNX, x4 architecture."""
import hashlib
from pathlib import Path
import torch
from torch import nn
from torch.nn import functional as F
from onnx import load, checker
class Dense(nn.Module):
    def __init__(self):
        super().__init__()
        for i in range(1,6):
            setattr(self,'conv'+str(i),nn.Conv2d(64+32*(i-1),32 if i<5 else 64,3,1,1))
    def forward(self,x):
        ls=[x]
        for i in range(1,5):
            ls.append(F.leaky_relu(getattr(self,'conv'+str(i))(torch.cat(ls,1)),.2))
        return x+.2*self.conv5(torch.cat(ls,1))
class RRDB(nn.Module):
    def __init__(self):
        super().__init__()
        self.rdb1=Dense(); self.rdb2=Dense(); self.rdb3=Dense()
    def forward(self,x):
        return x+.2*self.rdb3(self.rdb2(self.rdb1(x)))
class RRDBNet(nn.Module):
    def __init__(self):
        super().__init__()
        self.conv_first=nn.Conv2d(3,64,3,1,1)
        self.body=nn.Sequential(*(RRDB() for _ in range(23)))
        for n in ('conv_body','conv_up1','conv_up2','conv_hr'):
            setattr(self,n,nn.Conv2d(64,64,3,1,1))
        self.conv_last=nn.Conv2d(64,3,3,1,1)
    def forward(self,x):
        a=self.conv_first(x)
        a=a+self.conv_body(self.body(a))
        a=F.leaky_relu(self.conv_up1(F.interpolate(a,scale_factor=2,mode='nearest')),.2)
        a=F.leaky_relu(self.conv_up2(F.interpolate(a,scale_factor=2,mode='nearest')),.2)
        return self.conv_last(F.leaky_relu(self.conv_hr(a),.2))
p=Path('RealESRGAN_x4plus.pth')
assert hashlib.sha256(p.read_bytes()).hexdigest()=='4fa0d38905f75ac06eb49a7951b426670021be3018265fd191d2125df9d682f1'
torch.set_num_threads(2)
a=RRDBNet()
a.load_state_dict(torch.load(p,map_location='cpu',weights_only=True)['params_ema'],strict=True)
a.eval()
torch.onnx.export(a, torch.zeros(1,3,16,16), 'x4plus.onnx', input_names=['data'],output_names=['output'],dynamic_axes={'data':{2:'height',3:'width'},'output':{2:'height4',3:'width4'}},opset_version=17,dynamo=False)
m=load('x4plus.onnx'); checker.check_model(m)
print('Exported:',len(m.graph.node),'nodes;',len(m.graph.initializer),'weights;',Path('x4plus.onnx').stat().st_size,'bytes')
print('sha256',hashlib.sha256(Path('x4plus.onnx').read_bytes()).hexdigest())
