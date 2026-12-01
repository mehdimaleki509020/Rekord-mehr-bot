import test from "node:test";
import assert from "node:assert/strict";
import { kickProcessor } from "../worker_azar.js";

function fakeQueueDB(reportId) {
  let latest = reportId;
  let lease = null;
  let calls = { dispatchClaims: 0, releases: 0 };
  return {
    calls,
    setLatest(id) { latest = id; },
    DB: {
      prepare(sql) {
        const statement = {
          args: [],
          bind(...args) { this.args = args; return this; },
          async first() {
            if (sql.includes("SELECT id FROM reports WHERE status='pending'")) return latest ? {id: latest} : null;
            throw new Error("Unexpected .first query: " + sql);
          },
          async run() {
            if (sql.startsWith("INSERT INTO processor_dispatch_state")) {
              const [id, now] = this.args;
              if (!lease || lease.id !== id || now >= lease.at + 180) {
                lease = {id, at: now};
                calls.dispatchClaims++;
                return {meta: {changes: 1}};
              }
              return {meta: {changes: 0}};
            }
            if (sql.startsWith("DELETE FROM processor_dispatch_state")) {
              const [id, now] = this.args;
              if (lease?.id === id && lease.at === now) {lease = null; calls.releases++;}
              return {meta: {changes: 1}};
            }
            throw new Error("Unexpected .run query: " + sql);
          },
        };
        return statement;
      },
    },
  };
}

test("upload starts GitHub workflow immediately without waiting for GitHub cron", async () => {
  const mock = fakeQueueDB(48);
  const env = {...mock, GITHUB_ACTIONS_TOKEN: "private-test-token"};
  let n = 0;
  const fetcher = async (_url, request) => {
    n++;
    assert.equal(request.method, "POST");
    assert.equal(request.headers.authorization, "Bearer private-test-token");
    assert.deepEqual(JSON.parse(request.body), {ref:"main"});
    return {ok:true,status:204};
  };
  assert.deepEqual(await kickProcessor(env, fetcher, 1000), {ok:true,reason:"dispatched",report_id:48});
  assert.equal(n, 1);
  assert.deepEqual(await kickProcessor(env, fetcher, 1001), {ok:true,reason:"already_requested",report_id:48});
  assert.equal(n, 1);
  assert.deepEqual(await kickProcessor(env, fetcher, 1180), {ok:true,reason:"dispatched",report_id:48});
  assert.equal(n, 2);
  mock.setLatest(49);
  assert.deepEqual(await kickProcessor(env, fetcher, 1181), {ok:true,reason:"dispatched",report_id:49});
  assert.equal(n, 3);
});

test("no pending report or no token means no external requests", async () => {
  const mock = fakeQueueDB(null);
  const fetcher = async () => {throw Error("Should not be called");};
  assert.deepEqual(await kickProcessor({...mock,GITHUB_ACTIONS_TOKEN:"token"},fetcher,100),{ok:false,reason:"empty"});
  mock.setLatest(51);
  assert.deepEqual(await kickProcessor(mock,fetcher,100),{ok:false,reason:"not_configured",report_id:51});
});

test("failed dispatch releases lease for subsequent automatic retry", async () => {
  const mock=fakeQueueDB(52), env={...mock,GITHUB_ACTIONS_TOKEN:"test-token"};
  const refused=await kickProcessor(env,async()=>({ok:false,status:403}),1000);
  assert.equal(refused.ok,false);
  assert.equal(refused.reason,"github_http_403");
  assert.equal(mock.calls.releases,1);
  const retried=await kickProcessor(env,async()=>({ok:true,status:204}),1001);
  assert.equal(retried.ok,true);
  assert.equal(retried.reason,"dispatched");
});
