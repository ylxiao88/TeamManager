import {Select} from 'antd';
import type {Workspace} from './model';
import {devicePersonId} from './device-people';

export default function DevicePersonSelect({data,deviceId,memberId,deviceName,busy,selfChoice=false,onChange}:{data:Workspace;deviceId:string;memberId?:string|null;deviceName:string;busy:boolean;selfChoice?:boolean;onChange:(personId:string)=>void}){
  const selected=devicePersonId(data,deviceId,memberId);
  const claimed=selfChoice?new Set(data.deviceBindings?.map(link=>link.personId)):null;
  const options=data.people.filter(person=>person.id===selected||(!person.deletedAt&&(!claimed||(person.active&&!claimed.has(person.id)))));
  return <Select aria-label={selfChoice?'选择本人姓名':`关联人员：${deviceName}`} style={{width:'100%'}} value={selected||undefined} placeholder={selfChoice?'请选择本人姓名':''} disabled={busy} allowClear={!selfChoice} showSearch optionFilterProp="label"
    options={options.map(person=>({value:person.id,label:person.name+(person.deletedAt?'（已删除）':''),detail:[person.department,person.role,person.email||person.id.slice(-12)].filter(Boolean).join(' · ')}))}
    optionRender={option=><div><div>{option.label}</div><small title={String(option.value)} style={{color:'#98a2b3'}}>{option.data.detail}</small></div>}
    onChange={value=>onChange(value||'')}/>;
}
