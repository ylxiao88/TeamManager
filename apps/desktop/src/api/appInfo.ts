import { call } from "./client";
import type { AppInfo } from "./types";
export const getAppInfo = () => call<AppInfo>("get_app_info");
