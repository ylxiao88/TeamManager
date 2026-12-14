import {useLayoutEffect,useRef} from 'react';
import {draftEditorKey,requestSaveOnBlur} from './shared-draft';
import {TaskCustomFieldEditor,TaskCustomFieldValue} from './TaskCustomField';
import TableSaveStatus from './TableSaveStatus';
import {tableRowKey} from './table-fields';
import type {TaskCustomColumn} from './task-custom-fields';
import type {ColumnRow,TableFieldSource} from './TableFieldSource';

export function CustomTableCell({row,column,source,disabled}:{row:ColumnRow;column:TaskCustomColumn;source:TableFieldSource;disabled?:boolean}){
  const rowKey=tableRowKey(row.id,row.childId);
  const key=JSON.stringify([rowKey,column.id]);
  const value=source.fields.cells[rowKey]?.[column.id]??null;
  const draft=source.draft?.key===key?source.draft:null;
  const attachEditor=source.attachEditor;
  const editing=!!draft;
  useLayoutEffect(()=>editing?attachEditor(key):undefined,[editing,attachEditor,key]);
  const form=useRef<HTMLFormElement>(null);
  const canEdit=!row.readOnly&&source.canEdit;
  const locked=!!disabled||!!source.editing;
  const label=`编辑${column.config.title}：${row.label}`;
  const begin=()=>{
    if(!locked&&canEdit)source.begin(key,label,value,row,column);
  };
  return draft?<form ref={form} className="tt-cell-editor" aria-label={label} onClick={event=>event.stopPropagation()}
    onSubmit={event=>{event.preventDefault();void source.saveCell(key,row,column.id);}}
    onBlur={event=>{
      const editor=event.currentTarget;
      requestSaveOnBlur(editor,node=>editor.contains(node),event.relatedTarget,()=>source.busy||draft.saving||draft.failed);
    }}
    onKeyDown={event=>draftEditorKey(event,()=>source.cancel(key),()=>form.current?.requestSubmit())}>
    <TaskCustomFieldEditor column={draft.column} value={draft.value} resolveRelation={source.resolveRelation}
      autoFocus disabled={source.busy||draft.saving} onChange={next=>source.update(key,next)}/>
    {(draft.column.config.kind!==column.config.kind||JSON.stringify(value)!==JSON.stringify(draft.original))&&<small role="status">团队已更新此字段，当前输入已保留</small>}
    <TableSaveStatus saving={draft.saving} failed={draft.failed}/>
    {draft.failed&&<button className="tm-button" type="submit" disabled={source.busy||draft.saving}>重试保存</button>}
  </form>:<div className="tt-editable-cell" role={canEdit?'button':undefined} tabIndex={canEdit&&!locked?0:undefined}
    aria-label={canEdit?label:undefined} aria-disabled={canEdit&&locked||undefined}
    data-table-text-input={canEdit&&column.config.kind==='text'?'':undefined}
    data-table-edit-immediate={canEdit&&['date','date_range','select','relation','checkbox'].includes(column.config.kind)?'':undefined}
    onClick={event=>{if(canEdit){event.stopPropagation();begin();}}} onDoubleClick={event=>{if(canEdit){event.stopPropagation();begin();}}}
    onKeyDown={event=>{if(event.target===event.currentTarget&&canEdit&&(event.key==='Enter'||event.key==='F2')){event.preventDefault();begin();}}}>
    <TaskCustomFieldValue column={column} value={value} resolveRelation={source.resolveRelation}/>
  </div>;
}

export function UnavailableCustomDraft({source}:{source:TableFieldSource}){
  const draft=source.draft;
  if(!draft||source.editorKey===draft.key)return null;
  const content=typeof draft.value==='string'?draft.value:draft.value===null?'':JSON.stringify(draft.value);
  return <div className="tm-warning">
    <p role="status">正在编辑的行或列已不可见，输入仍保留。</p>
    <textarea className="tm-textarea" aria-label={`${draft.label}的未保存内容`} value={content} readOnly rows={2}/>
    <button type="button" className="tm-button" disabled={draft.saving} onClick={()=>source.cancel(draft.key)}>放弃草稿</button>
  </div>;
}
