import { sellerTarget } from "./dey_rules.js";
const norm = v => String(v ?? "").normalize("NFKC").replace(/[يىئ]/g,"ی").replace(/ك/g,"ک").replace(/[ۀة]/g,"ه").replace(/[أإٱآ]/g,"ا").replace(/ؤ/g,"و").replace(/[‌‎‏ـ]/g," ").replace(/\p{M}/gu,"").replace(/\s+/g," ").trim().toLowerCase();
export function signature(value) {
  let words=norm(value).split(" ").filter(Boolean);
  for(let n=1;n<=Math.floor(words.length/2);n++) if(words.length%n===0&&words.every((w,i)=>w===words[i%n])){words=words.slice(0,n);break;}
  return words.sort().join("|");
}
function amounts(row) {
  if(!Array.isArray(row.amounts)||row.amounts.length!==4||row.amounts.some(x=>typeof x!=="number"||!Number.isFinite(x)||Math.abs(x)>1e10)) throw Error("Invalid monthly amounts");
  return row.amounts;
}
export function freezeAutumn(data) {
  if(!data.history_complete || ![7,8,9].every(m=>Number(data.history_days?.[m])===30)) throw Error("برای اولین گزارش دی، فایل کامل مهر، آبان، آذر و دی لازم است.");
  const stores=data.stores.filter(s=>amounts(s).slice(0,3).some(x=>x!==0)).map(s=>({...s,amounts:[...s.amounts.slice(0,3),0]}));
  const sellers=data.sellers.filter(p=>amounts(p).slice(0,3).some(x=>x!==0)).map(p=>({...p,amounts:[...p.amounts.slice(0,3),0]}));
  const physical=new Set(stores.filter(s=>s.physical).map(s=>s.store_key));
  if(!physical.size||!sellers.length)throw Error("آرشیو پاییز معتبر نیست.");
  return {stores,sellers:sellers.filter(p=>physical.has(p.store_key))};
}
export function applyAutumn(data, archive) {
  const historical=new Map(), cohort=new Map(), storeRecords=new Map();
  for(const s of archive.stores) storeRecords.set(s.store_key,{...s,target_m:s.physical?Math.max(0,...amounts(s).slice(0,3)):-1,dey_m:0});
  for(const p of archive.sellers){
    const sig=signature(p.seller_name), all=historical.get(sig)||[0,0,0];
    const vals=amounts(p);
    for(let i=0;i<3;i++) all[i]+=vals[i];
    historical.set(sig,all);
    const average=vals.slice(0,3).reduce((a,b)=>a+b,0)/3;
    if(average>0){const list=cohort.get(p.store_key)||[];list.push(average);cohort.set(p.store_key,list);}
  }
  const top=new Map([...cohort].map(([s,vals])=>{const t=vals.sort((a,b)=>b-a).slice(0,3);return [s,t.reduce((a,b)=>a+b,0)/t.length];}));
  const stores=new Map(storeRecords);
  for(const s of data.stores) stores.set(s.store_key,{...s,target_m:storeRecords.get(s.store_key)?.target_m??-1,dey_m:amounts(s)[3]});
  const identity=p=>p.store_key+":"+signature(p.seller_name);
  const people=new Map();
  for(const p of archive.sellers)people.set(identity(p),{...p,dey_m:0});
  for(const p of data.sellers){
    const id=identity(p),old=people.get(id);
    people.set(id,{...p,seller_key:old?.seller_key||p.seller_key,seller_name:old?.seller_name||p.seller_name,dey_m:amounts(p)[3]});
  }
  for(const p of people.values()){
    const record=Math.max(0,...(historical.get(signature(p.seller_name))||[0]));
    p.target_m=top.has(p.store_key)?sellerTarget(record,top.get(p.store_key)):-1;
  }
  return {...data,stores:[...stores.values()],sellers:[...people.values()]};
}
