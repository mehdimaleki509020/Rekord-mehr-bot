import test from "node:test";
import assert from "node:assert/strict";
import { sellerBonus, sellerTarget, supervisorBonus } from "../dey_rules.js";
import { freezeAutumn, applyAutumn } from "../dey_baseline.js";
import { sellerMessage, branchMessage } from "../worker_dey.js";

test("Dey formulas and two-line personal message",()=>{
 assert.equal(sellerTarget(900,1056),1056);
 assert.equal(sellerBonus(1056,1200),2.88);
 assert.equal(sellerBonus(1056,1000),0);
 assert.equal(supervisorBonus(10000,12000),10);
 assert.equal(supervisorBonus(10000,10000),0);
 assert.equal(sellerBonus(-1,500),0);
 const msg=sellerMessage({target_m:1056,dey_m:1200});
 assert.equal(msg.split("\n").length,2);
 assert.match(msg,/تارگت شخصی/);assert.match(msg,/فروش تاکنون/);
 assert.doesNotMatch(msg,/جایزه|پاداش|رکورد|پاییز/);
 assert.match(branchMessage({store:"اراک",target_m:10000,dey_m:12000},[]),/جایزه سوپروایزر: ۱۰ میلیون تومان/);
});
test("frozen autumn and transferred seller's global record",()=>{
 const store=(name,amounts)=>({store:name,store_key:name,physical:true,amounts});
 const seller=(s,n,amounts)=>({store:s,store_key:s,seller_key:s+":"+n,seller_name:n,amounts});
 const first={history_complete:true,history_days:{7:30,8:30,9:30},stores:[store("A",[1000,1200,1100,100]),store("B",[300,300,300,60])],sellers:[seller("A","X",[500,600,400,0]),seller("A","Y",[300,300,300,100]),seller("A","Z",[100,100,100,0]),seller("B","X",[0,0,0,100]),seller("B","Q",[200,200,200,0])]};
 const archived=freezeAutumn(first), result=applyAutumn(first,archived);
 assert.equal(result.stores.find(s=>s.store==="A").target_m,1200);
 assert.equal(result.sellers.find(p=>p.store==="B"&&p.seller_name==="X").target_m,600);
 assert.equal(result.sellers.find(p=>p.seller_name==="Z").target_m,300);
 const later={stores:[store("A",[0,0,0,1500])],sellers:[seller("A","Y",[0,0,0,1200]),seller("A","new",[0,0,0,1200])]};
 const next=applyAutumn(later,archived);
 assert.equal(next.sellers.find(p=>p.seller_name==="new").target_m,300);
 assert.equal(next.stores.find(s=>s.store==="A").target_m,1200);
 assert.throws(()=>freezeAutumn({history_complete:false}),/مهر، آبان، آذر/);
});
