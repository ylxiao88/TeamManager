import {AVATAR_SIZE,isUploadedAvatar} from './avatar-value';
import {rasterDimensions} from './raster-dimensions';

export async function prepareAvatarUpload(file:File):Promise<string>{
  if(!['image/jpeg','image/png','image/webp'].includes(file.type))throw new Error('请选择 JPG、PNG 或 WebP 图片。');
  if(file.size>8*1024*1024)throw new Error('请选择 8 MB 以内的图片。');
  const image=new Image();
  const unreadable='无法读取图片，请换一张重试。';
  const bytes=new Uint8Array(await file.arrayBuffer());
  const dimensions=rasterDimensions(bytes,file.type);
  if(!dimensions?.width||!dimensions.height)throw new Error(unreadable);
  if(dimensions.width>6400||dimensions.height>6400||dimensions.width*dimensions.height>20_000_000){
    throw new Error('请选择宽高各不超过 6400 像素且总像素不超过 2000 万的图片。');
  }
  image.src=await new Promise<string>((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(String(reader.result));
    reader.onerror=()=>reject(new Error(unreadable));
    reader.readAsDataURL(new Blob([bytes],{type:file.type}));
  });
  await image.decode().catch(()=>{throw new Error(unreadable);});
  if(image.naturalWidth>6400||image.naturalHeight>6400)throw new Error('图片的宽和高均应在 6400 像素以内。');
  const canvas=document.createElement('canvas');
  canvas.width=canvas.height=AVATAR_SIZE;
  const context=canvas.getContext('2d');
  if(!context)throw new Error('暂时无法处理图片，请重试。');
  const edge=Math.min(image.naturalWidth,image.naturalHeight);
  context.fillStyle='#fff';
  context.fillRect(0,0,AVATAR_SIZE,AVATAR_SIZE);
  context.drawImage(image,(image.naturalWidth-edge)/2,(image.naturalHeight-edge)/2,edge,edge,0,0,AVATAR_SIZE,AVATAR_SIZE);
  for(const quality of [.86,.74,.62,.50,.38,.26,.16]){
    const value=canvas.toDataURL('image/jpeg',quality);
    if(isUploadedAvatar(value))return value;
  }
  throw new Error('无法压缩这张图片，请换一张重试。');
}
