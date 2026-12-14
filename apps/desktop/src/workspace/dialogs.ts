type Ask=(message:string)=>Promise<boolean>;
let ask:Ask=async()=>false,inform:(message:string)=>void=()=>{};
export function configureDialogs(next:Ask,notify:(message:string)=>void){ask=next;inform=notify;return()=>{if(ask===next){ask=async()=>false;inform=()=>{};}};}
export const confirmAction=(message:string)=>ask(message);
export const showInfo=(message:string)=>inform(message);
