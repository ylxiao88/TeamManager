"use client";
import type {Snapshot} from './model';

export type AccountDraft={accountEmail?:string;accountUserId?:string;accountAction?:'link_current'|'unlink'};
export default function PersonAccountFields({draft,viewer,busy=false,form,autoFocus=false,onPatch}:{draft:AccountDraft;viewer:Snapshot['viewer'];busy?:boolean;form?:string;autoFocus?:boolean;onPatch:(value:Partial<AccountDraft>)=>void}){
  const linked=!!draft.accountUserId&&draft.accountAction!=='unlink';
  const matches=!draft.accountEmail||draft.accountEmail.trim().toLowerCase()===viewer.email.toLowerCase();
  return <div className="people-account-editor">
    <input className="tm-input" aria-label="关联账号邮箱" placeholder="账号登录邮箱，可选" type="email" maxLength={254} form={form} disabled={busy||linked} autoFocus={autoFocus&&!draft.accountUserId} value={draft.accountEmail||''} onChange={e=>onPatch({accountEmail:e.target.value,accountAction:draft.accountUserId?'unlink':undefined})}/>
    <div className="people-account-actions">
      <button className="tm-button" type="button" form={form} disabled={busy||!!draft.accountUserId||!viewer.userId||!viewer.email||!matches} title={!viewer.email?'本机设备身份不能验证云端账号，可先填写邮箱预留关联':matches?`关联当前登录账号：${viewer.email}`:'请使用待关联邮箱对应的账号登录'} onClick={()=>onPatch({accountEmail:viewer.email,accountAction:'link_current'})}>{draft.accountAction==='link_current'?'已选择当前账号':'关联当前账号'}</button>
      <button className="tm-button" type="button" form={form} autoFocus={autoFocus&&!!draft.accountUserId} disabled={busy||!draft.accountUserId} onClick={()=>onPatch({accountAction:'unlink'})}>{draft.accountAction==='unlink'?'已安排解除关联':'解除关联'}</button>
    </div>
  </div>;
}
