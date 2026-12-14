import {call} from './client';
import type {Snapshot} from '../workspace/model';
export const getWorkspace=()=>call<Snapshot>('get_workspace');
export const mutateWorkspace=(action:string,payload:Record<string,unknown>,revision:number)=>call<Snapshot>('mutate_workspace',{action,payload,revision});
