import {isAvatarId} from './avatar-options.ts';
import {jpegFrame} from './raster-dimensions.ts';

export const AVATAR_SIZE=96;
const jpegPrefix='data:image/jpeg;base64,';
const maxAvatarLength=5500;
const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

// Shared avatars are small, self-contained raster images. Check the JPEG frame before storing it.
export function isUploadedAvatar(value:unknown):value is string{
  if(typeof value!=='string'||value.length>maxAvatarLength||!value.startsWith(jpegPrefix))return false;
  const encoded=value.slice(jpegPrefix.length);
  if(!encoded||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded))return false;
  const padding=encoded.endsWith('==')?2:encoded.endsWith('=')?1:0;
  const bytes=new Uint8Array(encoded.length/4*3-padding);
  for(let source=0,target=0;source<encoded.length;source+=4){
    const a=alphabet.indexOf(encoded[source]),b=alphabet.indexOf(encoded[source+1]);
    const c=Math.max(0,alphabet.indexOf(encoded[source+2])),d=Math.max(0,alphabet.indexOf(encoded[source+3]));
    bytes[target++]=a<<2|b>>4;
    if(target<bytes.length)bytes[target++]=b<<4|c>>2;
    if(target<bytes.length)bytes[target++]=c<<6|d;
  }
  const frame=jpegFrame(bytes);
  if(!frame?.baseline||frame.width!==AVATAR_SIZE||frame.height!==AVATAR_SIZE)return false;
  for(let position=frame.scanStart;position<bytes.length-1;position++){
    if(bytes[position]!==255)continue;
    const marker=bytes[++position];
    if(marker===217)return position===bytes.length-1&&position>frame.scanStart+1;
    if(marker!==0&&(marker<208||marker>215))return false;
  }
  return false;
}

export function isAvatarValue(value:unknown):value is string{
  return typeof value==='string'&&(isAvatarId(value)||isUploadedAvatar(value));
}
