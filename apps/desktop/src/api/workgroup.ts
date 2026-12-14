import { call } from "./client";
import type { NetworkDiagnostics, WorkgroupInvitation, WorkgroupStatus } from "./types";

export const getWorkgroupStatus = () => call<WorkgroupStatus>("get_workgroup_status");
export const createWorkgroup = (name: string, displayName?: string, port?: number) =>
  call<WorkgroupStatus>("create_workgroup", { name, ...(displayName ? { displayName } : {}), ...(port ? { port } : {}) });
export const joinWorkgroup = (key: string, displayName?: string, port?: number) =>
  call<WorkgroupStatus>("join_workgroup", { key, ...(displayName ? { displayName } : {}), ...(port ? { port } : {}) });
export const getWorkgroupInvitation = () => call<WorkgroupInvitation>("get_workgroup_invitation");
export const rotateWorkgroupKey = () => call<WorkgroupInvitation>("rotate_workgroup_key");
export const revokeWorkgroupDevice = (deviceId: string) => call<WorkgroupStatus>("revoke_workgroup_device", { deviceId });
export const startWorkgroup = () => call<WorkgroupStatus>("start_workgroup");
export const stopWorkgroup = () => call<WorkgroupStatus>("stop_workgroup");
export const getNetworkDiagnostics = () => call<NetworkDiagnostics>("get_network_diagnostics");
export const openLogDirectory = () => call<void>("open_log_directory");
export const refreshWorkgroupEntry = (key: string) =>
  call<WorkgroupStatus>("refresh_workgroup_entry", { key });
