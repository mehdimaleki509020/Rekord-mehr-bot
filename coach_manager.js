import {ensureOps} from "./coach_ops.js";
const norm=s=>String(s??"").normalize("NFKC").replace(/[يىئ]/g,"ی").replace(/ك/g,"ک").replace(/[أإٱآ]/g,"ا").replace(/[ۀة]/g,"ه").replace(/[۰-۹٠-٩]/g,c=>"0123456789"["۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩".indexOf(c)%10]).replace(/[^a-zA-Z0-9\u0600-\u06ff]/g,"").toLowerCase();
const fmt=n=>Number(n).toLocaleString("fa-IR",{maximumFractionDigits:2});
const months=["فروردین","اردیبهشت","خرداد","تیر","مرداد","شهریور","مهر","آبان","آذر","دی","بهمن","اسفند"];
export function choosePeriod(q,periods){
 const explicit=q.replace(/[۰-۹٠-٩]/g,c=>"0123456789"["۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩".indexOf(c)%10]).match(/(1[34]\d{2})[-/](0?[1-9]|1[012])(?:\b|$)/);
 if(explicit)return explicit[1]+"-"+explicit[2].padStart(2,"0");
 const found=months.map((m,i)=>({m,i})).filter(x=>x.m==="دی"?/(?:^|\s)دی(?:\s|$)/u.test(q):norm(q).includes(norm(x.m)));
 if(found.length>1)return null;
 if(found.length===1){const suffix="-"+String(found[0].i+1).padStart(2,"0");return periods.find(p=>p.endsWith(suffix))||null;}
 return periods[0]||null;
}
export async function managerReport(env,message,isAdmin){
 if(env.COACH_PILOT_PREVIEW!=="yes"||message?.chat?.type!=="private"||!message?.from?.id||String(message.from.id)!==String(message.chat.id)||!await isAdmin(env,message.from))return null;
 const q=String(message.text||"").trim();
 if(!q||q.startsWith("/")||/^(شناسه من|شروع|پاکسازی مربی|مربی من)$/.test(q)||/^ت[اأ]یید مربی\s/.test(q))return null;
 if(q.length>1200)return "لطفاً سؤال را کوتاه‌تر بنویسید.";
 await ensureOps(env);
 const periods=(await env.DB.prepare("SELECT DISTINCT r.period FROM coach_ops_rows r JOIN coach_ops_reports p ON p.id=r.report_id WHERE p.status='ready' AND r.kind='sales' ORDER BY r.period DESC LIMIT 36").all()).results.map(r=>r.period);
 if(!periods.length)return "هنوز گزارش فروش معتبر در بانک فعال نیست.";
 const period=choosePeriod(q,periods);
 if(!period||!periods.includes(period))return "دوره مورد نظر در بانک فعال نیست یا چند دوره در سؤال وجود دارد. دوره‌های موجود: "+periods.join("، ");
 if(/مقایسه|رشد|نسبت به|پاداش|تارگت|پلن|پاخور|موجودی|فاکتور|سبد|برند|کالا|چرا|پیشنهاد|تحلیل|درصد|دیروز|امروز|هفته|روزانه/.test(q))return "این نوع تحلیل هنوز در دستیار آماری فعال نشده است. فعلاً فروش ریالی یک دوره و رتبه‌بندی شعب یا فروشندگان در دسترس است.";
 const snapshots=(await env.DB.prepare("SELECT r.store_key,r.report_id,r.date_from,r.date_to,SUM(r.value) total FROM coach_ops_rows r JOIN coach_ops_reports p ON p.id=r.report_id WHERE p.status='ready' AND r.kind='sales' AND r.seller_key='' AND r.period=? GROUP BY r.store_key,r.report_id,r.date_from,r.date_to ORDER BY r.date_to DESC,r.date_from ASC,r.report_id DESC").bind(period).all()).results||[];
 if(!snapshots.length)return "گزارش فروش شعب برای این دوره در دسترس نیست.";
 const latest=new Map();for(const r of snapshots)if(!latest.has(r.store_key))latest.set(r.store_key,r);
 const names=(await env.DB.prepare("SELECT store_key,store,seller_key,seller_name FROM aban_people").all()).results||[];
 const stores=new Map(names.map(r=>[r.store_key,r.store]));
 const query=norm(q),matched=[...latest.values()].filter(r=>query.includes(norm(stores.get(r.store_key)||r.store_key))).sort((a,b)=>b.store_key.length-a.store_key.length);
 const store=matched.length===1?matched[0]:null;
 if(matched.length>1)return "چند شعبه در سؤال شناسایی شد؛ لطفاً یک شعبه را مشخص کنید.";
 const people=names.filter(r=>norm(r.seller_name).length>=5&&query.includes(norm(r.seller_name))&&(!store||r.store_key===store.store_key));
 if(people.length>1)return "نام فروشنده در بیش از یک رکورد منطبق است؛ شعبه را نیز مشخص کنید.";
 const scope=store?[store]:[...latest.values()];
 const header="فروش غیربرقی "+period+" (میلیون تومان، با مالیات)";
 if(people.length===1){
  const p=people[0],s=latest.get(p.store_key);
  if(!s)return "گزارش معتبر این شعبه برای دوره در دسترس نیست.";
  const r=await env.DB.prepare("SELECT COUNT(*) n,SUM(value) total FROM coach_ops_rows WHERE report_id=? AND kind='sales' AND seller_key=? AND store_key=? AND period=? AND date_from=? AND date_to=?").bind(s.report_id,p.seller_key,p.store_key,period,s.date_from,s.date_to).first();
  return r?.n?header+"\n"+p.seller_name+" | "+p.store+"\n"+fmt(r.total)+"\nبازه: "+s.date_from+" تا "+s.date_to:"ردیف منطبق فروشنده یافت نشد؛ به معنی فروش صفر نیست.";
 }
 if(/فروشندگان|فروشندهها|نفرات|پرسنل/.test(query)){
  if(new Set(scope.map(r=>r.date_from+"|"+r.date_to)).size!==1)return "بازه شعب یکسان نیست؛ رتبه‌بندی شبکه قابل مقایسه نیست. یک شعبه را مشخص کنید.";
  const rows=[];
  for(const s of scope){const rr=(await env.DB.prepare("SELECT seller_key,SUM(value) total FROM coach_ops_rows WHERE report_id=? AND kind='sales' AND store_key=? AND period=? AND date_from=? AND date_to=? AND seller_key<>'' GROUP BY seller_key").bind(s.report_id,s.store_key,period,s.date_from,s.date_to).all()).results||[];for(const r of rr)rows.push({...r,store:s.store_key});}
  const byKey=new Map(names.map(r=>[r.seller_key,r.seller_name]));
  rows.sort((a,b)=>b.total-a.total);
  return header+"\nبازه: "+scope[0].date_from+" تا "+scope[0].date_to+"\n"+rows.length+" فروشنده دارای رکورد؛ حداکثر ۲۰ نفر اول:\n"+rows.slice(0,20).map((r,i)=>(i+1)+". "+(byKey.get(r.seller_key)||"نام ثبت نشده")+" | "+(stores.get(r.store)||r.store)+" | "+fmt(r.total)).join("\n");
 }
 if(!store&&!/شبکه|کل|شعب|فروشگاهها|فروشگاههای/.test(query))return "برای شروع بپرسید: فروش کل شبکه آبان، فروش یک شعبه در آبان، یا رتبه‌بندی فروشندگان یک شعبه. اگر نام شخص یا شعبه شناسایی نشود، عددی حدس نمی‌زنم.";
 if(!store&&new Set(scope.map(r=>r.date_from+"|"+r.date_to)).size!==1)return "بازه گزارش شعب یکسان نیست؛ جمع یا رتبه‌بندی شبکه قابل مقایسه نیست.";
 scope.sort((a,b)=>b.total-a.total);
 return header+"\nبازه: "+scope[0].date_from+" تا "+scope[0].date_to+"\n"+(store?stores.get(store.store_key)||store.store_key:"جمع "+scope.length+" شعبه دارای گزارش")+": "+fmt(scope.reduce((a,r)=>a+Number(r.total),0))+(store?"":"\n"+scope.map((r,i)=>(i+1)+". "+(stores.get(r.store_key)||r.store_key)+" | "+fmt(r.total)).join("\n"));
}
