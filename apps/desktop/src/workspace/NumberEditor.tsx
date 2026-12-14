import {useLayoutEffect,useRef,type ComponentPropsWithoutRef} from 'react';

const amountPattern=/^(?:[0-9]+(?:\.[0-9]{0,2})?|\.[0-9]{1,2})$/;
const maximum=1e12;

export function parseAmount(text:string):number|null{
  if(!amountPattern.test(text))return null;
  const amount=Number(text);
  return Number.isFinite(amount)&&amount<=maximum?amount:null;
}

type Props=Omit<ComponentPropsWithoutRef<'input'>,'value'|'onChange'|'type'|'inputMode'> & {
  value:string;
  onValueChange:(value:string)=>void;
};

export default function NumberEditor({value,onValueChange,...props}:Props){
  const input=useRef<HTMLInputElement>(null);
  useLayoutEffect(()=>{
    input.current?.setCustomValidity(
      !value||parseAmount(value)!==null?'':'请输入 0 至 1 万亿元之间的金额，最多两位小数。',
    );
  },[value]);
  return <input {...props} ref={input} type="text" inputMode="decimal" required value={value}
    onChange={event=>onValueChange(event.target.value)}/>;
}
