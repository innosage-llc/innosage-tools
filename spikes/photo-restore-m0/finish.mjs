// Private M0 port. Inputs: full output-size, interleaved, opaque RGB8.
function blur(input,w,h,r,passes){
 const a=new Float32Array(w*h),b=new Float32Array(w*h),d=2*r+1,f=Math.fround;
 for(let p=0;p<passes;p++){const s=p?b:input;
  for(let y=0;y<h;y++){let v=0,o=y*w;for(let k=-r;k<=r;k++)v=f(v+s[o+Math.min(w-1,Math.max(0,k))]);for(let x=0;x<w;x++){a[o+x]=v/d;v=f(v+f(s[o+Math.min(w-1,x+r+1)]-s[o+Math.max(0,x-r)]));}}
  for(let x=0;x<w;x++){let v=0;for(let k=-r;k<=r;k++)v=f(v+a[Math.min(h-1,Math.max(0,k))*w+x]);for(let y=0;y<h;y++){b[y*w+x]=v/d;v=f(v+f(a[Math.min(h-1,y+r+1)*w+x]-a[Math.max(0,y-r)*w+x]));}}
 }return b;
}
export function runFinish(original,high,w,h,plus=true){
 if(!Number.isSafeInteger(w*h)||w<1||h<1||original.length!==w*h*3||high.length!==original.length)throw RangeError('invalid RGB shape');
 const y=new Float32Array(w*h),yo=new Float32Array(w*h),f=Math.fround;
 const l=(a,i)=>f(f(f(f(.12)*a[i+2])+f(f(.62)*a[i+1]))+f(f(.26)*a[i]));
 for(let i=0;i<w*h;i++){y[i]=l(high,3*i);yo[i]=l(original,3*i);}
 const e=blur(y,w,h,1,2),br=blur(y,w,h,5,3),lo=blur(yo,w,h,5,3),out=new Uint8ClampedArray(original.length);
 for(let i=0;i<w*h;i++){
 const local=f(y[i]-br[i]),fine=f(y[i]-e[i]),res=f(lo[i]-br[i]),diff=Math.abs(f(y[i]-yo[i])+res);
 const gain=plus?6*Math.tanh(fine/15)+7*Math.tanh(local/33):2*Math.tanh(fine/12)+2.5*Math.tanh(local/31);
 const weight=(plus?.956:.52)*(1-.73*Math.max(0,Math.min(1,(diff-16)/30)));
 for(let k=i*3;k<i*3+3;k++)out[k]=Math.floor(Math.max(0,Math.min(255,original[k]+weight*(high[k]-original[k]+gain+.68*res)+.5)));
 }return out;
}
