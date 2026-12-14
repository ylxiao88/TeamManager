import {Alert} from 'antd';
import type {ReactNode} from 'react';

export default function NetworkErrorAlert({title,detail,type='warning',action,className}: {
  title:string;
  detail:string|null|undefined;
  type?:'error'|'warning';
  action?:ReactNode;
  className?:string;
}) {
  if(!detail)return null;
  // Refreshes keep the same alert instance. A different error gets a new one.
  return <Alert key={detail} type={type} showIcon title={title} description={detail} action={action} className={className}
    closable={{'aria-label':'关闭错误提示'}}/>;
}
