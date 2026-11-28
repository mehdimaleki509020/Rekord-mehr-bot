import test from "node:test";
import assert from "node:assert/strict";
import {branchBenchmarks,privateReportRequired,branchMessage} from "../worker_aban.js";
const branch={store_key:"own",store:"Sample",report_id:1,days_elapsed:30,aban_m:800,mehr_m:500};
test("private report commands blocked outside private chat",()=>{
 for(const s of ["وضعیت من","تیم من","وضعیت شعبه","وضعیت شعبه نمونه","شروع","/start","شبکه","برندگان آبان","آخرین گزارش","ثبت نام نمونه"])assert.equal(privateReportRequired(s),true,s);
 assert.equal(privateReportRequired("ثبت سرپرست نمونه"),false);
});
test("same-report same-period branch benchmarks and no peer names",()=>{
 const rows=[branch,...[1000,800,600,400].map((v,i)=>({...branch,store_key:"s"+i,store:"SECRET"+i,aban_m:v})),{...branch,store_key:"old",report_id:2,aban_m:999999},{...branch,store_key:"short",days_elapsed:20,aban_m:999999}];
 const s=branchBenchmarks(branch,rows,[{aban_m:400},{aban_m:400}]).join(" ");
 assert.match(s,/رتبه: 2 از 5/);assert.match(s,/ماکسیمم/);assert.match(s,/میانگین/);assert.doesNotMatch(s,/SECRET|999999/);
 assert.match(branchBenchmarks(branch,rows.slice(0,4),[]).join(" "),/کافی نیست/);
 assert.match(branchMessage(branch,[],rows),/رتبه: 2 از 5/);
});
