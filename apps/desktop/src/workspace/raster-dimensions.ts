export type RasterDimensions={width:number;height:number};

export function jpegFrame(bytes:Uint8Array): (RasterDimensions&{baseline:boolean;scanStart:number})|undefined{
  if(bytes[0]!==255||bytes[1]!==216)return;
  const word=(offset:number)=>bytes[offset]*256+bytes[offset+1];
  let position=2,frame:(RasterDimensions&{baseline:boolean})|undefined;
  while(position+4<bytes.length){
    if(bytes[position++]!==255)return;
    while(bytes[position]===255)position++;
    const marker=bytes[position++],length=word(position);
    if(!Number.isFinite(length)||length<2||position+length>bytes.length)return;
    if(marker===218)return frame&&{...frame,scanStart:position+length};
    if(marker>=192&&marker<=207&&![196,200,204].includes(marker)){
      if(frame||length<11||bytes[position+2]!==8)return;
      frame={height:word(position+3),width:word(position+5),baseline:marker===192};
    }
    position+=length;
  }
}

function pngDimensions(bytes:Uint8Array,view:DataView):RasterDimensions|undefined{
  if(bytes.length<33||view.getUint32(0)!==0x89504e47||view.getUint32(4)!==0x0d0a1a0a||
    view.getUint32(8)!==13||view.getUint32(12)!==0x49484452)return;
  const dimensions={width:view.getUint32(16),height:view.getUint32(20)};
  // Animated PNG declares its animation before the image-data chunks.
  for(let offset=33;offset+12<=bytes.length;){
    const size=view.getUint32(offset),type=view.getUint32(offset+4);
    if(offset+12+size>bytes.length||type===0x6163544c)return;
    if(type===0x49444154)return dimensions;
    offset+=12+size;
  }
}

function webpDimensions(bytes:Uint8Array,view:DataView):RasterDimensions|undefined{
  if(bytes.length<25||view.getUint32(0)!==0x52494646||view.getUint32(8)!==0x57454250||
    view.getUint32(4,true)+8!==bytes.length)return;
  let canvas:RasterDimensions|undefined;
  for(let offset=12;offset+8<=bytes.length;){
    const type=view.getUint32(offset),length=view.getUint32(offset+4,true),start=offset+8;
    if(start+length>bytes.length)return;
    let dimensions:RasterDimensions|undefined;
    if(type===0x56503858){
      if(offset!==12||length!==10||bytes[start]&2)return;
      const size=(pos:number)=>1+bytes[pos]+bytes[pos+1]*256+bytes[pos+2]*65536;
      canvas={width:size(start+4),height:size(start+7)};
    }
    if(type===0x56503820){
      if(length<10||bytes[start]&1||bytes[start+3]!==0x9d||bytes[start+4]!==1||bytes[start+5]!==0x2a)return;
      dimensions={width:view.getUint16(start+6,true)&0x3fff,height:view.getUint16(start+8,true)&0x3fff};
    }
    if(type===0x5650384c){
      if(length<5||bytes[start]!==0x2f)return;
      const bits=view.getUint32(start+1,true);
      dimensions={width:(bits&0x3fff)+1,height:(bits>>>14&0x3fff)+1};
    }
    if(dimensions)return !canvas||dimensions.width===canvas.width&&dimensions.height===canvas.height?dimensions:undefined;
    offset=start+length+(length&1);
  }
}

export function rasterDimensions(bytes:Uint8Array,type:string):RasterDimensions|undefined{
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if(type==='image/jpeg')return jpegFrame(bytes);
  if(type==='image/png')return pngDimensions(bytes,view);
  if(type==='image/webp')return webpDimensions(bytes,view);
}
