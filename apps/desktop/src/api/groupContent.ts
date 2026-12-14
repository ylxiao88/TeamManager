import {call} from './client';
import type {Snapshot} from '../workspace/model';
import type {Dispatch} from '../workspace/dispatch';

export type SharedData = Omit<Snapshot,'viewer'> & {peerOperations?:boolean;revisionAt?:string|null;marketPin?:boolean;taskRisk?:boolean;taskCustomFields?:boolean;tableFields?:boolean;projectType?:boolean;planningTools?:boolean;dispatches?:boolean;dispatchExecution?:boolean;dispatchInlineExecution?:boolean;dispatchMultipleOwners?:boolean;dispatchArchive?:boolean;dispatchRowActions?:boolean;dispatchEditDetails?:boolean;dispatchDeadlineEdit?:boolean;tableInsertAt?:boolean;taskInsertBefore?:boolean;deletedDispatches?:Dispatch[];dailyRevision?:{date:string;sequence:number}|null};
export type SharedStatus = {enabled:boolean; snapshot:SharedData|null;peerOperations?:boolean;offlineEdits?:boolean;deviceAvatars?:boolean;customAvatars?:boolean;selfBinding?:boolean;marketPin?:boolean;dailyVersion?:boolean;taskRisk?:boolean;taskCustomFields?:boolean;tableFields?:boolean;projectType?:boolean;planningTools?:boolean;dispatches?:boolean;dispatchExecution?:boolean;dispatchInlineExecution?:boolean;dispatchMultipleOwners?:boolean;dispatchArchive?:boolean;dispatchRowActions?:boolean;dispatchEditDetails?:boolean;dispatchDeadlineEdit?:boolean;tableInsertAt?:boolean;taskInsertBefore?:boolean};
export type UpdateOffer = {version:string;size:number;digest:string};
export type WorkspaceSyncDiagnostics={
  queuedLocal:number;queuedRelay:number;lastSuccessfulConfirmationAt:string|null;lastAttemptAt:string|null;
  localCapacity?:{remainingItems:number;remainingBytes:number};
  stage:'peer_fetch'|'authority_status'|'authority_submit'|'authority_snapshot'|null;
  reason:string|null;elapsedMs:number|null;consecutiveFailures:number;retryable:boolean|null;awaitingAuthority:boolean;
};
export type WorkspaceConflictField={before?:unknown;table:string;recordId?:string;path:string[];local?:unknown;team?:unknown;teamAvailable:boolean};
export type WorkspaceSyncEdit={canResolve?:boolean;id:string;action:string;payload:Record<string,unknown>;own?:boolean;issue?:string;peerCopies?:number;nasStored?:boolean;
  details?:{recordTitle?:string;fields:WorkspaceConflictField[]}};
export type OfflineWorkspace={submittedOperationId?:string;nasMerged?:number;snapshot:SharedData|null;edits:WorkspaceSyncEdit[];conflict:string|null;peerSync?:boolean;confirmedAt?:string|null;confirmedRevision?:{date:string;sequence:number}|null;diagnostics?:WorkspaceSyncDiagnostics};
export type GroupMessage={device_id:string;message:{id:string;text:string;at:string}};

export const getSharedWorkspace = (knownRevision?:number) => call<SharedStatus>('get_shared_workspace',{knownRevision});
export const initializeSharedWorkspace = (copyLocalProjects:boolean) => call<SharedData>('initialize_shared_workspace',{copyLocalProjects});
export const editSharedWorkspace = (revision:number,action:string,payload:Record<string,unknown>,requestId?:string) => call<SharedData>('edit_shared_workspace',{revision,action,payload,requestId});
export const checkUpdate = () => call<UpdateOffer|null>('check_group_update');
export const downloadUpdate = (digest:string) => call<UpdateOffer>('download_group_update',{digest});
export const installUpdate = (digest:string) => call<void>('install_group_update',{digest});
export const openPublishFolder = () => call<void>('open_update_publish_folder');
export const loadOfflineWorkspace = (sync:boolean) => call<OfflineWorkspace>('offline_workspace',{sync});
export const saveOfflineEdit=(revision:number,action:string,payload:Record<string,unknown>,requestId?:string)=>call<OfflineWorkspace>('save_offline_edit',{revision,action,payload,requestId});
export const saveWorkspaceAction=(revision:number,action:string,payload:Record<string,unknown>,draftId?:string)=>call<OfflineWorkspace>('save_workspace_action',{revision,action,payload,draftId});
export const readWorkspaceSync=()=>call<OfflineWorkspace>('read_workspace_sync');
export const discardOfflineEdits=()=>call<void>('discard_offline_edits');
export const withdrawWorkspaceEdit=(id:string)=>call<void>('withdraw_workspace_edit',{id});
export const listGroupMessages=()=>call<GroupMessage[]>('list_group_messages');
export const postGroupMessage=(text:string)=>call<void>('post_group_message',{text});
