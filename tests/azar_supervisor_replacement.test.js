import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {replaceSupervisor} from "../worker_azar.js";
function fixture(){
 const db=new DatabaseSync(":memory:");
 db.exec("CREATE TABLE admins(user_id TEXT PRIMARY KEY);CREATE TABLE supervisors(user_id TEXT PRIMARY KEY,store TEXT,store_key TEXT,display_name TEXT);CREATE TABLE azar_stores(store_key TEXT PRIMARY KEY,store TEXT);CREATE TABLE azar_people(seller_key TEXT PRIMARY KEY,store_key TEXT,store TEXT,seller_name TEXT);CREATE TABLE azar_links(user_id TEXT PRIMARY KEY,seller_key TEXT);CREATE TABLE aban_links(user_id TEXT PRIMARY KEY,seller_key TEXT);INSERT INTO admins VALUES('1');INSERT INTO azar_stores VALUES('نمونه','نمونه');INSERT INTO azar_people VALUES('s','نمونه','نمونه','فروشنده نمونه');INSERT INTO azar_links VALUES('2','s');INSERT INTO supervisors VALUES('1','نمونه','نمونه','مدیر');INSERT INTO supervisors VALUES('3','نمونه','نمونه','قبلی');");
 const DB={prepare(sql){const s=db.prepare(sql);return {args:[],bind(...a){this.args=a;return this},async first(){return s.get(...this.args)||null},async all(){return {results:s.all(...this.args)}},async run(){return {meta:{changes:Number(s.run(...this.args).changes)}}}}},async batch(ss){db.exec("BEGIN");try{const r=[];for(const s of ss)r.push(await s.run());db.exec("COMMIT");return r}catch(e){db.exec("ROLLBACK");throw e}}};
 return {db,env:{DB},msg:(text,id=1,type="private")=>({text,from:{id},chat:{id,type}})};
}
test("confirmed supervisor replacement retains admin and seller history",async()=>{
 const {db,env,msg}=fixture();
 const q="جایگزینی سرپرست نمونه | فروشنده";
 assert.match(await replaceSupervisor(env,msg(q,2),false),/فقط/);
 assert.match(await replaceSupervisor(env,msg(q,1,"group"),true),/فقط/);
 const proposal=await replaceSupervisor(env,msg(q),true);
 const command=proposal.match(/تایید جایگزینی [a-f0-9]{12}/)[0];
 assert.equal(db.prepare("SELECT COUNT(*) n FROM supervisors").get().n,2);
 assert.match(await replaceSupervisor(env,msg(command),true),/تنها سرپرست/);
 assert.deepEqual(db.prepare("SELECT user_id FROM supervisors").all().map(x=>x.user_id),["2"]);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM admins").get().n,1);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM azar_people").get().n,1);
 assert.match(await replaceSupervisor(env,msg(command),true),/معتبر نیست/);
 db.close();
});
test("ambiguous linked accounts cannot be promoted",async()=>{
 const {db,env,msg}=fixture();db.exec("INSERT INTO azar_links VALUES('4','s')");
 assert.match(await replaceSupervisor(env,msg("جایگزینی سرپرست نمونه | فروشنده"),true),/یکتا/);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM supervisors").get().n,2);db.close();
});

test("Azar replacement accepts existing Aban account if no newer link",async()=>{const {db,env,msg}=fixture();db.exec("DELETE FROM azar_links;INSERT INTO aban_links VALUES('2','s')");const reply=await replaceSupervisor(env,msg("جایگزینی سرپرست نمونه | فروشنده"),true);const command=reply.match(/تایید جایگزینی [a-f0-9]{12}/)[0];assert.match(await replaceSupervisor(env,msg(command),true),/تنها سرپرست/);db.close();});
