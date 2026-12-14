import {z} from 'zod';
import type {MarketOpportunity,Workspace} from './model.ts';

const uuid=z.string().uuid(),text=(n:number)=>z.string().trim().max(n);
const fields={customer:text(120).min(1,'请填写需求方'),importance:z.number().int().min(1).max(5),requirement:text(10000).min(1,'请填写需求'),status:text(5000),counterpart:text(2000),requirementIncomplete:z.boolean().default(false)};
export const marketInput=z.object({...fields,id:uuid.optional(),afterMarketId:uuid.optional(),ownerIds:z.array(uuid).max(200).transform(v=>[...new Set(v)])});
export const marketImportInput=z.object({rows:z.array(z.object({...fields,sourceKey:text(200).min(1),ownerNames:z.array(text(120).min(1)).max(200)})).min(1).max(200)});
export function changeMarket(data:Workspace,action:string,payload:unknown,at:string,fail:(message:string)=>never,createId:()=>string):{target:string;id?:string}{
  if(action==='save_market'){
    const parsed=marketInput.safeParse(payload);if(!parsed.success)return fail(parsed.error.issues[0]?.message||'市场信息格式无效');
    const {afterMarketId,...input}=parsed.data,list=data.marketOpportunities||[];
    const previous=input.id?list.find(x=>x.id===input.id):undefined;
    if(input.id&&!previous)return fail('市场信息不存在');if(previous?.deletedAt)return fail('市场信息已删除，请先恢复');
    const anchor=afterMarketId?list.find(x=>x.id===afterMarketId&&!x.deletedAt):undefined;
    if(afterMarketId&&!anchor)return fail('插入位置不存在或已删除');if(anchor&&previous)return fail('插入位置仅用于新建市场信息');
    if(input.ownerIds.some(id=>!data.people.some(p=>p.id===id)))return fail('负责人不存在，请刷新人员列表');
    if(input.ownerIds.some(id=>data.people.find(p=>p.id===id)?.deletedAt&&!previous?.ownerIds.includes(id)))return fail('人员已删除，请先恢复人员或选择其他人员');
    const saved:MarketOpportunity={...input,id:previous?.id||createId(),createdAt:previous?.createdAt||at,updatedAt:at};
    if(previous)Object.assign(previous,saved);
    else if(anchor?.pinned){
      const firstUnpinned=list.findIndex(item=>!item.pinned&&!item.deletedAt);
      list.splice(firstUnpinned<0?list.length:firstUnpinned,0,saved);
    }else if(anchor)list.splice(list.indexOf(anchor)+1,0,saved);
    else list.push(saved);
    data.marketOpportunities=list;return {target:input.customer,id:saved.id};
  }
  if(action==='set_market_pin'){
    const parsed=z.object({id:uuid,pinned:z.boolean()}).strict().safeParse(payload);
    if(!parsed.success)return fail('市场置顶信息无效');
    const item=data.marketOpportunities?.find(row=>row.id===parsed.data.id);
    if(!item)return fail('市场信息不存在');
    if(item.deletedAt)return fail('市场信息已删除，请先恢复');
    if(parsed.data.pinned)item.pinned=true;
    else delete item.pinned;
    return {target:item.customer,id:item.id};
  }
  if(action==='delete_market'||action==='restore_market'){
    const parsed=z.object({id:uuid}).safeParse(payload);if(!parsed.success)return fail('市场信息标识无效');
    const item=data.marketOpportunities?.find(x=>x.id===parsed.data.id);if(!item)return fail('市场信息不存在');
    if(action==='delete_market'){if(item.deletedAt)return fail('市场信息已删除');item.deletedAt=at;}
    else{if(!item.deletedAt)return fail('市场信息未删除');delete item.deletedAt;}
    item.updatedAt=at;return {target:item.customer,id:item.id};
  }
  const parsed=marketImportInput.safeParse(payload);if(!parsed.success)return fail(parsed.error.issues[0]?.message||'市场导入格式无效');
  const rows=parsed.data.rows,keys=new Set(rows.map(r=>r.sourceKey));if(keys.size!==rows.length)return fail('导入条目标识重复');
  const list=data.marketOpportunities||[];let imported=0;
  for(const {sourceKey,ownerNames,...input} of rows){
    // A source key remains reserved after deletion and after user edits. Never overwrite it on re-import.
    if(list.some(x=>x.sourceKey===sourceKey))continue;
    const ownerIds:string[]=[];
    for(const name of [...new Set(ownerNames)]){
      const matches=data.people.filter(p=>p.name===name);if(matches.length>1)return fail(`负责人“${name}”存在重名，请先核对人员`);
      let person=matches[0];if(person?.deletedAt)return fail(`负责人“${name}”已删除，请先恢复人员`);if(!person){person={id:createId(),name,role:'',department:'',email:'',active:true};data.people.push(person);}
      ownerIds.push(person.id);
    }
    list.push({...input,sourceKey,ownerIds,id:createId(),createdAt:at,updatedAt:at});imported++;
  }
  data.marketOpportunities=list;return {target:`市场开发：新增${imported}条，跳过${rows.length-imported}条`};
}
