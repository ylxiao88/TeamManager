import {createContext,useCallback,useContext,useEffect,useMemo,useRef,useState} from 'react';
import type {Workspace} from './model';
import {emptyWorkspace} from './model';
import {showInfo} from './dialogs';
import {changeTableCell,changeTableColumn,emptyTableFields,tableFieldsSchema,tableRowKey,type BusinessTable,type ColumnChange} from './table-fields';
import {taskRelationResolver,type TaskCustomColumn,type TaskCustomValue} from './task-custom-fields';
import {runDraftSave} from './shared-draft';
import {useDraftBinding} from './draft-session';

type Runtime={
  data:Workspace;revision:number;groupScope:string;supported:boolean;canManage:boolean;busy:boolean;editing:boolean;
  act:(action:string,payload:Record<string,unknown>,revision:number)=>Promise<boolean>;
  onEditingChange:(editing:boolean)=>void;
};

export const WorkspaceFieldRuntime=createContext<Runtime|null>(null);
export type ColumnRow={id:string;label:string;childId?:string;readOnly?:boolean};
type CellDraft={
  key:string;label:string;revision:number;original:TaskCustomValue;value:TaskCustomValue;
  row:ColumnRow;column:TaskCustomColumn;
  saving:boolean;failed:boolean;
};
const emptyData=emptyWorkspace();

function readLocalFields(key:string){
  try{
    const json=localStorage.getItem(key);
    return json?tableFieldsSchema.parse(JSON.parse(json)):emptyTableFields();
  }catch{return emptyTableFields();}
}

export function useTableFieldSource(scope:string,table?:BusinessTable){
  const runtime=useContext(WorkspaceFieldRuntime);
  const shared=table&&runtime?{table,runtime}:null;
  const data=runtime?.data??emptyData;
  const resolveRelation=useMemo(()=>taskRelationResolver(data),[data]);
  const storageKey=`teammanager:table-local-fields:v1:${runtime?.groupScope||'local'}:${scope}`;
  const [local,setLocal]=useState(()=>({key:storageKey,fields:shared?emptyTableFields():readLocalFields(storageKey)}));
  const [draft,setDraft]=useState<CellDraft|null>(null);
  const [editorKey,setEditorKey]=useState<string|null>(null);
  const active=useRef<CellDraft|null>(null);
  const submitting=useRef(false);
  const fields=shared?(shared.runtime.data.tableFields?.[shared.table]??emptyTableFields()):local.key===storageKey?local.fields:readLocalFields(storageKey);
  const onEditingChange=runtime?.onEditingChange;
  useEffect(()=>()=>{if(active.current)onEditingChange?.(false);},[onEditingChange]);
  const populated=useMemo(()=>new Set(Object.values(fields.cells).flatMap(values=>Object.keys(values))),[fields.cells]);
  const updateLocal=(build:()=>typeof fields)=>{
    try{
      const next=build();
      localStorage.setItem(storageKey,JSON.stringify(next));
      setLocal({key:storageKey,fields:next});
      return true;
    }catch(error){showInfo(error instanceof Error?error.message:'本机未能保存');return false;}
  };
  const replaceDraft=(next:CellDraft|null)=>{
    active.current=next;
    setDraft(next);
  };
  const finish=()=>{
    replaceDraft(null);
    runtime?.onEditingChange(false);
  };
  const persisted=useDraftBinding<TaskCustomValue>(table,'all',{
    matches:entry=>entry.field.startsWith('custom:')&&!active.current,
    restore:entry=>{
      if(!entry.column)return;
      const column=entry.column as TaskCustomColumn;
      const row={id:entry.rowId,childId:entry.childId,label:entry.rowId};
      const key=JSON.stringify([tableRowKey(row.id,row.childId),column.id]);
      const next={key,row,column,label:`编辑${column.config.title}`,value:entry.value,original:entry.original,revision:entry.revision,saving:false,failed:false};
      replaceDraft(next);track(next);
      runtime?.onEditingChange(true);
    },
    discard:finish,
  });
  const track=(current:CellDraft)=>persisted.track({rowId:current.row.id,childId:current.row.childId,field:`custom:${current.column.id}`,
    revision:current.revision,original:current.original,value:current.value,column:current.column});
  const begin=(key:string,label:string,value:TaskCustomValue,row:ColumnRow,column:TaskCustomColumn)=>{
    if(active.current||runtime?.busy||runtime?.editing)return false;
    const next={key,label,value,original:value,revision:runtime?.revision??0,saving:false,failed:false,row,column};
    replaceDraft(next);track(next);
    runtime?.onEditingChange(true);
    return true;
  };
  const attachEditor=useCallback((key:string)=>{
    setEditorKey(key);
    return ()=>setEditorKey(current=>current===key?null:current);
  },[]);
  const update=(key:string,value:TaskCustomValue)=>{
    if(active.current?.key===key&&!submitting.current){
      const next={...active.current,value,failed:false};
      replaceDraft(next);track(next);
    }
  };
  const cancel=(key:string)=>{
    if(active.current?.key===key&&!submitting.current)persisted.cancel();
  };
  const canManage=!shared||shared.runtime.supported&&shared.runtime.canManage;
  return {
    fields,resolveRelation,editing:draft?.key??null,draft,editorKey,attachEditor,begin,update,cancel,
    canManage,canEdit:!shared||shared.runtime.supported,busy:!!runtime?.busy,
    changeColumn:async(change:ColumnChange)=>{
      if(shared)return canManage&&shared.runtime.act('change_table_column',{table:shared.table,change},shared.runtime.revision);
      return updateLocal(()=>changeTableColumn(fields,change,()=>crypto.randomUUID(),[],resolveRelation).fields);
    },
    saveCell:async(key:string,row:ColumnRow,columnId:string)=>{
      const current=active.current;
      if(current?.key!==key||submitting.current||runtime?.busy)return false;
      const {original,value,revision}=current;
      if(JSON.stringify(original)===JSON.stringify(value)){
        persisted.cancel();
        return true;
      }
      if(row.readOnly||fields.columns.find(column=>column.id===columnId)?.config.kind!==current.column.config.kind){
        replaceDraft({...current,failed:true});
        return false;
      }
      let saved=false;
      await runDraftSave(submitting,saving=>{
        if(!saving&&saved){persisted.finish();finish();}
        else replaceDraft({...current,saving,failed:!saving});
      },async()=>{
        try{
          saved=shared
            ? shared.runtime.supported&&await shared.runtime.act('set_table_cell',{
              table:shared.table,id:row.id,...(row.childId?{childId:row.childId}:{}),columnId,value,
            },revision)
            : updateLocal(()=>changeTableCell(data,fields,tableRowKey(row.id,row.childId),columnId,value));
        }catch(error){
          showInfo(error instanceof Error?error.message:'未能保存，请重试');
        }
      });
      return saved;
    },
    populated,
  };
}

export type TableFieldSource=ReturnType<typeof useTableFieldSource>;
