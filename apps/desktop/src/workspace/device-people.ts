import type {WorkgroupDevice} from '../api/types';
import type {Workspace} from './model';

export function devicePersonId(data:Workspace,deviceId:string,memberId?:string|null):string {
  const explicit=data.deviceBindings?.find(binding=>binding.deviceId===deviceId);
  if(explicit)return explicit.personId;
  // Legacy IDs are preserved by the desktop import. Never match people by display name.
  return memberId&&data.people.some(person=>person.id===memberId)?memberId:'';
}

export function personAvatarId(data:Workspace,personId:string):string|undefined {
  const devices=new Set(data.deviceBindings?.filter(binding=>binding.personId===personId).map(binding=>binding.deviceId));
  return data.deviceAvatars?.slice().reverse().find(entry=>devices.has(entry.deviceId))?.avatarId;
}

export function deviceAvatarId(data:Workspace,deviceId:string,memberId?:string|null):string|undefined {
  const personId=devicePersonId(data,deviceId,memberId);
  return (personId?personAvatarId(data,personId):undefined)??data.deviceAvatars?.find(entry=>entry.deviceId===deviceId)?.avatarId;
}

export function workgroupDevicesByPerson(data:Workspace,devices:readonly WorkgroupDevice[]):Map<string,WorkgroupDevice[]> {
  const bindings=new Map(data.deviceBindings?.map(binding=>[binding.deviceId,binding.personId]));
  const personIds=new Set(data.people.map(person=>person.id));
  const byPerson=new Map<string,WorkgroupDevice[]>();
  for(const device of devices){
    const personId=bindings.get(device.device_id);
    if(!personId||!personIds.has(personId))continue;
    const entries=byPerson.get(personId);
    if(entries)entries.push(device);
    else byPerson.set(personId,[device]);
  }
  return byPerson;
}
