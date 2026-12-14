import type {WorkgroupDevice} from '../api/types';
import {isAvatarValue} from './avatar-value';
import {devicePersonId} from './device-people';
import type {Workspace} from './model';

type OfficeActor={id:string;name:string;avatar:string};
export type OfficeRoster={actors:OfficeActor[];viewerId:string};

export function officeRoster(data:Workspace,devices:WorkgroupDevice[],ownDevice:string,ownAvatar?:string):OfficeRoster{
  const actors=new Map<string,OfficeActor>();
  const peopleById=new Map(data.people.map(person=>[person.id,person]));
  const devicesById=new Map(devices.map(device=>[device.device_id,device]));
  const avatarByDevice=new Map(data.deviceAvatars?.map(entry=>[entry.deviceId,entry.avatarId]));
  if(ownDevice&&isAvatarValue(ownAvatar))avatarByDevice.set(ownDevice,ownAvatar);
  let viewerId='';
  for(const [deviceId,avatar] of avatarByDevice){
    const device=devicesById.get(deviceId);
    if(device?.revoked||(!device&&deviceId!==ownDevice)||!isAvatarValue(avatar))continue;
    const personId=devicePersonId(data,deviceId,device?.member_id);
    const person=peopleById.get(personId);
    const name=person?.name?.trim();
    if(!person||!name||person.deletedAt||person.active===false)continue;
    const id='person:'+person.id;
    actors.set(id,{id,name,avatar});
    if(deviceId===ownDevice)viewerId=id;
  }
  const ownPersonId=devicePersonId(data,ownDevice,devicesById.get(ownDevice)?.member_id);
  if(!viewerId&&ownPersonId&&actors.has('person:'+ownPersonId))viewerId='person:'+ownPersonId;
  if(viewerId&&isAvatarValue(ownAvatar)){
    const actor=actors.get(viewerId);
    if(actor)actor.avatar=ownAvatar;
  }
  return {actors:[...actors.values()].sort((a,b)=>a.id.localeCompare(b.id)),viewerId};
}

