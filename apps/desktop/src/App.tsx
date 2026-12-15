import {useEffect,useState} from "react";
import {Alert,App as AntApp,Button,ConfigProvider,Spin,Typography,theme as antdTheme} from "antd";
import zhCN from "antd/locale/zh_CN";
import {isTauri} from "./api/client";
import {getAppInfo} from "./api/appInfo";
import {getWorkspace} from "./api/workspace";
import type {AppInfo} from "./api/types";
import type {Snapshot} from "./workspace/model";
import WorkspaceClient from "./workspace/WorkspaceClient";
import {configureDialogs} from "./workspace/dialogs";
import {APP_NAME} from "./branding";
import {ThemeProvider,useTheme,type ThemeMode} from "./workspace/theme";
import "./App.css";
import "./workspace/workspace.css";
import "./workspace/table-layout.css";
import "./workspace/table-visual.css";
import "./workspace/beta4.css";
import "./workspace/theme.css";

function antdThemeFor(mode: ThemeMode) {
  const font = "Inter, 'Microsoft YaHei', sans-serif";
  if (mode === "dark") {
    return {
      algorithm: antdTheme.darkAlgorithm,
      token: {
        colorPrimary: "#5b9dff", borderRadius: 10, fontFamily: font,
        colorBgLayout: "#0f141b", colorBgContainer: "#1a2230", colorText: "#e6ebf2", colorBorder: "#2a3442",
      },
      components: { Menu: { itemSelectedBg: "#1d2a44", itemSelectedColor: "#7fb2ff", itemBorderRadius: 9 } },
    };
  }
  if (mode === "eye") {
    return {
      algorithm: antdTheme.defaultAlgorithm,
      token: {
        colorPrimary: "#4a7ba6", borderRadius: 10, fontFamily: font,
        colorBgLayout: "#f6f1e7", colorBgContainer: "#fdfaf3", colorBgElevated: "#fdfaf3", colorText: "#332d24", colorBorder: "#e4dcc8",
      },
      components: { Menu: { itemSelectedBg: "#ece5d2", itemSelectedColor: "#3d6b93", itemBorderRadius: 9 } },
    };
  }
  return {
    algorithm: antdTheme.defaultAlgorithm,
    token: { colorPrimary: "#3478f6", borderRadius: 10, fontFamily: font, colorBgLayout: "#f5f7fb" },
    components: { Menu: { itemSelectedBg: "#eaf1ff", itemSelectedColor: "#2463d4", itemBorderRadius: 9 } },
  };
}

function DesktopDialogs(){const {modal,message}=AntApp.useApp();useEffect(()=>configureDialogs(text=>new Promise<boolean>(resolve=>{modal.confirm({title:"确认操作",content:text,okText:"确认",cancelText:"取消",centered:true,onOk:()=>resolve(true),onCancel:()=>resolve(false)});}),text=>{void message.warning(text);}),[modal,message]);return null;}
function Workspace(){
  const [loaded,setLoaded]=useState<{initial:Snapshot;appInfo:AppInfo}|null>(null),[error,setError]=useState("");
  const load=()=>{setError("");void Promise.all([getWorkspace(),getAppInfo()]).then(([initial,appInfo])=>setLoaded({initial,appInfo})).catch(e=>setError((e as Error).message));};
  useEffect(()=>{if(isTauri())load();},[]);
  if(!isTauri())return <main className="browser-gate"><div className="brand-mark">AI</div><Typography.Title level={2}>{APP_NAME}</Typography.Title><Typography.Paragraph>请从 {APP_NAME} 桌面应用打开。</Typography.Paragraph><Typography.Text type="secondary">业务操作使用本机数据库，不显示模拟数据。</Typography.Text></main>;
  if(!loaded)return <main className="browser-gate">{error?<Alert type="error" showIcon title="启动工作台失败" description={error} action={<Button onClick={load}>重试</Button>}/>:<><Spin/><Typography.Paragraph>正在准备工作台…</Typography.Paragraph></>}</main>;
  return <WorkspaceClient {...loaded}/>;
}

function ThemedApp(){
  const {mode}=useTheme();
  useEffect(()=>{
    // Keep file and link drops from navigating the embedded browser.
    const preventDropNavigation=(event:DragEvent)=>{
      const types=event.dataTransfer?.types;
      if(types?.includes('Files')||types?.includes('text/uri-list'))event.preventDefault();
    };
    window.addEventListener('dragover',preventDropNavigation,true);
    window.addEventListener('drop',preventDropNavigation,true);
    return()=>{
      window.removeEventListener('dragover',preventDropNavigation,true);
      window.removeEventListener('drop',preventDropNavigation,true);
    };
  },[]);
  return <ConfigProvider locale={zhCN} theme={antdThemeFor(mode)}><AntApp><DesktopDialogs/><Workspace/></AntApp></ConfigProvider>;
}

export default function App() {
  return <ThemeProvider><ThemedApp/></ThemeProvider>;
}
