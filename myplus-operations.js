import { sellerBonus, supervisorBonus } from "./dey_rules.js";
import { myPlusReportStorage, uploadLimit } from "./myplus-report-store.js";

const cookieName = "__Secure-myplus-operations";
const sessionSeconds = 30 * 24 * 60 * 60;
const activationSeconds = 24 * 60 * 60;
const sellerPrefix = "myplus-seller:";
const supervisorPrefix = "myplus-supervisor:";
export const salesUploaderId = "myplus-uploader:sales";
const activationSubjects =
  "SELECT seller_key AS invite_key,'" + sellerPrefix + "'||seller_key AS account_id FROM dey_people " +
  "UNION ALL SELECT '" + supervisorPrefix + "'||user_id AS invite_key,'" +
  supervisorPrefix + "'||user_id AS account_id FROM supervisors " +
  "UNION ALL SELECT '" + salesUploaderId + "','" + salesUploaderId + "'";
const activityRoster =
  "SELECT '" + sellerPrefix + "'||seller_key AS account_id, 'seller' AS role, store FROM dey_people " +
  "UNION ALL SELECT '" + supervisorPrefix + "'||user_id, 'supervisor', store FROM supervisors";
const tehranDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tehran", year: "numeric", month: "2-digit", day: "2-digit" });
const codePattern = /^[a-f0-9]{32}$/;
const reportPrefix = "myplus/";
const categoryPolicy = 2;
const nonElectricRoot = "خانه و آشپزخانه غیربرقی";

function hex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

async function digest(bytes) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

const hash = value => digest(new TextEncoder().encode(value));
const randomCode = () => hex(crypto.getRandomValues(new Uint8Array(16)));
const now = () => Math.floor(Date.now() / 1000);

function activationTarget(input) {
  const role = input?.role ?? "seller";
  const key = input?.key ?? input?.sellerKey;
  if (typeof key !== "string" || !key || key.length > 512) return null;
  if (role === "supervisor") {
    const accountId = supervisorPrefix + key;
    return { inviteKey: accountId, accountId };
  }
  if (role === "uploader" && key === "sales") return { inviteKey: salesUploaderId, accountId: salesUploaderId };
  if (role !== "seller" || key.startsWith(supervisorPrefix) || key === salesUploaderId) return null;
  return { inviteKey: key, accountId: sellerPrefix + key };
}

export function myPlusSellerKey(userId) {
  return userId.startsWith(sellerPrefix) ? userId.slice(sellerPrefix.length) : null;
}

export function myPlusSupervisorId(userId) {
  return userId.startsWith(supervisorPrefix) ? userId.slice(supervisorPrefix.length) : null;
}

function cookie(value, age) {
  return cookieName + "=" + value + "; Path=/myplus/api/; Max-Age=" + age +
    "; Secure; HttpOnly; SameSite=Strict";
}

function json(data, status = 200, sessionCookie) {
  const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
  if (sessionCookie) headers["Set-Cookie"] = sessionCookie;
  return new Response(JSON.stringify(data), { status, headers });
}

export async function initializeMyPlus(db) {
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS myplus_accounts(user_id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE)"),
    db.prepare("CREATE TABLE IF NOT EXISTS myplus_sessions(session_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS myplus_invites(seller_key TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL, issued_by TEXT NOT NULL, used_session TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS myplus_category_reference(id INTEGER PRIMARY KEY CHECK(id=1), version TEXT NOT NULL, source TEXT NOT NULL, codes INTEGER NOT NULL, unclassified INTEGER NOT NULL, payload TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)"),
    db.prepare("CREATE TABLE IF NOT EXISTS myplus_activated(user_id TEXT PRIMARY KEY)"),
    db.prepare("CREATE TABLE IF NOT EXISTS myplus_welcome_grants(person_key TEXT PRIMARY KEY, seller_key TEXT UNIQUE, role TEXT NOT NULL, name TEXT NOT NULL, store TEXT NOT NULL, amount INTEGER NOT NULL CHECK(amount=1000000), granted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, acknowledged_at TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS myplus_activity(day TEXT NOT NULL,user_id TEXT NOT NULL,coach INTEGER NOT NULL,PRIMARY KEY(day,user_id))"),
    db.prepare("INSERT OR IGNORE INTO myplus_activated SELECT subject.account_id FROM myplus_invites AS invite " +
      "JOIN (" + activationSubjects + ") AS subject ON subject.invite_key=invite.seller_key WHERE invite.used_session IS NOT NULL"),
    db.prepare("CREATE INDEX IF NOT EXISTS myplus_sessions_user ON myplus_sessions(user_id)"),
    db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS myplus_active_upload ON reports(file_id) WHERE file_id LIKE 'myplus:%' AND status IN ('pending','processing','done')"),
  ]);
}

