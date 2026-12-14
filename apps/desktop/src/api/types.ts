export type TaskStatus = "todo" | "in_progress" | "blocked" | "done" | "cancelled";
export type TaskPriority = 0 | 1 | 2 | 3 | 4;
export interface Project { id: string; name: string; description: string | null; task_count: number; done_count: number; created_at_ms: number; }
export interface Task { id: string; project_id: string; title: string; description: string | null; status: TaskStatus; priority: TaskPriority; assignee_member_id: string | null; due_at_ms: number | null; updated_at_ms: number; }
export interface Member { id: string; display_name: string; role: "owner" | "member"; }
export interface Device { device_id: string; display_name: string; member_id: string | null; trust_status: "pending" | "trusted" | "revoked"; is_local: boolean; last_seen_at_ms: number | null; }
export interface NetStatus { running: boolean; device_id: string; listen_addrs: string[]; relay_enabled: false; mdns_enabled: false; connections: { peer_device_id: string; peer_member_id: string; connected: boolean }[]; }
export interface WorkgroupDevice { device_id: string; member_id: string; display_name: string; role: string; revoked: boolean; connected: boolean; address: string | null; software_version?: string | null; data_version?: string | null; operating_system?: string | null; }
export interface WorkgroupStatus { configured: boolean; group_id: string | null; name: string | null; role: "admin" | "member" | null; running: boolean; endpoint_started: boolean; address_ready: boolean; connected_peer_count: number; last_stage: string | null; candidate_addresses: string[]; port: number; local_member_id: string | null; local_operating_system?: string | null; addresses: string[]; devices: WorkgroupDevice[]; last_error: string | null; revision: number | null; expires_at_ms: number | null; authorization_does_not_expire: boolean; quarantined: boolean; }
export type NetworkAddressKind = "global" | "ula" | "link_local" | "loopback" | "ipv4" | "other";
export interface NetworkInterfaceDiagnostic { interface_name: string; address: string; address_kind: NetworkAddressKind; operational_status: string; preferred: boolean; eligible: boolean; reason: string; }
export interface NetworkDiagnostics { endpoint_started: boolean; address_ready: boolean; connected_peer_count: number; reachability: "unverified" | "peer_verified"; candidate_addresses: string[]; last_stage: string | null; last_error: string | null; interfaces: NetworkInterfaceDiagnostic[]; ipv6_default_route: boolean | null; inspection_error: string | null; checked_at_ms: number; log_directory: string; logging_error: string | null; }
export interface WorkgroupInvitation { name: string; key: string; }
export interface AppInfo { version: string; database_path: string; using_user_data_fallback: boolean; recovered_from: string | null; phase: string; log_directory: string; logging_error: string | null; ota_requires_system_auth: boolean; test_data?: boolean; preview_source?: {copied_at:string;source_revision:number}|null; }
export interface Conflict { severity: "high" | "medium" | "low"; description: string; }
export interface TaskWriteResult { task: Task; conflicts: Conflict[]; }
export interface IpcError { code: string; message: string; retryable: boolean; }
export const TASK_STATUS_LABEL: Record<TaskStatus, string> = { todo: "待办", in_progress: "进行中", blocked: "受阻", done: "已完成", cancelled: "已取消" };
export const TASK_PRIORITY_LABEL: Record<TaskPriority, string> = { 0: "最低", 1: "较低", 2: "普通", 3: "较高", 4: "最高" };
export const MEMBER_ROLE_LABEL = { owner: "负责人", member: "成员" } as const;
export const TRUST_LABEL = { pending: "待授权", trusted: "已授权", revoked: "已吊销" } as const;
