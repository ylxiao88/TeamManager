import {call} from './client';

export type NasStatus = {
  paused: boolean;
  nas_paused: boolean;
  sync_running: boolean;
  retry_at: number | null;
  managed?: boolean;
  device_auth: boolean;
  probe_result: { updates: string; backup: string; warning: boolean } | null;
  device_id: string;
  settings_revision: number;
  endpoint: string | null;
  username: string | null;
  updates_enabled: boolean;
  workspace_sync: boolean;
  sync_at: number | null;
  sync_error: string | null;
  backup_enabled: boolean;
  can_backup: boolean;
  backup_running: boolean;
  uploaded_at_ms: number | null;
  settings_error: string | null;
  backup_error: string | null;
  backup_paused: boolean;
  retry_at_ms: number | null;
  private_ca: boolean;
  tunnel_device_id: string | null;
  transport_path?: string | null;
  tunnel_addresses: string[];
};

export type NasSettings = {
  transport?: 'https' | 'quic';
  endpointUrl: string;
  username: string;
  password?: string;
  backup?: boolean;
  workspaceSync?: boolean;
  caPem?: string;
  resetCa?: boolean;
  tunnelDeviceId?: string;
  tunnelAddresses?: string;
};

export const setCommunicationPaused = (all: boolean, paused: boolean) =>
  call<NasStatus>('set_communication_paused', { all, paused });
export const getNasStatus = () => call<NasStatus>('get_nas_status');
export const saveNasSettings = (settings: NasSettings) => call<NasStatus>('save_nas_settings', {
  endpointUrl: settings.endpointUrl,
  username: settings.username,
  password: settings.password ?? '',
  backup: settings.backup ?? false,
  workspaceSync: settings.workspaceSync ?? false,
  caPem: settings.caPem ?? null,
  resetCa: settings.resetCa ?? false,
  tunnelDeviceId: settings.transport === 'quic' ? settings.tunnelDeviceId ?? null : null,
  tunnelAddresses: settings.transport === 'quic' ? settings.tunnelAddresses ?? null : null,
});
export const clearNasSettings = () => call<NasStatus>('clear_nas_settings');
export const backupToNasNow = () => call<NasStatus>('backup_to_nas_now');
export const retryNasSync = () => call<NasStatus>('retry_nas_sync');
export const testNasConnection = () => call<NasStatus>('test_nas_connection');
