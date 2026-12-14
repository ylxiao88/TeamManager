import { call } from "./client";
import type { Member } from "./types";
export const listMembers = () => call<Member[]>("list_members");
export const createMember = (displayName: string, role: Member["role"]) => call<string>("create_member", { displayName, role });
export const registerMember = (id: string, displayName: string, role: Member["role"]) => call<void>("register_member", { id, displayName, role });
export const renameMember = (id: string, displayName: string) => call<void>("rename_member", { id, displayName });
export const deleteMember = (id: string) => call<void>("delete_member", { id });
