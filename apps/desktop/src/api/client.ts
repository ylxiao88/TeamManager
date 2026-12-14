import { invoke, isTauri } from "@tauri-apps/api/core";
import type { IpcError } from "./types";
export { isTauri };
export function isIpcError(value: unknown): value is IpcError {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.code === "string" && typeof candidate.message === "string" && typeof candidate.retryable === "boolean";
}
export async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try { return await invoke<T>(command, args); }
  catch (raw: unknown) {
    if (isIpcError(raw)) { const error = new Error(raw.message) as Error & IpcError; Object.assign(error, raw); throw error; }
    throw new Error(typeof raw === "string" ? raw : raw instanceof Error ? raw.message : "发生未知错误");
  }
}
