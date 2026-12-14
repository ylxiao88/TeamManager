import {useState,type ReactNode} from 'react';
import {Columns3} from 'lucide-react';
import {showInfo} from './dialogs';
import {isCustomColumnId,readColumnSettings,writeColumnSettings,type TableColumnSettings} from './table-columns';
import './column-settings.css';

export function TableToolbar({children,searchBox,disabled,onSettings}:{children?:ReactNode;searchBox?:ReactNode;disabled?:boolean;onSettings?:()=>void}){
  return <div className={`tm-table-tools-row${searchBox?' has-search':''}`}>
    {searchBox}
    {children&&<div className="tm-table-tools-extra">{children}</div>}
    {onSettings&&<div className="tm-table-tools"><button className="tm-button primary" type="button" aria-haspopup="dialog" disabled={disabled} onClick={onSettings}><Columns3 size={14} aria-hidden="true"/>表格设置</button></div>}
  </div>;
}

export function ColumnSettingsGrid({children}:{children:ReactNode}){
  return <div className="tm-column-settings-scroll">
    <table className="tm-column-settings-grid" aria-label="表格设置列表">
      <thead><tr><th scope="col">显示</th><th scope="col">表头</th><th scope="col">类型与格式</th><th scope="col">文字对齐</th><th scope="col" className="tm-column-settings-operations">操作</th></tr></thead>
      <tbody>{children}</tbody>
    </table>
  </div>;
}

export function useColumnPreferences(scope:string,builtins:readonly string[]){
  const storageKey=`teammanager:table-column-settings:v2:${scope}`;
  const legacyKey=`teammanager:table-column-titles:v1:${scope}`;
  const read=()=>readColumnSettings(storageKey,id=>builtins.includes(id)||isCustomColumnId(id),legacyKey);
  const [saved,setSaved]=useState(()=>({key:storageKey,settings:read()}));
  const settings=saved.key===storageKey?saved.settings:read();
  const saveSettings=(next:TableColumnSettings)=>{
    setSaved({key:storageKey,settings:next});
    try{writeColumnSettings(storageKey,next);}
    catch{showInfo('表格设置已更新，本机未能保存。');}
  };
  return {settings,saveSettings};
}
