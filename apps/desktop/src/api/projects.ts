import { call } from "./client";
import type { Project } from "./types";
export const listProjects = () => call<Project[]>("list_projects");
export const createProject = (name: string, description: string | null) => call<string>("create_project", { name, description });
export const renameProject = (id: string, name: string) => call<void>("rename_project", { id, name });
export const setProjectDescription = (id: string, description: string | null) => call<void>("set_project_description", { id, description });
export const deleteProject = (id: string) => call<void>("delete_project", { id });
