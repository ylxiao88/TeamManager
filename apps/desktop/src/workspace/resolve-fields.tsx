import {App as AntApp,Button} from 'antd';
import {mergeLines} from './edit-recovery';

type AppModal=ReturnType<typeof AntApp.useApp>['modal'];
type Difference={key:string;field:string;before:unknown;current:unknown;mine:unknown};
const show=(v:unknown)=>v==null||v===''?'（空）':typeof v==='string'?v:JSON.stringify(v);
export function resolveFields(changes:Difference[],modal:AppModal){
  return new Promise<'latest'|'cancel'|Record<string,unknown>>(resolve=>{
    const merged:Record<string,unknown>={};
    let selection:'latest'|'cancel'|Record<string,unknown>='cancel';
    const finish=(result:'latest'|Record<string,unknown>)=>{selection=result;dialog.destroy();};
    const dialog=modal.confirm({
      title:'同一字段已被修改',width:620,centered:true,maskClosable:false,
      content:<div data-preserve-table-draft className="tm-edit-conflicts">
        {changes.map(({key,field,before,current,mine})=>{
          const text=typeof mine==='string'&&typeof current==='string'&&typeof before==='string'&&
            ['executionNote','description','title','goal','requirement','statusText','name','customer','counterpart','supplier'].includes(key);
          const combined=text?mergeLines(before,current,mine):null;
          if(text)merged[key]=combined??mine;
          return <section key={key}><strong>{field}</strong>
            <div>编辑前　{show(before)}</div>
            <div>团队最新　{show(current)}</div>
            <div>我的输入　{show(mine)}</div>
            {text&&<label>合并后编辑 · {combined===null?'有重叠，请核对原文':'已合并互不重叠的行'}
              <textarea style={{width:'100%'}} rows={4} defaultValue={combined??mine} onChange={e=>{merged[key]=e.target.value;}}/>
            </label>}
          </section>;
        })}
        <Button onClick={()=>finish('latest')}>采用团队值</Button>
        {Object.keys(merged).length>0&&<Button onClick={()=>finish(merged)}>提交合并结果</Button>}
      </div>,
      okText:'保留我的',cancelText:'稍后处理',onOk:()=>{selection={};},
      afterClose:()=>resolve(selection),
    });
  });
}
