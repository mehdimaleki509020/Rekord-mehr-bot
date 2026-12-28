import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker, { branchMessage, sellerMessage } from "../worker_dey.js";
import { getMyPlusFile, issueMyPlusCode } from "../myplus-operations.js";

function database() {
  const sqlite = new DatabaseSync(":memory:");
  function prepare(sql, args = []) {
    const statement = () => sqlite.prepare(sql);
    return {
      bind: (...values) => prepare(sql, values),
      first: async () => statement().get(...args) ?? null,
      run: async () => ({ meta: statement().run(...args) }),
      all: async () => ({ results: statement().all(...args) }),
      exec: () => {
        const query = statement();
        return query.columns().length ? { results: query.all(...args) } : { meta: query.run(...args) };
      },
    };
  }
  return {
    prepare,
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map(statement => statement.exec());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

test("actual worker role isolation, parity, uploads and session rotation", async () => {
  const DB = database();
  const objects = new Map();
  const env = {
    DB, ADMIN_IDS: "801", MYPLUS_ASSETS: {},
    MYPLUS_REPORTS: {
      put: async (key, bytes) => { objects.set(key, bytes); },
      get: async key => objects.has(key) ? { body: objects.get(key) } : null,
      delete: async key => { objects.delete(key); },
    },
  };
  const host = "https://example.test";
  await worker.fetch(new Request(host), env);
  await DB.batch([
    DB.prepare("CREATE TABLE aban_links(user_id TEXT PRIMARY KEY,seller_key TEXT)"),
    DB.prepare("CREATE TABLE azar_people(seller_key TEXT PRIMARY KEY,store_key TEXT,seller_name TEXT)"),
    DB.prepare("INSERT INTO dey_stores VALUES('اراک','اراک',800,920,12,17),('ساری','ساری',700,780,12,17)"),
    DB.prepare("INSERT INTO dey_people VALUES('a:x','اراک','اراک','فروشنده اول',800,920,12,17),('b:y','ساری','ساری','فروشنده دوم',700,780,12,17)"),
    DB.prepare("INSERT INTO dey_links(user_id,seller_key) VALUES('701','a:x'),('702','b:y')"),
    DB.prepare("INSERT INTO supervisors(user_id,store,store_key,display_name) VALUES('901','اراک','اراک','سرپرست اول')"),
  ]);

  function request(path, { session, method = "GET", body, origin = host } = {}) {
    const headers = { Origin: origin };
    if (session) headers.Cookie = session;
    return worker.fetch(new Request(host + "/myplus/api/" + path, { method, headers, body }), env);
  }
  async function login(code) {
    const result = await request("login", { method: "POST", body: JSON.stringify({ code }) });
    assert.equal(result.status, 200);
    assert.match(result.headers.get("set-cookie"), /Secure; HttpOnly; SameSite=Strict/);
    return result.headers.get("set-cookie").split(";")[0];
  }

  assert.equal((await request("me")).status, 401);
  assert.equal((await request("login", { method: "POST", origin: "https://another.test" })).status, 403);
  const oldSellerCode = await issueMyPlusCode(DB, "701");
  const seller = await login(oldSellerCode);
  const supervisor = await login(await issueMyPlusCode(DB, "901"));
  const manager = await login(await issueMyPlusCode(DB, "801"));

  const person = await DB.prepare("SELECT * FROM dey_people WHERE seller_key='a:x'").first();
  const actual = await request("me", { session: seller });
  assert.equal(actual.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await actual.json(), { role: "seller", report: sellerMessage(person) });
  const branch = await DB.prepare("SELECT * FROM dey_stores WHERE store_key='اراک'").first();
  const branches = (await DB.prepare("SELECT * FROM dey_stores").all()).results;
  const team = await (await request("me", { session: supervisor })).json();
  assert.deepEqual(team, { role: "supervisor", report: branchMessage(branch, [person], branches) });
  assert.doesNotMatch(team.report, /فروشنده دوم/);
  assert.equal((await request("branch?name=ساری", { session: supervisor })).status, 403);
  assert.equal((await request("winners", { session: seller })).status, 403);
  assert.equal((await request("network", { session: manager })).status, 200);
  assert.equal((await request("branch?name=ساری", { session: manager })).status, 200);

  const name = "reports?filename=" + encodeURIComponent("گزارش دی.xlsb");
  const bytes = Uint8Array.of(80, 75, 3, 4, 17);
  assert.equal((await request(name, { session: supervisor, method: "POST", body: bytes })).status, 403);
  assert.equal((await request(name, { session: manager, method: "POST", body: "invalid" })).status, 400);
  const uploaded = await request(name, { session: manager, method: "POST", body: bytes });
  assert.equal(uploaded.status, 202);
  const receipt = await uploaded.json();
  assert.equal(receipt.status, "pending");
  const duplicate = await (await request(name, { session: manager, method: "POST", body: bytes })).json();
  assert.deepEqual(duplicate, { ...receipt, duplicate: true });
  assert.equal(objects.size, 1);
  const { file_path } = await DB.prepare("SELECT file_path FROM reports WHERE id=?").bind(receipt.id).first();
  const download = await getMyPlusFile(env, file_path);
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes);
  const queue = await (await request("reports", { session: manager })).json();
  assert.equal(queue.pending, 1);
  assert.equal(queue.reports[0].id, receipt.id);

  await DB.prepare("DELETE FROM supervisors WHERE user_id='901'").run();
  assert.equal((await request("me", { session: supervisor })).status, 403);
  const nextCode = await issueMyPlusCode(DB, "701");
  assert.equal((await request("me", { session: seller })).status, 401);
  assert.equal((await request("login", { method: "POST", body: JSON.stringify({ code: oldSellerCode }) })).status, 401);
  const nextSeller = await login(nextCode);
  assert.equal((await request("logout", { session: nextSeller, method: "POST" })).status, 200);
  assert.equal((await request("me", { session: nextSeller })).status, 401);
});
