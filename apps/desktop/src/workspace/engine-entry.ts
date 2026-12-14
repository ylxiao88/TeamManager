import {cellHistory} from './cell-history';
import {mutateWorkspace,mutationInput} from './domain';
import {importActivities,mergeSharedMarket,mergeWorkspace,projectWorkspaceForSharing,validateWorkspace} from './workspace-import';
import {applySync,prepareSync} from './sync-operation';
function checkCreatedIds(data:import('./model').Workspace){
  for(const rows of [data.tasks,data.projects,data.people,data.procurements,data.marketOpportunities??[]]){
    if(new Set(rows.map(row=>row.id)).size!==rows.length)throw Error('此前的新行已提交，请核对已有记录');
  }
}
declare const nativeUuid:()=>string;
declare const nativeSyncUuid:(seed:string)=>string;
// The embedded engine has no browser APIs. Workspace documents contain JSON values only.
Object.assign(globalThis,{crypto:{randomUUID:()=>nativeUuid()},structuredClone:(value:unknown)=>JSON.parse(JSON.stringify(value))});
Object.assign(globalThis,{workspaceEngine:(raw:string)=>{
  try{
    const input=JSON.parse(raw);let result:unknown;
    if(input.kind==='mutate'){
      const action=mutationInput.parse({revision:input.revision,action:input.action,payload:input.payload});
      let sequence=0;
      const uuid=input.createSeed?()=>nativeSyncUuid(input.createSeed+':'+sequence++):undefined;
      const next=mutateWorkspace(input.data,action.action,action.payload,input.actor,input.at,undefined,{knownDeviceIds:input.knownDeviceIds||[],actorPersonId:input.actorPersonId,uuid});
      if(uuid)checkCreatedIds(next.data);
      const cellChanges=cellHistory(input.data,next.data,action.action,action.payload as Record<string,unknown>);
      result={...next,activity:{...next.activity,...(cellChanges.length?{cellChanges}:{})}};
    }else if(input.kind==='prepare_sync'||input.kind==='apply_sync'){
      const operation=input.operation;
      const action=mutationInput.parse({revision:0,action:operation.action,payload:operation.payload});
      const execute=input.kind==='prepare_sync'?prepareSync:applySync;
      let sequence=0;
      const uuid=()=>nativeSyncUuid(`${input.seed}:${sequence++}`);
      Object.assign(globalThis,{crypto:{randomUUID:uuid}});
      const applied=execute(input.data,{...operation,action:action.action,payload:action.payload},input.actor,{knownDeviceIds:input.knownDeviceIds||[],actorPersonId:input.actorPersonId,uuid});
      if(!operation.payload?.id)checkCreatedIds(applied.data);
      result=applied;
    }else if(input.kind==='import')result={...mergeWorkspace(input.data,input.source,input.knownIds||[]),activities:importActivities(input.activities)};
    else if(input.kind==='validate')result=validateWorkspace(input.data);
    else if(input.kind==='share')result=projectWorkspaceForSharing(input.data);
    else if(input.kind==='share_local_market')result=mergeSharedMarket(input.data,input.local);
    else throw Error('不支持的桌面工作台动作');
    return JSON.stringify({ok:true,result});
  }catch(error){return JSON.stringify({ok:false,error:error instanceof Error?error.message:'工作台数据校验失败'});}
}});
