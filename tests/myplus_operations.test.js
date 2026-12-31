import { createHash } from "node:crypto";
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
  async function getStaffSession(code) {
    const result = await request("staff-login", { method: "POST", body: JSON.stringify({ code }) });
    assert.equal(result.status, 200);
    assert.match(result.headers.get("set-cookie"), /Secure; HttpOnly; SameSite=Strict/);
    return result.headers.get("set-cookie").split(";")[0];
  }

  assert.equal((await request("me")).status, 401);
  assert.equal((await request("staff-login", { method: "POST", origin: "https://another.test" })).status, 403);
  const oldSellerCode = await issueMyPlusCode(DB, "701");
  const oldLogin = { method: "POST", body: JSON.stringify({ code: oldSellerCode }) };
  assert.equal((await request("login", oldLogin)).status, 404);
  assert.equal((await request("staff-login", oldLogin)).status, 401);
  assert.equal((await request("activate", oldLogin)).status, 401);
  const previousSession = "f".repeat(32);
  await DB.prepare("INSERT INTO myplus_sessions VALUES(?,'701',?)")
    .bind(createHash("sha256").update(previousSession).digest("hex"), Math.floor(Date.now() / 1000) + 60).run();
  assert.equal((await request("me", { session: "__Secure-myplus-operations=" + previousSession })).status, 403);

  const legacySupervisorCode = await issueMyPlusCode(DB, "901");
  assert.equal((await request("staff-login", {
    method: "POST", body: JSON.stringify({ code: legacySupervisorCode }),
  })).status, 401);
  const oldManagerCode = await issueMyPlusCode(DB, "801");
  const manager = await getStaffSession(oldManagerCode);
  const supervisorOptions = {
    session: manager, method: "POST", body: JSON.stringify({ role: "supervisor", key: "901" }),
  };
  const missingSupervisor = await request("activation-issue", {
    ...supervisorOptions, body: JSON.stringify({ role: "supervisor", key: "702" }),
  });
  assert.equal(missingSupervisor.status, 404);
  const supervisorInviteResponse = await request("activation-issue", supervisorOptions);
  assert.equal(supervisorInviteResponse.status, 201);
  const supervisorInvite = await supervisorInviteResponse.json();
  const supervisorLogin = await request("activate", {
    method: "POST", body: JSON.stringify({ code: supervisorInvite.code }),
  });
  assert.equal(supervisorLogin.status, 200);
  const supervisor = supervisorLogin.headers.get("set-cookie").split(";")[0];
  const initialInvite = await (await request("activation-issue", {
    session: manager, method: "POST", body: JSON.stringify({ sellerKey: "a:x" }),
  })).json();
  const sellerLogin = await request("activate", {
    method: "POST", body: JSON.stringify({ code: initialInvite.code }),
  });
  assert.equal(sellerLogin.status, 200);
  const seller = sellerLogin.headers.get("set-cookie").split(";")[0];

  const person = await DB.prepare("SELECT * FROM dey_people WHERE seller_key='a:x'").first();
  const catalog = { schema: 1, source: "مرجع آزمایشی", paths: [["خانه و آشپزخانه غیربرقی","گروه","نوع",""],["","","",""]], items: [["1",0],["2",1]] };
  const catalogBody = { method: "POST", body: JSON.stringify(catalog) };
  assert.equal((await request("category-reference", { session: seller, ...catalogBody })).status, 403);
  assert.equal((await request("category-reference", { session: manager, method: "POST", body: "{}" })).status, 400);
  const added = await request("category-reference", { session: manager, ...catalogBody });
  assert.equal(added.status, 200);
  const { reference } = await added.json();
  assert.equal(reference.unclassified, 1);
  assert.match(reference.version, /^[a-f0-9]{64}$/);
  await DB.prepare("INSERT INTO myplus_coach_snapshot VALUES(1,17,?)").bind(JSON.stringify({
    version: reference.version, people: {
      "a:x": { sales: { value: 920, branch: [1, 1], network: [1, 2] } },
      "b:y": { sales: { value: 780 } },
    },
  })).run();
  await DB.prepare("INSERT INTO myplus_coach_history VALUES(1,12,?)").bind(JSON.stringify({
    version: reference.version, people: { "a:x": Array.from({ length: 12 }, () => [800, 4]) },
  })).run();
  const coach = await (await request("coach", { session: seller })).json();
  assert.equal(coach.sales.value, 920);
  assert.equal(coach.target, 800);
  assert.deepEqual(coach.previous, { sales: 800, orders: 4, basket: 200 });
  assert.equal(coach.day, 12);
  const supervisorResponse = await request("coach?store=ساری", { session: supervisor });
  assert.equal(supervisorResponse.status, 200);
  assert.equal(supervisorResponse.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await supervisorResponse.json(), {
    available: true, role: "supervisor", day: 12, store: "اراک",
    sales: 920, record: 800, bonus: 0.6, network: null,
    team: [{ name: "فروشنده اول", sales: 920, target: 800 }],
  });
  assert.equal((await request("activity", { session: supervisor })).status, 403);
  assert.equal((await request("activity", { session: seller })).status, 403);
  await request("coach", { session: seller });
  await request("me", { session: seller });
  const activity = await request("activity", { session: manager });
  assert.equal(activity.status, 200);
  assert.deepEqual((await activity.json()).rows, [
    { role: "seller", store: "اراک", eligible: 1, activated: 1, today: 1, weekly: 1, repeat_users: 0, coach: 1 },
    { role: "supervisor", store: "اراک", eligible: 1, activated: 1, today: 1, weekly: 1, repeat_users: 0, coach: 1 },
    { role: "seller", store: "ساری", eligible: 1, activated: 0, today: 0, weekly: 0, repeat_users: 0, coach: 0 },
  ]);
  assert.equal((await request("coach")).status, 401);
  await DB.prepare("UPDATE myplus_coach_snapshot SET report_id=16").run();
  assert.deepEqual(await (await request("coach", { session: seller })).json(), { available: false });
  const actual = await request("me", { session: seller });
  assert.equal(actual.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await actual.json(), { role: "seller", report: sellerMessage(person), reportDay: 12 });
  const branch = await DB.prepare("SELECT * FROM dey_stores WHERE store_key='اراک'").first();
  const branches = (await DB.prepare("SELECT * FROM dey_stores").all()).results;
  const team = await (await request("me", { session: supervisor })).json();
  assert.deepEqual(team, { role: "supervisor", report: branchMessage(branch, [person], branches), reportDay: 12 });
  assert.doesNotMatch(team.report, /فروشنده دوم/);
  assert.equal((await request("branch?name=ساری", { session: supervisor })).status, 403);
  assert.equal((await request("winners", { session: seller })).status, 403);
  assert.equal((await request("network", { session: manager })).status, 200);
  assert.equal((await request("branch?name=ساری", { session: manager })).status, 200);

  // Wallet grants on first visit, also for sessions that existed before rollout.
  const wallet = (session) => request("wallet", { session, method: "POST" });
  assert.equal((await wallet()).status, 401);
  assert.equal((await wallet(manager)).status, 403);
  const responses = await Promise.all([wallet(seller), wallet(seller), wallet(seller)]);
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      welcome: 1000000, showWelcome: true, promotion: 2400000,
      reportDay: 12, month: "دی ۱۴۰۵", total: 3400000,
    });
  }
  assert.equal((await request("wallet-summary", { session: seller })).status, 403);
  assert.equal((await request("wallet-acknowledge", { session: seller, method: "POST" })).status, 200);
  assert.equal((await (await wallet(seller)).json()).showWelcome, false);
  assert.equal((await (await wallet(supervisor)).json()).promotion, 600000);
  let summary = await (await request("wallet-summary", { session: manager })).json();
  assert.equal(summary.count, 2);
  assert.equal(summary.total, 2000000);
  await DB.prepare("UPDATE dey_people SET dey_m=830 WHERE seller_key='a:x'").run();
  assert.equal((await (await wallet(seller)).json()).total, 1600000);
  await DB.prepare("UPDATE dey_people SET dey_m=920 WHERE seller_key='a:x'").run();

  // Seller changes role using the same linked Bale identity: no second gift.
  await DB.prepare("INSERT INTO supervisors(user_id,store,store_key,display_name) VALUES('701','ساری','ساری','فروشنده اول')").run();
  const promotedInvite = await (await request("activation-issue", { session: manager, method: "POST",
    body: JSON.stringify({ role: "supervisor", key: "701" }) })).json();
  const promotedLogin = await request("activate", { method: "POST", body: JSON.stringify({ code: promotedInvite.code }) });
  const promotedSession = promotedLogin.headers.get("set-cookie").split(";")[0];
  const promotedWallet = await (await wallet(promotedSession)).json();
  assert.equal(promotedWallet.welcome, 1000000);
  assert.equal(promotedWallet.showWelcome, false);
  summary = await (await request("wallet-summary", { session: manager })).json();
  assert.equal(summary.count, 2);
  await DB.prepare("DELETE FROM supervisors WHERE user_id='701'").run();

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

  const uploaderTarget = { role: "uploader", key: "sales" };
  const uploaderIssue = { method: "POST", body: JSON.stringify(uploaderTarget) };
  assert.equal((await request("activation-issue", { session: supervisor, ...uploaderIssue })).status, 403);
  const managerDirectory = await (await request("activation-sellers", { session: manager })).json();
  assert.deepEqual(managerDirectory.uploaders, [{ key: "sales", name: "کارشناس بارگذاری فروش" }]);
  const startUploaderSession = async () => {
    const issued = await request("activation-issue", { session: manager, ...uploaderIssue });
    assert.equal(issued.status, 201);
    const { code } = await issued.json();
    const activated = await request("activate", { method: "POST", body: JSON.stringify({ code }) });
    assert.equal(activated.status, 200);
    return activated.headers.get("set-cookie").split(";")[0];
  };
  const uploader = await startUploaderSession();
  assert.deepEqual(await (await request("me", { session: uploader })).json(), { role: "uploader", uploads: true });
  assert.equal((await request("network", { session: uploader })).status, 403);
  assert.equal((await request("process", { session: uploader, method: "POST" })).status, 403);
  assert.equal((await request("activation-sellers", { session: uploader })).status, 403);
  assert.deepEqual(await (await request("reports", { session: uploader })).json(), { reports: [], pending: 0 });
  const uploaderDuplicate = await request(name, { session: uploader, method: "POST", body: bytes });
  assert.deepEqual(await uploaderDuplicate.json(), { duplicate: true });
  const uploaderFile = await request("reports?filename=expert.xlsb", {
    session: uploader, method: "POST", body: Uint8Array.of(...bytes, 20),
  });
  assert.equal(uploaderFile.status, 202);
  const uploaderReceipt = await uploaderFile.json();
  const ownQueue = await (await request("reports", { session: uploader })).json();
  assert.deepEqual(ownQueue.reports.map(row => row.id), [uploaderReceipt.id]);
  assert.equal(ownQueue.pending, 1);
  const nextUploader = await startUploaderSession();
  assert.equal((await request("me", { session: uploader })).status, 401);
  assert.equal((await request("me", { session: nextUploader })).status, 200);
  assert.equal((await request("activation-revoke", { session: manager, ...uploaderIssue })).status, 200);
  assert.equal((await request("me", { session: nextUploader })).status, 401);

  await DB.prepare(
    "INSERT INTO dey_people VALUES('a:new','اراک','اراک','فروشنده بدون حساب بله',600,650,12,17)"
  ).run();
  const sellerKey = "a:new";
  const issueOptions = { method: "POST", body: JSON.stringify({ sellerKey }) };
  assert.equal((await request("activation-sellers", { session: seller })).status, 403);
  assert.equal((await request("activation-issue", { session: supervisor, ...issueOptions })).status, 403);
  assert.equal((await request("activation-revoke", { session: seller, ...issueOptions })).status, 403);
  const roster = await (await request("activation-sellers", { session: manager })).json();
  assert(roster.sellers.some(row => row.seller_key === sellerKey && row.store === "اراک"));
  assert.deepEqual(roster.supervisors, [{ user_id: "901", store: "اراک", display_name: "سرپرست اول" }]);
  assert.equal((await request("network", { session: supervisor })).status, 403);
  assert.equal((await request("activate", {
    method: "POST", body: JSON.stringify({ code: supervisorInvite.code }),
  })).status, 401);
  assert.equal(await DB.prepare("SELECT user_id FROM dey_links WHERE seller_key=?").bind(sellerKey).first(), null);
  const issue = () => request("activation-issue", { session: manager, ...issueOptions });
  const activate = code => request("activate", { method: "POST", body: JSON.stringify({ code }) });
  const firstInvite = await (await issue()).json();
  const replacement = await issue();
  assert.equal(replacement.status, 201);
  const nextInvite = await replacement.json();
  assert.equal(new URL(nextInvite.link).pathname, "/myplus/");
  assert.equal(new URL(nextInvite.link).search, "");
  assert.equal(new URLSearchParams(new URL(nextInvite.link).hash.slice(1)).get("activate"), nextInvite.code);
  assert.equal((await activate(firstInvite.code)).status, 401);
  const redeems = await Promise.all([activate(nextInvite.code), activate(nextInvite.code)]);
  assert.deepEqual(redeems.map(response => response.status).sort(), [200, 401]);
  const direct = redeems.find(response => response.ok).headers.get("set-cookie").split(";")[0];
  const directProfile = await (await request("me", { session: direct })).json();
  assert.deepEqual(directProfile, { role: "seller", report: sellerMessage({ target_m: 600, dey_m: 650 }), reportDay: 12 });
  assert.equal((await request("network", { session: direct })).status, 403);
  const pendingInvite = await (await issue()).json();
  assert.equal((await request("activation-revoke", { session: manager, ...issueOptions })).status, 200);
  assert.equal((await request("me", { session: direct })).status, 401);
  assert.equal((await activate(pendingInvite.code)).status, 401);
  assert.equal((await request("me", { session: seller })).status, 200);
  const expiredInvite = await (await issue()).json();
  await DB.prepare("UPDATE myplus_invites SET expires=0 WHERE seller_key=?").bind(sellerKey).run();
  assert.equal((await activate(expiredInvite.code)).status, 401);

  const pendingSupervisor = await (await request("activation-issue", supervisorOptions)).json();
  await DB.prepare("DELETE FROM supervisors WHERE user_id='901'").run();
  assert.equal((await request("me", { session: supervisor })).status, 403);
  assert.equal((await activate(pendingSupervisor.code)).status, 401);
  assert.equal((await request("activation-revoke", supervisorOptions)).status, 200);
  assert.equal((await request("me", { session: supervisor })).status, 401);
  const nextCode = await issueMyPlusCode(DB, "801");
  assert.equal((await request("me", { session: manager })).status, 401);
  assert.equal((await request("staff-login", { method: "POST", body: JSON.stringify({ code: oldManagerCode }) })).status, 401);
  const nextManager = await getStaffSession(nextCode);
  assert.equal((await request("logout", { session: nextManager, method: "POST" })).status, 200);
  assert.equal((await request("me", { session: nextManager })).status, 401);
});
