export default function MarketRating({value,label,disabled,onChange}:{
  value:number;label:string;disabled:boolean;onChange:(value:number)=>void;
}){
  return <div className="market-stars" role="group" aria-label={`${label}：${value}星`}>
    {[1,2,3,4,5].map(stars=><button type="button" key={stars} disabled={disabled}
      className={stars<=value?'is-filled':''} aria-label={`${stars}星`} aria-pressed={stars===value}
      onClick={()=>{if(stars!==value)onChange(stars);}}>★</button>)}
  </div>;
}