export async function issueMyPlusCode(db, userId) {
  const code = randomCode();
  await db.batch([
    db.prepare("INSERT INTO myplus_accounts(user_id,code_hash) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET code_hash=excluded.code_hash")
      .bind(userId, await hash(code)),
    db.prepare("DELETE FROM myplus_sessions WHERE user_id=?").bind(userId),
  ]);
  return code;
}

async function readBody(request, limit) {
  if (!request.body || Number(request.headers.get("content-length")) > limit) return null;
  const reader = request.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return new Blob(chunks);
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

async function categoryReference(env, request, kick) {
  const db = env.DB;
  if (request.method === "GET") {
    const ref = await db.prepare(
      "SELECT source,codes,unclassified,version,updated_at FROM myplus_category_reference WHERE id=1"
    ).first();
    return json({ reference: ref ?? null });
  }
  const blob = await readBody(request, 1_000_000);
  if (!blob) return json({ error: "invalid_category_reference" }, 400);
  let document;
  try { document = JSON.parse(await blob.text()); }
  catch { return json({ error: "invalid_category_reference" }, 400); }
  const { schema, source, paths, items } = document || {};
  if (schema !== 1 || typeof source !== "string" || !source.trim() || source.length > 200 ||
      !Array.isArray(paths) || !paths.length || paths.length > 5000 ||
      !paths.every(path => Array.isArray(path) && path.length === 4 &&
        path.every(value => typeof value === "string" && value.length <= 160) &&
        (path.every(value => !value) || path.slice(0, 3).every(Boolean))) ||
      !Array.isArray(items) || !items.length || items.length > 30000) {
    return json({ error: "invalid_category_reference" }, 400);
  }
  const unique = new Set();
  let nonElectric = 0, unclassified = 0;
  for (const item of items) {
    if (!Array.isArray(item) || item.length !== 2) return json({ error: "invalid_category_reference" }, 400);
    const [sku, index] = item;
    if (typeof sku !== "string" || !/^\d{1,32}$/.test(sku) || unique.has(sku) ||
        !Number.isInteger(index) || !paths[index]) return json({ error: "invalid_category_reference" }, 400);
    unique.add(sku);
    if (paths[index][0] === nonElectricRoot) nonElectric++;
    if (!paths[index][0]) unclassified++;
  }
  if (!nonElectric) return json({ error: "invalid_category_reference" }, 400);
  const payload = JSON.stringify({ schema, source, paths, items });
  const version = await hash(payload);
  await db.prepare(
    "INSERT INTO myplus_category_reference(id,version,source,codes,unclassified,payload) VALUES(1,?,?,?,?,?) " +
    "ON CONFLICT(id) DO UPDATE SET version=excluded.version,source=excluded.source,codes=excluded.codes," +
    "unclassified=excluded.unclassified,payload=excluded.payload,updated_at=CURRENT_TIMESTAMP"
  ).bind(version, source, items.length, unclassified, payload).run();
  await kick(env).catch(() => {});
  return json({ reference: { source, version, codes: items.length, unclassified } });
}

async function staffLogin(env, request, canSignIn) {
  const db = env.DB;
  const body = await readBody(request, 256);
  if (!body) return json({ error: "invalid_code" }, 400);
  const input = JSON.parse(await body.text());
  const code = typeof input?.code === "string" ? input.code.trim().toLowerCase() : "";
  if (!codePattern.test(code)) return json({ error: "invalid_code" }, 401);
  const codeHash = await hash(code);
  const account = await db.prepare("SELECT user_id FROM myplus_accounts WHERE code_hash=?")
    .bind(codeHash).first();
  if (!account || !(await canSignIn(env, account.user_id))) return json({ error: "invalid_code" }, 401);
  const session = randomCode();
  const result = await db.prepare(
    "INSERT INTO myplus_sessions(session_hash,user_id,expires) SELECT ?,user_id,? FROM myplus_accounts WHERE code_hash=?"
  ).bind(await hash(session), now() + sessionSeconds, codeHash).run();
  if (!result.meta.changes) return json({ error: "invalid_code" }, 401);
  await db.prepare("DELETE FROM myplus_sessions WHERE expires<=?").bind(now()).run();
  return json({ ok: true }, 200, cookie(session, sessionSeconds));
}

async function changeUserAccess(db, request, managerId, revoke) {
  const body = await readBody(request, 2048);
  if (!body) return json({ error: "invalid_input" }, 400);
  const target = activationTarget(JSON.parse(await body.text()));
  if (!target) return json({ error: "invalid_input" }, 400);
  const { inviteKey, accountId } = target;
  if (revoke) {
    await db.batch([
      db.prepare("DELETE FROM myplus_invites WHERE seller_key=?").bind(inviteKey),
      db.prepare("DELETE FROM myplus_sessions WHERE user_id=?").bind(accountId),
    ]);
    return json({ ok: true });
  }
  const code = randomCode();
  const expires = now() + activationSeconds;
  const issued = await db.prepare(
    "INSERT INTO myplus_invites(seller_key,code_hash,expires,issued_by) " +
    "SELECT invite_key,?,?,? FROM (" + activationSubjects + ") WHERE invite_key=? " +
    "ON CONFLICT(seller_key) DO UPDATE SET code_hash=excluded.code_hash,expires=excluded.expires," +
    "issued_by=excluded.issued_by,used_session=NULL RETURNING seller_key"
  ).bind(await hash(code), expires, managerId, inviteKey).first();
  if (!issued) return json({ error: "activation_account_unavailable" }, 404);
  const link = new URL("/myplus/", request.url);
  link.hash = new URLSearchParams({ activate: code }).toString();
  return json({ code, link: link.href, expires }, 201);
}

async function activate(db, request) {
  const body = await readBody(request, 256);
  if (!body) return json({ error: "invalid_activation" }, 400);
  const input = JSON.parse(await body.text());
  const code = typeof input?.code === "string" ? input.code.trim().toLowerCase() : "";
  if (!codePattern.test(code)) return json({ error: "invalid_activation" }, 401);

  const session = randomCode();
  const sessionHash = await hash(session);
  const current = now();
  // D1 batches are transactional. Only the request that consumes the code creates a session.
  const [, created] = await db.batch([
    db.prepare(
      "UPDATE myplus_invites SET used_session=? WHERE code_hash=? AND expires>? AND used_session IS NULL " +
      "AND EXISTS (SELECT 1 FROM (" + activationSubjects + ") AS subject WHERE subject.invite_key=myplus_invites.seller_key)"
    ).bind(sessionHash, await hash(code), current),
    db.prepare(
      "INSERT INTO myplus_sessions(session_hash,user_id,expires) SELECT ?,subject.account_id,? " +
      "FROM myplus_invites JOIN (" + activationSubjects + ") AS subject ON subject.invite_key=myplus_invites.seller_key " +
      "WHERE used_session=?"
    ).bind(sessionHash, current + sessionSeconds, sessionHash),
    db.prepare(
      "DELETE FROM myplus_sessions WHERE user_id=? AND session_hash<>? AND " +
      "EXISTS (SELECT 1 FROM myplus_invites WHERE seller_key=? AND used_session=?)"
    ).bind(salesUploaderId, sessionHash, salesUploaderId, sessionHash),
    db.prepare("INSERT OR IGNORE INTO myplus_activated SELECT user_id FROM myplus_sessions WHERE session_hash=?")
      .bind(sessionHash),
    db.prepare("DELETE FROM myplus_sessions WHERE expires<=?").bind(current),
  ]);
  if (!created.meta.changes) return json({ error: "invalid_activation" }, 401);
  return json({ ok: true }, 200, cookie(session, sessionSeconds));
}

async function upload(env, request, userId, kick) {
  const storage = myPlusReportStorage(env);
  if (!storage) return json({ error: "uploads_unavailable" }, 503);
  const filename = new URL(request.url).searchParams.get("filename") || "";
  if (filename.length > 200 || !/^[^/\\\u0000-\u001f]+\.xlsb$/i.test(filename)) {
    return json({ error: "invalid_file" }, 400);
  }
  if (!request.body) return json({ error: "invalid_file" }, 400);
  const body = await readBody(request, uploadLimit);
  if (!body) return json({ error: "file_too_large" }, 413);
  const size = body.size;
  const bytes = await body.arrayBuffer();
  const header = new Uint8Array(bytes, 0, Math.min(4, size));
  if (header.join(",") !== "80,75,3,4") return json({ error: "invalid_file" }, 400);

  const id = "myplus:" + await digest(bytes);
  const reference = await env.DB.prepare("SELECT version FROM myplus_category_reference WHERE id=1").first();
  const fileId = reference ? id + ":" + reference.version + ":" + categoryPolicy : id;
  const existing = () => env.DB.prepare(
    "SELECT id,status,uploader_user_id FROM reports WHERE file_id=? AND status IN ('pending','processing','done') LIMIT 1"
  ).bind(fileId).first();
  async function duplicateReceipt(report) {
    if (report.status === "pending") await kick(env);
    if (userId === salesUploaderId && report.uploader_user_id !== userId) return json({ duplicate: true });
    return json({ id: report.id, status: report.status, duplicate: true });
  }
  const previous = await existing();
  if (previous) return duplicateReceipt(previous);
  const path = reportPrefix + crypto.randomUUID();
  await storage.put(path, bytes);
  let row;
  try {
    row = await env.DB.prepare(
      "INSERT INTO reports(file_id,file_name,file_size,file_path,uploader_user_id,uploader_chat_id,status) VALUES(?,?,?,?,?,NULL,'pending') RETURNING id,status"
    ).bind(fileId, filename, size, path, userId).first();
  } catch (error) {
    const duplicate = await existing();
    await removeMyPlusFile(env, path);
    if (!duplicate) throw error;
    return duplicateReceipt(duplicate);
  }
  await kick(env);
  return json(row, 202);
}

export async function getMyPlusFile(env, path) {
  if (!path.startsWith(reportPrefix)) return undefined;
  const file = await myPlusReportStorage(env)?.get(path);
  return file ? new Response(file.body, { headers: { "Content-Type": "application/octet-stream" } }) :
    json({ error: "not_found" }, 404);
}

export async function removeMyPlusFile(env, path) {
  if (path?.startsWith(reportPrefix)) {
    await myPlusReportStorage(env)?.delete(path).catch(() => {});
  }
}

async function uploadHistory(db, owner) {
  const filter = owner ? " WHERE uploader_user_id=?" : "";
  const history = db.prepare(
    "SELECT id,file_name,status,created_at,processed_at,matched_sellers," +
    "CASE WHEN status='error' THEN substr(note,1,250) END AS error FROM reports" +
    filter + " ORDER BY id DESC LIMIT 10"
  );
  const queued = db.prepare("SELECT COUNT(*) AS count FROM reports WHERE status='pending'" +
    (owner ? " AND uploader_user_id=?" : ""));
  const [latest, queue] = await db.batch(owner ? [history.bind(owner), queued.bind(owner)] : [history, queued]);
  return json({ reports: latest.results, pending: queue.results[0].count });
}

async function recordActivity(db, userId, coach = false) {
  try {
    await db.prepare("INSERT INTO myplus_activity(day,user_id,coach) VALUES(?,?,?) " +
      "ON CONFLICT(day,user_id) DO UPDATE SET coach=1 WHERE excluded.coach=1 AND myplus_activity.coach=0")
      .bind(tehranDay.format(new Date()), userId, Number(coach)).run();
  } catch (error) {
    console.error("MyPlus activity recording failed", error.name);
  }
}

async function activitySummary(db) {
  const today = Date.now();
  const day = offset => tehranDay.format(new Date(today - offset * 86400000));
  const result = await db.prepare(
    "WITH usage AS (SELECT user_id, COUNT(*) AS days, MAX(day=?) AS today, MAX(coach) AS coach " +
    "FROM myplus_activity WHERE day BETWEEN ? AND ? GROUP BY user_id), " +
    "roster AS (" + activityRoster + ") " +
    "SELECT roster.role, roster.store, COUNT(*) AS eligible, COUNT(activated.user_id) AS activated, " +
    "COALESCE(SUM(usage.today),0) AS today, COUNT(usage.user_id) AS weekly, " +
    "COALESCE(SUM(usage.days>1),0) AS repeat_users, COALESCE(SUM(usage.coach),0) AS coach " +
    "FROM roster LEFT JOIN usage ON usage.user_id=roster.account_id " +
    "LEFT JOIN myplus_activated AS activated ON activated.user_id=roster.account_id " +
    "GROUP BY roster.role, roster.store ORDER BY roster.store, roster.role"
  ).bind(day(0), day(6), day(0)).all();
  return json({ rows: result.results });
}

const welcomeAmount = 1000000;

async function walletSubject(db, userId, identity) {
  if (identity.role === "seller") {
    const seller = identity.person;
    const links = (await db.prepare("SELECT user_id FROM dey_links WHERE seller_key=?")
      .bind(seller.seller_key).all()).results;
    if (links.length > 1) return null;
    return {
      personKey: links.length ? "bale:" + links[0].user_id : "seller:" + seller.seller_key,
      sellerKey: seller.seller_key, name: seller.seller_name, store: seller.store,
    };
  }
  const supervisor = identity.supervisor;
  const linked = await db.prepare("SELECT seller_key FROM dey_links WHERE user_id=?")
    .bind(myPlusSupervisorId(userId)).first();
  return { personKey: "bale:" + myPlusSupervisorId(userId),
    sellerKey: linked?.seller_key ?? null, name: supervisor.display_name || "سوپروایزر",
    store: supervisor.store };
}

async function personalWallet(db, userId, identity, acknowledge = false) {
  const subject = await walletSubject(db, userId, identity);
  if (!subject) return json({ error: "wallet_identity_review" }, 409);
  const { personKey, sellerKey, name, store } = subject;
  // Canonical linked identity plus the existing seller key: neither device, code
  // rotation nor a known seller-to-supervisor transition can duplicate this gift.
  const predicate = "person_key=? OR seller_key=?";
  if (acknowledge) {
    await db.prepare("UPDATE myplus_welcome_grants SET acknowledged_at=COALESCE(acknowledged_at,CURRENT_TIMESTAMP) WHERE " + predicate)
      .bind(personKey, sellerKey).run();
    return json({ ok: true });
  }
  const [, , , result] = await db.batch([
    db.prepare("INSERT OR IGNORE INTO myplus_welcome_grants(person_key,seller_key,role,name,store,amount) VALUES(?,?,?,?,?,?)")
      .bind(personKey, sellerKey, identity.role, name, store, welcomeAmount),
    db.prepare("UPDATE OR IGNORE myplus_welcome_grants SET person_key=? WHERE seller_key=? AND person_key LIKE 'seller:%' AND ? LIKE 'bale:%'")
      .bind(personKey, sellerKey, personKey),
    db.prepare("UPDATE OR IGNORE myplus_welcome_grants SET seller_key=? WHERE person_key=? AND seller_key IS NULL AND ? IS NOT NULL")
      .bind(sellerKey, personKey, sellerKey),
    db.prepare("SELECT amount,acknowledged_at FROM myplus_welcome_grants WHERE " + predicate + " ORDER BY granted_at LIMIT 1")
      .bind(personKey, sellerKey),
  ]);
  const grant = result.results[0];
  if (!grant) return json({ error: "wallet_unavailable" }, 503);
  const record = identity.role === "seller" ? identity.person : identity.branchSnapshot?.branch;
  const valid = record && Number.isFinite(record.target_m) && record.target_m >= 0 && Number.isFinite(record.dey_m);
  const promotion = valid ? Math.round((identity.role === "seller" ? sellerBonus : supervisorBonus)
    (record.target_m, record.dey_m) * 1000000) : null;
  return json({ welcome: grant.amount, showWelcome: !grant.acknowledged_at,
    promotion, reportDay: identity.reportDay ?? null, month: "دی ۱۴۰۵",
    total: grant.amount + (promotion ?? 0) });
}

async function walletSummary(db) {
  const { results } = await db.prepare(
    "SELECT name,store,role,amount,granted_at FROM myplus_welcome_grants ORDER BY granted_at DESC,name"
  ).all();
  return json({ count: results.length, total: results.reduce((sum, row) => sum + row.amount, 0), recipients: results });
}

export async function serveMyPlus(request, env, operations) {
  const url = new URL(request.url);
  const route = url.pathname.slice("/myplus/api/".length);
  if (request.method !== "GET" && (request.method !== "POST" ||
      request.headers.get("Origin") !== url.origin)) return json({ error: "forbidden" }, 403);

  const db = env.DB;
  if (route === "login") return json({ error: "not_found" }, 404);
  if (route === "staff-login" && request.method === "POST") {
    try { return await staffLogin(env, request, operations.staff); }
    catch (error) {
      if (error instanceof SyntaxError) return json({ error: "invalid_code" }, 400);
      throw error;
    }
  }
  if (route === "activate" && request.method === "POST") {
    try { return await activate(db, request); }
    catch (error) {
      if (error instanceof SyntaxError) return json({ error: "invalid_activation" }, 400);
      throw error;
    }
  }
  const session = request.headers.get("Cookie")?.split(";").map(value => value.trim())
    .find(value => value.startsWith(cookieName + "="))?.slice(cookieName.length + 1);
  if (!codePattern.test(session ?? "")) return json({ error: "unauthenticated" }, 401);
  const sessionHash = await hash(session);
  const account = await db.prepare(
    "SELECT user_id FROM myplus_sessions WHERE session_hash=? AND expires>?"
  ).bind(sessionHash, now()).first();
  if (!account) return json({ error: "unauthenticated" }, 401);
  if (route === "logout" && request.method === "POST") {
    await db.prepare("DELETE FROM myplus_sessions WHERE session_hash=?").bind(sessionHash).run();
    return json({ ok: true }, 200, cookie("", 0));
  }
  const userId = account.user_id;
  const identity = await operations.identity(env, userId);
  if (!identity) return json({ error: "forbidden" }, 403);
  if (route === "me" && request.method === "GET") {
    const { role, report, reportDay } = identity;
    if (role === "seller" || role === "supervisor") await recordActivity(db, userId);
    return json(role === "manager" || role === "uploader"
      ? { role, report, uploads: Boolean(myPlusReportStorage(env)) }
      : { role, report, reportDay });
  }
  if ((route === "wallet" || route === "wallet-acknowledge") && request.method === "POST") {
    if (identity.role !== "seller" && identity.role !== "supervisor") return json({ error: "forbidden" }, 403);
    return personalWallet(db, userId, identity, route === "wallet-acknowledge");
  }
  if (route === "coach" && request.method === "GET" && identity.role === "seller") {
    const answer = await operations.coach(env, identity.person);
    if (answer.available) await recordActivity(db, userId, true);
    return json(answer);
  }
  if (route === "coach" && request.method === "GET" && identity.role === "supervisor") {
    const answer = await operations.supervisorCoach(identity.branchSnapshot);
    if (answer.available) await recordActivity(db, userId, true);
    return json(answer);
  }
  if (route === "reports" && (identity.role === "manager" || identity.role === "uploader")) {
    if (request.method === "GET") return uploadHistory(db, identity.role === "uploader" ? userId : null);
    if (request.method === "POST") return upload(env, request, userId, operations.kick);
  }
  if (identity.role !== "manager") return json({ error: "forbidden" }, 403);
  if (route === "activity" && request.method === "GET") return activitySummary(db);
  if (route === "wallet-summary" && request.method === "GET") return walletSummary(db);
  if (route === "category-reference") return categoryReference(env, request, operations.kick);
  if (route === "activation-sellers" && request.method === "GET") {
    const [sellers, supervisors] = await db.batch([
      db.prepare("SELECT seller_key,seller_name,store FROM dey_people ORDER BY store,seller_name,seller_key"),
      db.prepare("SELECT user_id,display_name,store FROM supervisors ORDER BY store,display_name,user_id"),
    ]);
    return json({
      sellers: sellers.results, supervisors: supervisors.results,
      uploaders: [{ key: "sales", name: "کارشناس بارگذاری فروش" }],
    });
  }
  if ((route === "activation-issue" || route === "activation-revoke") && request.method === "POST") {
    try { return await changeUserAccess(db, request, userId, route === "activation-revoke"); }
    catch (error) {
      if (error instanceof SyntaxError) return json({ error: "invalid_input" }, 400);
      throw error;
    }
  }
  if (route === "network" && request.method === "GET") return json({ report: await operations.network(env) });
  if (route === "winners" && request.method === "GET") {
    return json({ report: (await operations.winners(env)).join("\n\n") });
  }
  if (route === "branch" && request.method === "GET") {
    const name = url.searchParams.get("name");
    return name && name.length <= 120 ? json({ report: await operations.branch(env, name) }) :
      json({ error: "invalid_branch" }, 400);
  }
  if (route === "process" && request.method === "POST") return json(await operations.kick(env));
  if (route === "replace-supervisor" && request.method === "POST") {
    const body = await readBody(request, 2048);
    if (!body) return json({ error: "invalid_input" }, 400);
    let command;
    try { command = JSON.parse(await body.text())?.command; }
    catch (error) {
      if (error instanceof SyntaxError) return json({ error: "invalid_input" }, 400);
      throw error;
    }
    if (typeof command !== "string" || command.length > 300) return json({ error: "invalid_input" }, 400);
    const report = await operations.replace(env, userId, command);
    return report === null ? json({ error: "invalid_input" }, 400) : json({ report });
  }
  return json({ error: "not_found" }, 404);
}
