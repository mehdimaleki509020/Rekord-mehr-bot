import { managerReport } from "./coach_manager.js";
import { opsUpload, opsAdminCommand, opsHttp } from "./coach_ops.js";
import { knowledgeHttp } from "./coach_knowledge_http.js";
import { kbChat } from "./coach_knowledge.js";
import { pilotAdminSetupPage } from "./coach_pilot_admin.js";
import { balePilotSetupPage } from "./coach_bale_setup.js";
import { sellerTarget, sellerBonus, supervisorBonus } from "./aban_rules.js";
import { coachMessage, coachPreviewSmoke } from "./coach_hooshi.js";
import { verifiedCoachSeller, approveCoachSeller } from "./coach_access.js";
import { ensureCoachMetricsTable } from "./coach_metrics.js";
import { importCoachBatch, coachImportPage, coachImportMaxBytes } from "./coach_import.js";

const REPO = "mehdimaleki509020/Rekord-mehr-bot";
const AUD = "rekord-mehr-bot-processor";
const ISS = "https://token.actions.githubusercontent.com";
const WORKFLOW = REPO + "/.github/workflows/process-report.yml@refs/heads/main";
const DISPATCH_URL = "https://api.github.com/repos/" + REPO +
  "/actions/workflows/process-report.yml/dispatches";
let initialized = false;
let jwks = { until: 0, keys: [] };

const norm = (value) => String(value ?? "").normalize("NFKC")
  .replace(/[يىئ]/g, "ی").replace(/ك/g, "ک").replace(/[ۀة]/g, "ه")
  .replace(/[أإٱآ]/g, "ا").replace(/ؤ/g, "و")
  .replace(/[‌‎‏ـ]/g, " ").replace(/\p{M}/gu, "")
  .replace(/\s+/g, " ").trim().toLowerCase();
const key = (value) => norm(value).replace(/[^0-9A-Za-z\u0600-\u06FF]/g, "");
const nameKey = (value) => {
  const words = norm(value).split(" ").filter(Boolean);
  for (let size = 1; size <= Math.floor(words.length / 2); size++) {
    if (words.length % size !== 0) continue;
    if (words.every((word, index) => word === words[index % size])) {
      return key(words.slice(0, size).join(" "));
    }
  }
  return key(value);
};
const token = (env) => env.COACH_PILOT_PREVIEW === "yes"
  ? String(env.BALE_TEST_BOT_TOKEN || "")
  : (env.BALE_TOKEN || env.BALE_BOT_TOKEN || env.BOT_TOKEN || "");
export async function secretWebhookPath(env) {
  if (!token(env)) throw Error("BALE TOKEN NOT FOUND");
  // Bale does not provide a documented signed-update header. A long,
  // undisclosed URL path prevents arbitrary public POSTs impersonating admins.
  const input = new TextEncoder().encode("rekord-bale-webhook-v1:" + token(env));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return "/webhook/" + Array.from(digest.slice(0, 20), (byte) =>
    byte.toString(16).padStart(2, "0")).join("");
}
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json; charset=utf-8" },
});
const money = (n) => {
  const v = Number(n || 0);
  if (Math.abs(v) >= 1000) return (v / 1000).toLocaleString("fa-IR", { maximumFractionDigits: 2 }) + " میلیارد تومان";
  return v.toLocaleString("fa-IR", { maximumFractionDigits: 2 }) + " میلیون تومان";
};

async function bale(env, method, payload) {
  if (!token(env)) throw Error("BALE TOKEN NOT FOUND");
  const options = payload === undefined ? {} : {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
  };
  const response = await fetch("https://tapi.bale.ai/bot" + token(env) + "/" + method, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) throw Error("Bale " + method + ": " + (data.description || response.status));
  return data;
}
const send = (env, chat, text) => {
  // Injectable transport exists only in the Preview CI's internal synthetic request.
  // Never sends a real Bale message or requires BALE_TOKEN during the test.
  if (env.COACH_PILOT_PREVIEW === "yes" && typeof env.__coachTestSend === "function")
    return env.__coachTestSend(chat, String(text));
  return chat ? bale(env, "sendMessage", { chat_id: chat, text }) : Promise.resolve();
};

// GitHub cron is best-effort and may run hours late. When a fine-grained
// Actions:write token is configured as a Worker secret, dispatch immediately.
// The scheduled job remains a fallback if dispatch fails or is not configured.
export async function dispatchProcessor(env, requestFetch = fetch) {
  const secret = String(env.GITHUB_ACTIONS_TOKEN || "").trim();
  if (!secret) return { ok: false, reason: "not_configured" };
  try {
    const response = await requestFetch(DISPATCH_URL, {
      method: "POST",
      headers: {
        authorization: "Bearer " + secret,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "rekord-mehr-bot",
      },
      body: JSON.stringify({ ref: "main" }),
    });
    if (!response.ok) {
      console.log("GitHub dispatch failed with HTTP", response.status);
      return { ok: false, reason: "github_http_" + response.status };
    }
    return { ok: true };
  } catch (err) {
    console.log("GitHub dispatch connection failed:", String(err?.name || "network_error"));
    return { ok: false, reason: "network_error" };
  }
}

async function init(env) {
  if (initialized) return;
  if (!env.DB) throw Error("D1 binding DB is missing");
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS aban_people(seller_key TEXT PRIMARY KEY,store_key TEXT NOT NULL,store TEXT NOT NULL,seller_name TEXT NOT NULL,mehr_m REAL NOT NULL,aban_m REAL NOT NULL,days_elapsed INTEGER NOT NULL,report_id INTEGER NOT NULL)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS aban_people_store ON aban_people(store_key)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS aban_stores(store_key TEXT PRIMARY KEY,store TEXT NOT NULL,mehr_m REAL NOT NULL,aban_m REAL NOT NULL,days_elapsed INTEGER NOT NULL,report_id INTEGER NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS aban_links(user_id TEXT PRIMARY KEY,seller_key TEXT NOT NULL,linked_at TEXT DEFAULT CURRENT_TIMESTAMP)"),
    // Old tables remain intact, allowing previously registered Mehr users to migrate automatically.
    env.DB.prepare("CREATE TABLE IF NOT EXISTS sellers(seller_key TEXT PRIMARY KEY,store TEXT,store_key TEXT,seller_name TEXT,baseline_m REAL,target20_m REAL,target30_m REAL,target40_m REAL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS links(user_id TEXT PRIMARY KEY,seller_key TEXT,linked_at TEXT DEFAULT CURRENT_TIMESTAMP)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS reports(id INTEGER PRIMARY KEY AUTOINCREMENT,file_id TEXT,file_name TEXT,file_size INTEGER,file_path TEXT,uploader_user_id TEXT,uploader_chat_id TEXT,status TEXT DEFAULT 'pending',created_at TEXT DEFAULT CURRENT_TIMESTAMP,started_at TEXT,processed_at TEXT,matched_sellers INTEGER,sales_m REAL,note TEXT)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS reports_status ON reports(status,id)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS admins(user_id TEXT PRIMARY KEY,first_name TEXT,username TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS supervisors(user_id TEXT PRIMARY KEY,store TEXT,store_key TEXT,display_name TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS bot_migrations(id TEXT PRIMARY KEY,applied_at TEXT DEFAULT CURRENT_TIMESTAMP)"),
  ]);
  // One-time recovery for report 22, which was processed successfully by
  // GitHub Actions but failed on the old D1 parameter limit. Do not repeat
  // this recovery after another error; the migration marker is permanent.
  const recoveryId = "retry-report-22-after-d1-bind-fix";
  const migrated = await env.DB.prepare("SELECT id FROM bot_migrations WHERE id=?").bind(recoveryId).first();
  if (!migrated) {
    await env.DB.batch([
      env.DB.prepare("UPDATE reports SET status='pending',started_at=NULL,processed_at=NULL,note='Retry after D1 parameter fix' WHERE id=22 AND status='error' AND file_path IS NOT NULL"),
      env.DB.prepare("INSERT OR IGNORE INTO bot_migrations(id) VALUES(?)").bind(recoveryId),
    ]);
  }
  // An Aban-only export failed under the old rule. Requeue just the newest
  // failed report once, preserving older successful snapshots and reports.
  const abanRetry = "retry-latest-aban-only-20261031";
  const retried = await env.DB.prepare("SELECT id FROM bot_migrations WHERE id=?").bind(abanRetry).first();
  if (!retried) {
    await env.DB.batch([
      env.DB.prepare("UPDATE reports SET status='pending',started_at=NULL,processed_at=NULL,note='Retry Aban-only report with saved Mehr baseline' WHERE id=(SELECT MAX(id) FROM reports WHERE status='error' AND file_path IS NOT NULL) AND status='error' AND file_path IS NOT NULL"),
      env.DB.prepare("INSERT OR IGNORE INTO bot_migrations(id) VALUES(?)").bind(abanRetry),
    ]);
  }
  initialized = true;
}

export function sellerMessage(person) {
  const sold = Number(person.aban_m || 0);
  const target = sellerTarget(person.mehr_m);
  const bonus = sellerBonus(person.mehr_m, sold);
  const date = person.days_elapsed ? " تا " + Number(person.days_elapsed).toLocaleString("fa-IR") + " آبان" : " تا آخرین گزارش";
  return [
    "🏆 لیگ آبان | " + person.seller_name + " | " + person.store,
    "🎯 تارگت آبان: " + money(target),
    "📊 فروش" + date + ": " + money(sold),
    "💰 جایزه: " + money(bonus),
  ].join("\n");
}

export function branchMessage(branch, people) {
  const date = branch.days_elapsed ? " تا " + Number(branch.days_elapsed).toLocaleString("fa-IR") + " آبان" : " تا آخرین گزارش";
  const rewards = people.map((p) => sellerBonus(p.mehr_m, p.aban_m));
  const prize = supervisorBonus(branch.mehr_m, branch.aban_m, rewards);
  const lines = [
    "🏆 لیگ آبان | سوپروایزر " + branch.store,
    "🎯 حداقل تارگت: " + money(branch.mehr_m),
    "📊 فروش" + date + ": " + money(branch.aban_m),
    "💰 جایزه سوپروایزر: " + money(prize),
    "",
    "👥 فروشندگان (تارگت | فروش | جایزه):",
  ];
  people.sort((a, b) => Number(b.aban_m) - Number(a.aban_m));
  for (const p of people) {
    lines.push(p.seller_name + ": " + money(sellerTarget(p.mehr_m)) + " | " +
      money(p.aban_m) + " | " + money(sellerBonus(p.mehr_m, p.aban_m)));
  }
  return lines.join("\n");
}

export function networkMessage(branches) {
  if (!branches.length) return "⏳ هنوز گزارشی برای شبکه بارگذاری نشده است.";
  const sorted = [...branches].sort((a, b) =>
    Number(b.aban_m || 0) - Number(a.aban_m || 0) ||
    String(a.store).localeCompare(String(b.store), "fa"));
  const total = sorted.reduce((sum, store) => sum + Number(store.aban_m || 0), 0);
  const day = Math.max(0, ...sorted.map((store) => Number(store.days_elapsed || 0)));
  const date = day ? " تا " + day.toLocaleString("fa-IR") + " آبان" : " تا آخرین گزارش";
  return [
    "📊 شبکه غیربرقی | فروش" + date,
    "کل فروش: " + money(total),
    "",
    ...sorted.map((store, index) =>
      (index + 1).toLocaleString("fa-IR") + ") " + store.store + ": " + money(store.aban_m)),
  ].join("\n");
}

// A private, read-only manager report. Use the same target and award functions
// as the seller panels, so displayed winners always match the bot's rules.
export function winnersMessages(people) {
  const winners = people.map((person) => ({
    ...person,
    award: sellerBonus(person.mehr_m, person.aban_m),
  })).filter((person) => person.award > 0)
    .sort((a, b) => b.award - a.award || Number(b.aban_m) - Number(a.aban_m) ||
      String(a.seller_name).localeCompare(String(b.seller_name), "fa"));
  const day = Math.max(0, ...people.map((person) => Number(person.days_elapsed || 0)));
  const date = day ? " تا " + day.toLocaleString("fa-IR") + " آبان" : " تا آخرین گزارش";
  if (!winners.length) return [[
    "🏆 فهرست پاداش فروشندگان" + date,
    "هنوز هیچ فروشنده‌ای به تارگت دریافت پاداش نرسیده است.",
  ].join("\n")];

  const perPage = 20;
  const pageCount = Math.ceil(winners.length / perPage);
  const total = winners.reduce((sum, person) => sum + person.award, 0);
  const pages = [];
  for (let start = 0; start < winners.length; start += perPage) {
    const page = Math.floor(start / perPage) + 1;
    const lines = [
      "🏆 مشمولان پاداش آبان" + date + " | صفحه " +
        page.toLocaleString("fa-IR") + " از " + pageCount.toLocaleString("fa-IR"),
    ];
    if (page === 1) lines.push(
      "👥 تعداد مشمولان: " + winners.length.toLocaleString("fa-IR") + " نفر",
      "💰 مجموع پاداش فعلی: " + money(total),
      "",
    );
    for (const [index, person] of winners.slice(start, start + perPage).entries()) {
      lines.push((start + index + 1).toLocaleString("fa-IR") + ") " +
        person.seller_name + " | " + person.store +
        " | پاداش: " + money(person.award));
    }
    if (page === pageCount) lines.push("\nمبالغ تا پایان ماه موقت هستند.");
    pages.push(lines.join("\n"));
  }
  return pages;
}

async function hasData(env) {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM aban_stores").first();
  return Number(row?.n || 0) > 0;
}

async function mine(env, userId) {
  const link = await env.DB.prepare("SELECT seller_key FROM aban_links WHERE user_id=?").bind(String(userId)).first();
  if (link) return env.DB.prepare("SELECT * FROM aban_people WHERE seller_key=?").bind(link.seller_key).first();
  const old = await env.DB.prepare("SELECT s.store_key,s.seller_name FROM links l JOIN sellers s ON s.seller_key=l.seller_key WHERE l.user_id=?")
    .bind(String(userId)).first();
  if (!old) return null;
  const newKey = key(old.store_key) + ":" + nameKey(old.seller_name);
  const person = await env.DB.prepare("SELECT * FROM aban_people WHERE seller_key=?").bind(newKey).first();
  if (person) await env.DB.prepare("INSERT OR REPLACE INTO aban_links(user_id,seller_key) VALUES(?,?)")
    .bind(String(userId), person.seller_key).run();
  return person;
}

async function status(env, userId) {
  if (!(await hasData(env))) return "⏳ هنوز گزارش فروش آبان پردازش نشده است.";
  const person = await mine(env, userId);
  if (!person) return "برای ثبت نام بنویسید:\nثبت نام [نام و نام خانوادگی]\nاگر همنام دارید: ثبت نام [نام] | [نام شعبه]";
  return sellerMessage(person);
}

async function branchStatus(env, store) {
  const storeKey = key(store);
  const branch = await env.DB.prepare("SELECT * FROM aban_stores WHERE store_key=?").bind(storeKey).first();
  if (!branch) return "⏳ اطلاعات فروشگاه «" + store + "» در گزارش آبان یافت نشد.";
  const people = (await env.DB.prepare("SELECT * FROM aban_people WHERE store_key=?").bind(storeKey).all()).results || [];
  return branchMessage(branch, people);
}

async function networkStatus(env) {
  const branches = (await env.DB.prepare(
    "SELECT store,aban_m,days_elapsed FROM aban_stores ORDER BY aban_m DESC,store ASC"
  ).all()).results || [];
  return networkMessage(branches);
}

async function winnersStatus(env) {
  const people = (await env.DB.prepare(
    "SELECT seller_name,store,mehr_m,aban_m,days_elapsed FROM aban_people"
  ).all()).results || [];
  if (!people.length) return ["⏳ هنوز اطلاعات فروشندگان آبان ثبت نشده است."];
  return winnersMessages(people);
}

async function resolveBranchName(env, text) {
  const names = (await env.DB.prepare("SELECT store,store_key FROM aban_stores").all()).results || [];
  const wanted = key(text);
  const exact = names.find((row) => row.store_key === wanted);
  if (exact) return { store: exact.store };
  if (!wanted || wanted.length < 2) return null;
  const matches = names.filter((row) => row.store_key.includes(wanted));
  if (matches.length === 1) return { store: matches[0].store };
  if (matches.length > 1) return { ambiguous: matches.map((row) => row.store) };
  return null;
}

async function supervisorOf(env, userId) {
  return env.DB.prepare("SELECT * FROM supervisors WHERE user_id=?").bind(String(userId)).first();
}

async function admin(env, user, claim = false) {
  if (env.COACH_PILOT_PREVIEW === "yes") {
    // Never inherit Production administrators or allow first-message admin claims.
    if (typeof env.__coachTestSend === "function") {
      const row = await env.DB.prepare("SELECT 1 AS x FROM admins WHERE user_id=?")
        .bind(String(user.id)).first();
      return Boolean(row);
    }
    // Explicit one-time manager approval persisted only in the isolated Preview D1.
    await env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS coach_pilot_admins(user_id TEXT PRIMARY KEY,created_at TEXT DEFAULT CURRENT_TIMESTAMP)"
    ).run();
    const row = await env.DB.prepare(
      "SELECT user_id FROM coach_pilot_admins WHERE user_id=?"
    ).bind(String(user.id)).first();
    return Boolean(row);
  }
  const ids = String(env.ADMIN_IDS || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (ids.includes(String(user.id))) return true;
  if (await env.DB.prepare("SELECT 1 AS x FROM admins WHERE user_id=?").bind(String(user.id)).first()) return true;
  if (!claim) return false;
  const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM admins").first();
  if (Number(count?.n || 0)) return false;
  await env.DB.prepare("INSERT INTO admins(user_id,first_name,username) VALUES(?,?,?)")
    .bind(String(user.id), user.first_name || "", user.username || "").run();
  return true;
}

async function register(env, userId, input) {
  if (!(await hasData(env))) return "ابتدا گزارش فروش آبان باید بارگذاری و پردازش شود.";
  const parts = input.split("|").map((value) => value.trim());
  const wantedName = nameKey(parts[0]);
  const wantedStore = parts[1] ? key(parts[1]) : "";
  if (!wantedName) return "لطفاً نام و نام خانوادگی را وارد کنید.";
  const all = (await env.DB.prepare("SELECT * FROM aban_people").all()).results || [];
  let matches = all.filter((row) => nameKey(row.seller_name) === wantedName &&
    (!wantedStore || row.store_key === wantedStore));
  if (matches.length === 0) matches = all.filter((row) =>
    (nameKey(row.seller_name).includes(wantedName) || wantedName.includes(nameKey(row.seller_name))) &&
    (!wantedStore || row.store_key === wantedStore));
  if (matches.length !== 1) return matches.length > 1 ?
    "چند فروشنده با این نام پیدا شد. بنویسید: ثبت نام [نام کامل] | [نام شعبه]" :
    "نام پیدا نشد؛ نام و فروشگاه را مطابق گزارش فروش وارد کنید.";
  const person = matches[0];
  await env.DB.prepare("INSERT OR REPLACE INTO aban_links(user_id,seller_key) VALUES(?,?)")
    .bind(String(userId), person.seller_key).run();
  return sellerMessage(person);
}

async function approveCoachCommand(env, user, message, input) {
  // Approval MUST be linked to the actual Bale account by replying to that person's message.
  // Self-service registrations by display name are not trusted for personalized coaching.
  if (!(await admin(env, user))) return "⛔ فقط مدیر طرح مجاز به تأیید مربی است.";
  const target = message.reply_to_message?.from;
  if (!target?.id || target.is_bot) return "برای تأیید، روی پیام همان فروشنده Reply کنید و بنویسید: تایید مربی نام کامل | نام شعبه";
  const parts = input.split("|").map(x=>x.trim());
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return "فرمت دستور: تایید مربی نام کامل | نام شعبه";
  }
  const sellerName = nameKey(parts[0]);
  const storeName = key(parts[1]);
  // Match the full name exactly after Persian character normalization.
  const person = (await env.DB.prepare(
    "SELECT seller_key,seller_name,store FROM aban_people WHERE store_key=?"
  ).bind(storeName).all()).results.filter(p=>nameKey(p.seller_name)===sellerName);
  if (person.length !== 1) return "فروشنده دقیقاً در گزارش این شعبه پیدا نشد؛ نام کامل و شعبه را بررسی کنید.";
  const result = await approveCoachSeller(env, target.id, person[0].seller_key, user.id);
  if (!result.ok) return result.error === "already_assigned" ?
    "این حساب قبلاً به فروشنده دیگری متصل شده است؛ تغییر آن نیاز به بررسی مدیر دارد." :
    result.error === "seller_already_assigned" ?
    "این فروشنده قبلاً برای حساب دیگری تأیید شده است؛ درخواست بررسی کنید." :
    "تأیید انجام نشد. اطلاعات را بررسی کنید.";
  return "✅ دسترسی مربی برای حساب فروشنده تأیید شد. در گفت‌وگوی خصوصی ربات بنویسد: مربی من";
}

async function assignSupervisor(env, user, message, storeName) {
  if (!(await admin(env, user))) return "⛔ مخصوص مدیر طرح است.";
  const target = message.reply_to_message?.from;
  if (!target?.id) return "روی پیام سوپروایزر Reply کنید و بنویسید: ثبت سرپرست [نام فروشگاه]";
  const store = await env.DB.prepare("SELECT * FROM aban_stores WHERE store_key=?").bind(key(storeName)).first();
  if (!store) return "فروشگاه پیدا نشد؛ ابتدا گزارش فروش آبان را بارگذاری کنید.";
  const display = [target.first_name, target.last_name].filter(Boolean).join(" ") || target.username || String(target.id);
  await env.DB.prepare("INSERT OR REPLACE INTO supervisors(user_id,store,store_key,display_name) VALUES(?,?,?,?)")
    .bind(String(target.id), store.store, store.store_key, display).run();
  return "✅ " + display + " به عنوان سوپروایزر " + store.store + " ثبت شد.";
}

async function upload(env, message) {
  const chat = message.chat?.id;
  if (message.chat?.type !== "private") return;
  if (!(await admin(env, message.from || {}, true))) {
    await send(env, chat, "⛔ فقط مدیر طرح می‌تواند فایل گزارش را ارسال کند.");
    return;
  }
  const file = message.document;
  const name = file.file_name || "SalesReport.xlsb";
  if (!name.toLowerCase().endsWith(".xlsb")) {
    await send(env, chat, "گزارش باید فایل SalesReport.xlsb باشد.");
    return;
  }
  if (Number(file.file_size || 0) > 20 * 1024 * 1024) {
    await send(env, chat, "حجم فایل باید کمتر از ۲۰ مگابایت باشد.");
    return;
  }
  const result = await bale(env, "getFile", { file_id: file.file_id });
  if (!result?.result?.file_path) throw Error("Bale getFile returned no file_path");
  const row = await env.DB.prepare("INSERT INTO reports(file_id,file_name,file_size,file_path,uploader_user_id,uploader_chat_id,status) VALUES(?,?,?,?,?,?,'pending')")
    .bind(String(file.file_id), name, Number(file.file_size || 0), result.result.file_path,
      String(message.from?.id || ""), String(chat)).run();
  const dispatch = await dispatchProcessor(env);
  await send(env, chat, "✅ گزارش دریافت شد. شماره: " + row.meta?.last_row_id +
    (dispatch.ok ? "\n🚀 دستور پردازش فوری ارسال شد." :
      "\n⏳ در صف پردازش قرار گرفت؛ اجرای فوری " +
      (dispatch.reason === "not_configured" ? "هنوز فعال نشده است." : "ناموفق بود و زمان‌بندی پشتیبان فعال است.")));
}

async function hook(request, env) {
  const update = await request.json();
  const message = update.message;
  if (!message) return new Response("OK");
  if (message.document && env.COACH_PILOT_PREVIEW === "yes") {
    try {
      await opsUpload(env,message,{isAdmin:admin,getFile:(e,id)=>bale(e,"getFile",{file_id:id}),send});
    } catch {
      console.log("Preview report intake unavailable");
      if(message.chat?.type==="private" && await admin(env,message.from||{}))
        await send(env,message.chat.id,"دریافت گزارش ناموفق بود؛ دوباره فایل را ارسال کنید.").catch(()=>{});
    }
    return new Response("OK");
  }
  if (message.document) {
    await upload(env, message);
    return new Response("OK");
  }
  const chat = message.chat?.id;
  const user = message.from || {};
  const text = String(message.text || "").trim();
  if (env.COACH_PILOT_PREVIEW === "yes" && await opsAdminCommand(env,message,{isAdmin:admin,send})) return new Response("OK");
  if (env.COACH_PILOT_PREVIEW === "yes" && message.chat?.type === "private") {
    const knowledgeReply = await kbChat(env,message);
    if (knowledgeReply !== null) {
      await send(env, chat, knowledgeReply);
      return new Response("OK");
    }
  }


  if (env.COACH_PILOT_PREVIEW === "yes") {
    const permitted = text === "شناسه من" || text === "/start" ||
      text === "شروع" || text === "مربی من" || text === "پاکسازی مربی" ||
      /^مربی(?:\s+|[،,:]\s*)/u.test(text) ||
      /^ت[اأ]یید مربی\s+/u.test(text) ||
      (message.chat?.type === "private" && Boolean(text) && !text.startsWith("/"));
    if (!permitted) {
      if (message.chat?.type === "private")
        await send(env, chat, "این بازو فقط برای پایلوت مربی هوشمند است. بنویسید: مربی من");
      return new Response("OK");
    }
    if (text === "/start" || text === "شروع") {
      if (message.chat?.type === "private")
        await send(env,chat,"مربی آزمایشی غیربرقی. برای شناسایی حساب بنویسید: شناسه من. پس از تأیید مدیر، بنویسید: مربی من.");
      return new Response("OK");
    }
  }
  const sup = await supervisorOf(env, user.id);
  const isAdmin = await admin(env, user);

  if (env.COACH_PILOT_PREVIEW === "yes" && text === "شناسه من") {
    if (message.chat?.type === "private")
      await send(env, chat, "شناسه حساب بله شما: " + String(user.id || "نامشخص") +
        "\nاین شناسه را فقط به مدیر پایلوت بدهید.");
    return new Response("OK");
  }

  if (/^تایید مربی\s+/u.test(text) || /^تأیید مربی\s+/u.test(text)) {
    await send(env, chat, await approveCoachCommand(
      env, user, message, text.replace(/^ت[اأ]یید مربی\s+/u, "")
    ));
    return new Response("OK");
  }
  if (env.COACH_PILOT_PREVIEW === "yes" && isAdmin && message.chat?.type === "private") {
    const report = await managerReport(env,message,admin);
    if(report!==null){await send(env,chat,report);return new Response("OK");}
  }
  if (text === "مربی من" || text === "پاکسازی مربی" ||
      /^مربی(?:\s+|[،,:]\s*)/u.test(text) ||
      (env.COACH_PILOT_PREVIEW === "yes" && message.chat?.type === "private" &&
        Boolean(text) && !text.startsWith("/"))) {
    if (env.COACH_ENABLED !== "true") {
      await send(env, chat, "مربی هوشمند هنوز در مرحله آزمایش است.");
    } else {
      await send(env, chat, await coachMessage(env, message, verifiedCoachSeller));
    }
    return new Response("OK");
  }
  if (text === "/start" || text === "شروع" || text === "وضعیت من") {
    if (sup) await send(env, chat, await branchStatus(env, sup.store));
    else if (isAdmin) await send(env, chat, [
      "🏆 لیگ آبان | مدیر طرح",
      "• برای فروش کل و رتبه شعب: شبکه",
      "• برای جزئیات یک شعبه: فقط نام فروشگاه را بنویسید",
      "• فروشندگان مشمول پاداش: برندگان آبان",
      "• برای اجرای دستی صف: پردازش فوری",
      "• آخرین گزارش",
      "• ارسال روزانه SalesReport.xlsb در گفت‌وگوی خصوصی",
    ].join("\n"));
    else await send(env, chat, await status(env, user.id));
    return new Response("OK");
  }
  if (/^ثبت[ ‌-]?نام\s+/u.test(text)) {
    if (sup || isAdmin) await send(env, chat, "این حساب نقش مدیریتی دارد.");
    else await send(env, chat, await register(env, user.id, text.replace(/^ثبت[ ‌-]?نام\s+/u, "")));
    return new Response("OK");
  }
  if (text === "ثبت نام" || text === "ثبت‌نام") {
    await send(env, chat, "بنویسید: ثبت نام [نام و نام خانوادگی]");
    return new Response("OK");
  }
  if (/^ثبت سرپرست\s+/u.test(text)) {
    await send(env, chat, await assignSupervisor(env, user, message, text.replace(/^ثبت سرپرست\s+/u, "")));
    return new Response("OK");
  }
  if (text === "تیم من" || text === "وضعیت شعبه") {
    await send(env, chat, sup ? await branchStatus(env, sup.store) : "برای مدیر: وضعیت شعبه [نام فروشگاه]");
    return new Response("OK");
  }
  if (text.startsWith("وضعیت شعبه ")) {
    if (sup) await send(env, chat, await branchStatus(env, sup.store));
    else if (isAdmin) await send(env, chat, await branchStatus(env, text.slice("وضعیت شعبه".length).trim()));
    else await send(env, chat, "⛔ این دستور مخصوص سوپروایزر و مدیر است.");
    return new Response("OK");
  }
  if (text === "شبکه" && isAdmin) {
    await send(env, chat, await networkStatus(env));
    return new Response("OK");
  }
  if (text === "برندگان آبان" || text === "برندگان") {
    if (!isAdmin) await send(env, chat, "⛔ این گزارش مخصوص مدیر طرح است.");
    else if (message.chat?.type !== "private") await send(env, chat,
      "برای دریافت فهرست مشمولان در گفت‌وگوی خصوصی ربات بنویسید: برندگان آبان");
    else for (const page of await winnersStatus(env)) await send(env, chat, page);
    return new Response("OK");
  }
  if (text === "پردازش فوری") {
    if (!isAdmin) await send(env, chat, "⛔ مخصوص مدیر طرح است.");
    else if (message.chat?.type !== "private") await send(env, chat,
      "این دستور را در گفت‌وگوی خصوصی ربات ارسال کنید.");
    else {
      const pending = await env.DB.prepare("SELECT id FROM reports WHERE status='pending' ORDER BY id LIMIT 1").first();
      if (!pending) await send(env, chat, "✅ در حال حاضر گزارشی در صف نیست.");
      else {
        const result = await dispatchProcessor(env);
        await send(env, chat, result.ok ?
          "🚀 درخواست پردازش گزارش شماره " + pending.id + " ارسال شد." :
          result.reason === "not_configured" ?
            "⏳ اجرای فوری هنوز فعال نشده است؛ توکن GitHub باید به تنظیمات ربات اضافه شود." :
            "⚠️ اجرای فوری موفق نشد؛ گزارش همچنان در صف و منتظر زمان‌بندی پشتیبان است.");
      }
    }
    return new Response("OK");
  }
  if (text === "آخرین گزارش" && isAdmin) {
    const last = await env.DB.prepare("SELECT * FROM reports ORDER BY id DESC LIMIT 1").first();
    await send(env, chat, last ? "گزارش #" + last.id + "\n" + last.file_name +
      "\nوضعیت: " + last.status + "\nتعداد فروشندگان: " + (last.matched_sellers ?? "—") :
      "هنوز گزارشی بارگذاری نشده است.");
    return new Response("OK");
  }
  if (isAdmin && message.chat?.type === "private") {
    const matched = await resolveBranchName(env, text);
    if (matched?.store) await send(env, chat, await branchStatus(env, matched.store));
    else if (matched?.ambiguous) await send(env, chat,
      "نام فروشگاه مبهم است. یکی از این نام‌ها را کامل بنویسید:\n" + matched.ambiguous.join("\n"));
  }
  return new Response("OK");
}

const decode64 = (str) => {
  let text = str.replace(/-/g, "+").replace(/_/g, "/");
  while (text.length % 4) text += "=";
  const bytes = atob(text);
  return Uint8Array.from(bytes, (c) => c.charCodeAt(0));
};
const decode = (str) => JSON.parse(new TextDecoder().decode(decode64(str)));
async function signingKeys() {
  if (jwks.until > Date.now()) return jwks.keys;
  const response = await fetch(ISS + "/.well-known/jwks");
  if (!response.ok) throw Error("OIDC JWKS unavailable");
  const info = await response.json();
  jwks = { until: Date.now() + 6 * 3600 * 1000, keys: info.keys || [] };
  return jwks.keys;
}
async function authorize(request) {
  const bearer = request.headers.get("authorization") || "";
  if (!bearer.startsWith("Bearer ")) return false;
  const parts = bearer.slice(7).split(".");
  if (parts.length !== 3) return false;
  let header, claims;
  try { header = decode(parts[0]); claims = decode(parts[1]); } catch { return false; }
  const now = Math.floor(Date.now() / 1000);
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (header.alg !== "RS256" || claims.iss !== ISS || !audiences.includes(AUD) ||
      claims.repository !== REPO || claims.ref !== "refs/heads/main" ||
      claims.workflow_ref !== WORKFLOW || !claims.exp || claims.exp < now) return false;
  const jwk = (await signingKeys()).find((value) => value.kid === header.kid);
  if (!jwk) return false;
  try {
    const cryptoKey = await crypto.subtle.importKey("jwk", jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "RSASSA-PKCS1-v1_5" },
      cryptoKey, decode64(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
  } catch { return false; }
}

// Dedicated GitHub Actions OIDC authentication for preview-only AI smoke tests.
// Distinct audience and PR/workflow claims prevent reuse of production processor tokens.
async function authorizeCoachCI(request) {
  const bearer = request.headers.get("authorization") || "";
  if (!bearer.startsWith("Bearer ")) return false;
  const parts = bearer.slice(7).split(".");
  if (parts.length !== 3) return false;
  let header, claims;
  try { header = decode(parts[0]); claims = decode(parts[1]); } catch { return false; }
  const now = Math.floor(Date.now() / 1000);
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (header.alg !== "RS256" || claims.iss !== ISS ||
      !audiences.includes("rekord-mehr-bot-coach-preview") ||
      claims.repository !== REPO ||
      String(claims.repository_id) !== "1381436999" ||
      String(claims.actor_id) !== "332474987" ||
      claims.event_name !== "pull_request" ||
      claims.ref !== "refs/pull/4/merge" ||
      claims.workflow_ref !== REPO + "/.github/workflows/coach-check.yml@refs/pull/4/merge" ||
      !claims.exp || claims.exp < now || (claims.nbf && claims.nbf > now) ||
      (claims.iat && claims.iat > now + 60)) return false;
  const jwk = (await signingKeys()).find(value => value.kid === header.kid);
  if (!jwk) return false;
  try {
    const key = await crypto.subtle.importKey("jwk", jwk,
      {name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"}, false, ["verify"]);
    return await crypto.subtle.verify({name:"RSASSA-PKCS1-v1_5"},
      key, decode64(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
  } catch { return false; }
}


// A different signed OIDC audience, exact Preview ref and workflow. Production
// credentials and PR/other branch tokens cannot claim or read operational reports.
async function authorizeOpsProcessor(request) {
  try {
    const bearer=request.headers.get("authorization")||"";
    if(!bearer.startsWith("Bearer "))return false;
    const parts=bearer.slice(7).split(".");
    if(parts.length!==3)return false;
    const header=decode(parts[0]),claims=decode(parts[1]);
    const now=Math.floor(Date.now()/1000);
    const aud=Array.isArray(claims.aud)?claims.aud:[claims.aud];
    const ref="refs/heads/feature/hooshi-coach-bale-new-preview";
    if(header.alg!=="RS256"||claims.iss!==ISS||!aud.includes("rekord-mehr-coach-ops-preview")||
      claims.repository!==REPO||String(claims.repository_id)!=="1381436999"||
      claims.ref!==ref||claims.event_name!=="workflow_dispatch"||
      claims.workflow_ref!==REPO+"/.github/workflows/process-report.yml@"+ref||
      !Number.isFinite(claims.exp)||claims.exp<=now||claims.exp>now+900||
      (claims.nbf&&claims.nbf>now)||(claims.iat&&claims.iat>now+60))return false;
    const jwk=(await signingKeys()).find(x=>x.kid===header.kid);
    if(!jwk)return false;
    const publicKey=await crypto.subtle.importKey("jwk",jwk,{name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},false,["verify"]);
    return await crypto.subtle.verify({name:"RSASSA-PKCS1-v1_5"},publicKey,decode64(parts[2]),new TextEncoder().encode(parts[0]+"."+parts[1]));
  }catch{return false;}
}

function finiteAmount(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || Math.abs(amount) > 1e10) throw Error("Invalid sales amount");
  return amount;
}
export function insertMany(env, table, columns, records) {
  const statements = [];
  // Cloudflare D1 allows at most 100 bound parameters in each SQL statement.
  const chunkSize = Math.max(1, Math.floor(100 / columns.length));
  for (let pos = 0; pos < records.length; pos += chunkSize) {
    const group = records.slice(pos, pos + chunkSize);
    const placeholders = "(" + columns.map(() => "?").join(",") + ")";
    const sql = "INSERT INTO " + table + "(" + columns.join(",") + ") VALUES " +
      group.map(() => placeholders).join(",");
    statements.push(env.DB.prepare(sql).bind(...group.flat()));
  }
  return statements;
}

// Merge a full Aban-to-date export with the archived Mehr baseline. Keep
// previous seller IDs, so people linked to the bot retain their identity.
// Sellers/stores absent from the new file remain with zero current-month sales.
export function withSavedMehrBaseline(data, previousPeople, previousStores) {
  if (Number(data.mehr_rows || 0) > 0) return data;
  if (!previousStores.length || !previousStores.some((s) => Number(s.mehr_m || 0) > 0)) {
    throw Error("مبنای مهر در ربات موجود نیست؛ یک‌بار فایل شامل فروش کامل مهر و آبان را ارسال کنید.");
  }
  const oldStores = new Map(previousStores.map((s) => [s.store_key, s]));
  const oldPeople = new Map(previousPeople.map((p) => [p.seller_key, p]));
  const byIdentity = new Map();
  const identity = (p) => p.store_key + ":" + norm(p.seller_name).split(" ").sort().join("|");
  for (const person of previousPeople) {
    const signature = identity(person);
    if (!byIdentity.has(signature)) byIdentity.set(signature, person);
    else byIdentity.set(signature, null); // Ambiguous names must not be silently merged.
  }
  const stores = new Map(previousStores.map((s) => [s.store_key, {
    store: s.store, store_key: s.store_key, mehr_m: Number(s.mehr_m), aban_m: 0,
  }]));
  for (const current of data.stores) {
    const old = oldStores.get(current.store_key);
    stores.set(current.store_key, {
      ...current, mehr_m: Number(old?.mehr_m || 0),
    });
  }
  const people = new Map(previousPeople.map((p) => [p.seller_key, {
    store: p.store, store_key: p.store_key, seller_name: p.seller_name,
    seller_key: p.seller_key, mehr_m: Number(p.mehr_m), aban_m: 0,
  }]));
  for (const current of data.sellers) {
    const old = oldPeople.get(current.seller_key) || byIdentity.get(identity(current));
    const sellerKey = old?.seller_key || current.seller_key;
    people.set(sellerKey, {
      ...current,
      seller_key: sellerKey,
      seller_name: old?.seller_name || current.seller_name,
      mehr_m: Number(old?.mehr_m || 0),
    });
  }
  return {
    ...data,
    sellers: [...people.values()],
    stores: [...stores.values()],
    seller_count: people.size,
    store_count: stores.size,
    mehr_baseline_restored: true,
  };
}
function statementsForSnapshot(env, data, reportId) {
  const people = [], stores = [], peopleKeys = new Set(), storeKeys = new Set();
  for (const s of data.stores) {
    const id = key(s.store);
    if (!id || id !== s.store_key || storeKeys.has(id)) throw Error("Invalid or duplicate store key");
    storeKeys.add(id);
    stores.push([id, s.store, finiteAmount(s.mehr_m), finiteAmount(s.aban_m),
      Number(data.days_elapsed || 0), reportId]);
  }
  for (const p of data.sellers) {
    const storeKey = key(p.store), personKey = storeKey + ":" + nameKey(p.seller_name);
    if (!storeKeys.has(storeKey) || personKey !== p.seller_key ||
      peopleKeys.has(personKey)) throw Error("Invalid or duplicate seller");
    peopleKeys.add(personKey);
    people.push([personKey, storeKey, p.store, p.seller_name,
      finiteAmount(p.mehr_m), finiteAmount(p.aban_m), Number(data.days_elapsed || 0), reportId]);
  }
  return [
    env.DB.prepare("DELETE FROM aban_people"),
    env.DB.prepare("DELETE FROM aban_stores"),
    ...insertMany(env, "aban_stores",
      ["store_key", "store", "mehr_m", "aban_m", "days_elapsed", "report_id"], stores),
    ...insertMany(env, "aban_people",
      ["seller_key", "store_key", "store", "seller_name", "mehr_m", "aban_m", "days_elapsed", "report_id"], people),
    env.DB.prepare("UPDATE reports SET status='done',processed_at=CURRENT_TIMESTAMP,matched_sellers=?,sales_m=?,note=?,file_path=NULL WHERE id=?")
      .bind(people.length, finiteAmount(data.sales_m), "آبان ۱۴۰۵ | روز " + data.days_elapsed +
        " | فروشندگان " + people.length + " | شعب " + stores.length, reportId),
  ];
}

async function processor(request, env, url) {
  if (!(await authorize(request))) return json({ ok: false, error: "unauthorized" }, 401);
  if (request.method === "GET" && url.pathname === "/processor/pending") {
    await env.DB.prepare("UPDATE reports SET status='pending',started_at=NULL WHERE status='processing' AND started_at < datetime('now','-30 minutes')").run();
    const report = await env.DB.prepare("SELECT id,file_name,file_size FROM reports WHERE status='pending' ORDER BY id LIMIT 1").first();
    if (!report) return json({ ok: true, job: null });
    await env.DB.prepare("UPDATE reports SET status='processing',started_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'").bind(report.id).run();
    return json({ ok: true, job: report });
  }
  let match = url.pathname.match(/^\/processor\/jobs\/(\d+)\/file$/);
  if (request.method === "GET" && match) {
    const report = await env.DB.prepare("SELECT file_path FROM reports WHERE id=?").bind(Number(match[1])).first();
    if (!report?.file_path) return json({ error: "not_found" }, 404);
    const response = await fetch("https://tapi.bale.ai/file/bot" + token(env) + "/" + report.file_path);
    if (!response.ok) return json({ error: "bale_" + response.status }, 502);
    return new Response(response.body, { headers: { "content-type": "application/octet-stream" } });
  }
  match = url.pathname.match(/^\/processor\/jobs\/(\d+)\/result$/);
  if (request.method === "POST" && match) {
    const reportId = Number(match[1]);
    const report = await env.DB.prepare("SELECT * FROM reports WHERE id=?").bind(reportId).first();
    if (!report || report.status !== "processing") return json({ error: "invalid_report_state" }, 409);
    let data = await request.json();
    if (data.period_year !== 1405 || data.period_month !== 8 ||
        !Array.isArray(data.sellers) || !Array.isArray(data.stores) ||
        data.stores.length === 0 ||
        Number(data.aban_rows || 0) === 0 || data.sellers.length > 5000) {
      return json({ error: "invalid_aban_snapshot" }, 422);
    }
    const last = await env.DB.prepare("SELECT MAX(days_elapsed) AS day FROM aban_stores").first();
    if (Number(last?.day || 0) > Number(data.days_elapsed || 0)) {
      return json({ error: "report_is_older_than_current_snapshot" }, 409);
    }
    if (Number(data.mehr_rows || 0) === 0) {
      const [peopleResult, storeResult] = await Promise.all([
        env.DB.prepare("SELECT * FROM aban_people").all(),
        env.DB.prepare("SELECT * FROM aban_stores").all(),
      ]);
      data = withSavedMehrBaseline(data, peopleResult.results || [], storeResult.results || []);
    }
    await env.DB.batch(statementsForSnapshot(env, data, reportId));
    await send(env, report.uploader_chat_id, [
      "✅ گزارش آبان پردازش و جایگزین شد.",
      "فروش تا روز " + data.days_elapsed + " آبان: " + money(data.sales_m),
      "فروشندگان: " + data.sellers.length + " | فروشگاه‌ها: " + data.stores.length,
      data.mehr_baseline_restored ? "مبنای مهر از گزارش ثبت‌شده قبلی حفظ شد." :
        "تارگت‌ها بر اساس فروش کامل مهر محاسبه شدند.",
    ].join("\n")).catch((err) => console.log("Upload notice failed:", String(err)));
    return json({ ok: true, saved_sellers: data.sellers.length, saved_stores: data.stores.length });
  }
  match = url.pathname.match(/^\/processor\/jobs\/(\d+)\/error$/);
  if (request.method === "POST" && match) {
    const data = await request.json().catch(() => ({}));
    await env.DB.prepare("UPDATE reports SET status='error',processed_at=CURRENT_TIMESTAMP,note=? WHERE id=?")
      .bind(String(data.error || "processor error").slice(0, 1000), Number(match[1])).run();
    return json({ ok: true });
  }
  return json({ error: "not_found" }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if(url.pathname.startsWith("/coach-ops-")){
        try{return await opsHttp(request,env,url,{authorize:authorizeOpsProcessor,send});}
        catch{console.log("Preview operational endpoint unavailable");return json({ok:false,error:"ops_unavailable"},503);}
      }
      const kbResult=await knowledgeHttp(request,env,url);
      if(kbResult)return kbResult;
      // Never allow the operational bot's /setup or /debug paths to run in Preview.
      // A Preview must use its OWN BALE_TEST_BOT_TOKEN, never a Production token.
      if (env.COACH_PILOT_PREVIEW === "yes" &&
          (url.pathname === "/setup" || url.pathname === "/debug" || url.pathname.startsWith("/processor/"))) {
        return json({ok:false,error:"not_found"},404);
      }
      if (request.method === "GET" && url.pathname === "/coach-bale-test-page") {
        if (env.COACH_PILOT_PREVIEW !== "yes") return json({ok:false,error:"not_found"},404);
        return new Response(balePilotSetupPage(),{
          headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store",
            "x-content-type-options":"nosniff",
            "content-security-policy":"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'"}
        });
      }
      if (url.pathname === "/coach-bale-test-ready") {
        if (env.COACH_PILOT_PREVIEW !== "yes") return json({ok:false,error:"not_found"},404);
        let salesReady = false;
        if (env.DB) {
          await init(env);
          await ensureCoachMetricsTable(env);
          const [profileCount,groupCount] = await env.DB.batch([
            env.DB.prepare("SELECT COUNT(*) AS n FROM aban_people WHERE report_id=-9003"),
            env.DB.prepare("SELECT COUNT(*) AS n FROM coach_group_sales WHERE source_ref=?")
              .bind("14050903.xlsb:PH11-PH21:day1-2:taxincluded")
          ]);
          salesReady = Number(profileCount.results?.[0]?.n || 0) === 172 &&
            Number(groupCount.results?.[0]?.n || 0) === 542;
        }
        return json({ok:true,isolated_preview:true,
          test_bot_token_present:Boolean(env.BALE_TEST_BOT_TOKEN),
          expected_bot_username_present:Boolean(env.COACH_TEST_BOT_USERNAME),
          test_password_present:Boolean(env.COACH_TEST_TOKEN),
          sales_snapshot_ready:salesReady});
      }
      // Grant ONE verified real Bale account managerial authority in isolated Preview only.
      if (request.method === "GET" && url.pathname === "/coach-pilot-admin-page") {
        if (env.COACH_PILOT_PREVIEW !== "yes") return json({ok:false,error:"not_found"},404);
        return new Response(pilotAdminSetupPage(),{
          headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store",
            "x-content-type-options":"nosniff",
            "content-security-policy":"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'"}
        });
      }
      if (request.method === "POST" && url.pathname === "/coach-pilot-admin-setup") {
        if (env.COACH_PILOT_PREVIEW !== "yes") return json({ok:false,error:"not_found"},404);
        if (!env.COACH_TEST_TOKEN ||
            request.headers.get("x-coach-test-token")?.trim() !== String(env.COACH_TEST_TOKEN).trim())
          return json({ok:false,error:"unauthorized"},401);
        const body = await request.text();
        if (body.length > 256) return json({ok:false,error:"invalid_payload"},400);
        let submitted;
        try { submitted = JSON.parse(body); } catch (_) {
          return json({ok:false,error:"invalid_json"},400);
        }
        const id = String(submitted?.user_id || "");
        if (!/^[1-9][0-9]{3,19}$/.test(id)) return json({ok:false,error:"invalid_id"},400);
        if (!env.BALE_TEST_BOT_TOKEN || !env.COACH_TEST_BOT_USERNAME)
          return json({ok:false,error:"test_bot_not_configured"},503);
        // Do not register an unknown Bale identity. The user must first have
        // started the dedicated test bot and requested "شناسه من".
        const remote = await bale(env,"getChat",{chat_id:id});
        const remoteId = String(remote?.result?.id || "");
        if (remoteId !== id || remote?.result?.type !== "private")
          return json({ok:false,error:"bale_identity_not_verified"},409);
        await init(env);
        await env.DB.prepare(
          "CREATE TABLE IF NOT EXISTS coach_pilot_admins(user_id TEXT PRIMARY KEY,created_at TEXT DEFAULT CURRENT_TIMESTAMP)"
        ).run();
        const count = await env.DB.prepare(
          "SELECT user_id FROM coach_pilot_admins LIMIT 1"
        ).first();
        if (count && String(count.user_id) !== id)
          return json({ok:false,error:"admin_already_configured"},409);
        await env.DB.prepare(
          "INSERT OR IGNORE INTO coach_pilot_admins(user_id) VALUES(?)"
        ).bind(id).run();
        return json({ok:true,admin_registered:true,preview:true});
      }
      if (request.method === "GET" && url.pathname === "/coach-bale-test-connection") {
        if (env.COACH_PILOT_PREVIEW !== "yes") return json({ok:false,error:"not_found"},404);
        if (!env.BALE_TEST_BOT_TOKEN || !env.COACH_TEST_BOT_USERNAME)
          return json({ok:true,bot_configured:false,webhook_connected:false});
        try {
          const [who,info] = await Promise.all([
            bale(env,"getMe"),bale(env,"getWebhookInfo")
          ]);
          const actual = String(who?.result?.username || "").replace(/^@/,"").toLowerCase();
          const expected = String(env.COACH_TEST_BOT_USERNAME).replace(/^@/,"").trim().toLowerCase();
          const expectedPath = new URL(request.url).origin + await secretWebhookPath(env);
          return json({ok:true,bot_configured:actual === expected,
            webhook_connected:actual === expected &&
              String(info?.result?.url || "") === expectedPath,
            pending_updates:Number(info?.result?.pending_update_count || 0)});
        } catch (_) {
          return json({ok:false,error:"bale_status_unavailable"},503);
        }
      }
      if (url.pathname === "/coach-bale-test-setup") {
        if (env.COACH_PILOT_PREVIEW !== "yes" || request.method !== "POST")
          return json({ok:false,error:"not_found"},404);
        if (!env.COACH_TEST_TOKEN ||
          request.headers.get("x-coach-test-token")?.trim() !== String(env.COACH_TEST_TOKEN).trim())
          return json({ok:false,error:"unauthorized"},401);
        if (!env.BALE_TEST_BOT_TOKEN || !env.COACH_TEST_BOT_USERNAME)
          return json({ok:false,error:"test_bot_not_configured"},503);
        // Identity check prevents using the Production bot by accident.
        const who = await bale(env,"getMe");
        const actual = String(who?.result?.username || "").replace(/^@/,"").toLowerCase();
        const expected = String(env.COACH_TEST_BOT_USERNAME).replace(/^@/,"").trim().toLowerCase();
        if (!actual || !expected || actual !== expected)
          return json({ok:false,error:"test_bot_identity_mismatch"},409);
        const configured = await bale(env,"getWebhookInfo");
        const oldUrl = String(configured?.result?.url || "");
        const destination = url.origin + await secretWebhookPath(env);
        // Refuse to move an existing webhook; a Production bot must never be hijacked.
        if (oldUrl && oldUrl !== destination)
          return json({ok:false,error:"existing_webhook_conflict"},409);
        const saved = await bale(env,"setWebhook",{url:destination});
        return json({ok:saved.ok !== false,webhook_configured:true,
          username:actual,preview:true});
      }
      // Private data import is confined to isolated Preview D1 and requires a secret.
      if (url.pathname === "/coach-import-page" ||
          url.pathname === "/coach-import-batch" ||
          url.pathname === "/coach-import-status") {
        if (env.COACH_PILOT_PREVIEW !== "yes" || env.COACH_ENABLED !== "true")
          return json({ok:false,error:"not_found"},404);
        if (request.method === "GET" && url.pathname === "/coach-import-page") {
          return new Response(coachImportPage(),{
            headers: {
              "content-type":"text/html; charset=utf-8",
              "cache-control":"no-store",
              "x-content-type-options":"nosniff",
              "content-security-policy":"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'"
            }
          });
        }
        if (!env.COACH_TEST_TOKEN ||
            request.headers.get("x-coach-test-token")?.trim() !== String(env.COACH_TEST_TOKEN).trim())
          return json({ok:false,error:"unauthorized"},401);
        await init(env);
        await ensureCoachMetricsTable(env);
        if (request.method === "GET" && url.pathname === "/coach-import-status") {
          const [p,m] = await env.DB.batch([
            env.DB.prepare("SELECT COUNT(*) AS n FROM aban_people WHERE report_id=-9003"),
            env.DB.prepare("SELECT COUNT(*) AS n FROM coach_group_sales WHERE source_ref=?")
              .bind("14050903.xlsb:PH11-PH21:day1-2:taxincluded")
          ]);
          return json({ok:true,profiles:Number(p.results?.[0]?.n||0),
            metrics:Number(m.results?.[0]?.n||0),period_through_day:2});
        }
        if (request.method === "POST" && url.pathname === "/coach-import-batch") {
          const input = await request.text();
          if (input.length>coachImportMaxBytes) return json({ok:false,error:"too_large"},413);
          let parsed;
          try { parsed=JSON.parse(input); } catch(_) {
            return json({ok:false,error:"invalid_json"},400);
          }
          const result=await importCoachBatch(env,parsed?.kind,parsed?.rows);
          return json(result,result.ok?200:400);
        }
        return json({ok:false,error:"method_not_allowed"},405);
      }
      // Preview-only diagnostics: expose configuration state, never secret values.
      if (url.pathname === "/coach-test" || url.pathname === "/coach-preview-ready" || url.pathname === "/coach-preview-test" || url.pathname === "/coach-ci-smoke" || url.pathname === "/coach-ci-full" || url.pathname === "/coach-ci-import" || url.pathname === "/coach-ci-import-status") {
        if (env.COACH_PILOT_PREVIEW !== "yes") return json({ ok: false, error: "not_found" }, 404);

        if (request.method === "GET" && url.pathname === "/coach-preview-ready") {
          return json({
            ok: true,
            preview: true,
            coach_enabled: env.COACH_ENABLED === "true",
            hooshi_key_present: Boolean(env.HOOSHI_API_KEY),
            test_token_present: Boolean(env.COACH_TEST_TOKEN),
            full_coach_available: true,
            coach_release: "verified-real-data-import-2",
            import_available: true
          });
        }

        if (request.method === "GET" && url.pathname === "/coach-test") {
          const html = `<!doctype html><html lang="fa" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>آزمایش مربی هوشی</title><style>body{font:16px Tahoma,Arial,sans-serif;max-width:640px;margin:36px auto;padding:16px;line-height:2;color:#202124}input,button{font:inherit;padding:12px;border-radius:8px}input{width:90%;border:1px solid #aaa}button{margin-top:12px;cursor:pointer;background:#0656b1;color:white;border:0}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f4f4f4;padding:16px;border-radius:8px}small{color:#555}</style><h2>آزمایش مربی هوشی — فقط Preview</h2><p>این صفحه به ربات اصلی بله متصل نیست و فقط فروشنده فرضی را آزمایش می‌کند.</p><p id="ready">در حال بررسی تنظیمات...</p><label for="secret">رمز مستقل COACH_TEST_TOKEN</label><input id="secret" type="password" autocomplete="off" spellcheck="false"><button id="run" disabled>دریافت پاسخ آزمایشی هوشی</button><pre id="out" aria-live="polite">هنوز آزمایش اجرا نشده است.</pre><small>رمز در صفحه یا حافظه مرورگر ذخیره نمی‌شود. کلید API هوشی را اینجا وارد نکنید.</small><script>const ready=document.getElementById("ready"),btn=document.getElementById("run"),out=document.getElementById("out");(async()=>{try{const r=await fetch("/coach-preview-ready",{cache:"no-store"}),j=await r.json();const parts=[["مربی فعال",j.coach_enabled],["کلید هوشی ثبت شده",j.hooshi_key_present],["رمز تست ثبت شده",j.test_token_present]];ready.textContent=parts.map(x=>(x[1]?"✅ ":"❌ ")+x[0]).join(" | ");btn.disabled=!parts.every(x=>x[1])}catch(e){ready.textContent="خطا در بررسی تنظیمات"}})();btn.onclick=async()=>{const inp=document.getElementById("secret"),secret=inp.value;inp.value="";if(!secret){out.textContent="رمز تست را وارد کنید.";return}btn.disabled=true;out.textContent="در حال دریافت پاسخ از هوشی...";try{const r=await fetch("/coach-preview-test",{method:"POST",headers:{"x-coach-test-token":secret}});const j=await r.json();const reasons={invalid_test_token:"رمز تست صحیح نیست.",test_token_missing:"رمز تست در Preview موجود نیست.",hooshi_key_missing:"کلید هوشی در Preview موجود نیست.",coach_disabled:"مربی در Preview غیرفعال است.",timeout:"زمان پاسخ هوشی بیش از حد طولانی شد.",provider_network_error:"ارتباط Cloudflare با هوشی برقرار نشد.",empty_provider_response:"هوشی پاسخ متنی نداد."};out.textContent=j.ok?j.answer:("خطا: "+(reasons[j.error]||j.error||r.status))}catch(e){out.textContent="خطای ارتباط با سرور آزمایشی."}finally{btn.disabled=false}}</script></html>`;
          return new Response(html,{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff","content-security-policy":"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'"}});
        }

        // CI endpoint validates signed GitHub OIDC claims; no shared secret in Actions.
        // Manager can verify upload progress from GitHub CI without sharing the test secret.
        if (url.pathname === "/coach-ci-import-status") {
          if (request.method !== "POST") return json({ok:false,error:"method_not_allowed"},405);
          if (!(await authorizeCoachCI(request))) return json({ok:false,error:"unauthorized"},401);
          await init(env);
          await ensureCoachMetricsTable(env);
          const [profiles,metrics] = await env.DB.batch([
            env.DB.prepare("SELECT COUNT(*) AS n FROM aban_people WHERE report_id=-9003"),
            env.DB.prepare("SELECT COUNT(*) AS n FROM coach_group_sales WHERE source_ref=?")
              .bind("14050903.xlsb:PH11-PH21:day1-2:taxincluded")
          ]);
          return json({ok:true,source:"14050903.xlsb",profiles:Number(profiles.results?.[0]?.n||0),
            metrics:Number(metrics.results?.[0]?.n||0),through_day:2});
        }
        if (url.pathname === "/coach-ci-import") {
          if (request.method !== "POST") return json({ok:false,error:"method_not_allowed"},405);
          if (!(await authorizeCoachCI(request))) return json({ok:false,error:"unauthorized"},401);
          await init(env);
          await ensureCoachMetricsTable(env);
          const sellerKey="ci-import:"+crypto.randomUUID();
          const profile={
            seller_key:sellerKey,store_key:"ci-import",store:"شعبه ساختگی",
            seller_name:"فروشنده ساختگی",mehr_m:400,aban_m:450,
            days_elapsed:30,report_id:-9003
          };
          const row={
            seller_key:sellerKey,period:"1405-09",through_day:2,
            group_code:"cookware",sales_m:25,
            source_ref:"14050903.xlsb:PH11-PH21:day1-2:taxincluded"
          };
          try {
            const p=await importCoachBatch(env,"profiles",[profile]);
            const g=await importCoachBatch(env,"metrics",[row]);
            const read=await env.DB.prepare(
              "SELECT sales_m FROM coach_group_sales WHERE seller_key=? AND period='1405-09' AND group_code='cookware'"
            ).bind(sellerKey).first();
            const ok=p.ok && g.ok && Number(read?.sales_m)===25;
            return json({ok,profiles:p.accepted||0,metrics:g.accepted||0,
              persisted:Boolean(read),scenario:"synthetic_preview_import"},ok?200:502);
          } finally {
            try {await env.DB.prepare("DELETE FROM coach_group_sales WHERE seller_key=?").bind(sellerKey).run();}catch(_){}
            try {await env.DB.prepare("DELETE FROM aban_people WHERE seller_key=?").bind(sellerKey).run();}catch(_){}
          }
        }
        if (url.pathname === "/coach-ci-smoke" || url.pathname === "/coach-ci-full") {
          if (request.method !== "POST") return json({ok:false,error:"method_not_allowed"},405);
          if (!(await authorizeCoachCI(request))) return json({ok:false,error:"unauthorized"},401);
          if (env.COACH_ENABLED !== "true") return json({ok:false,error:"coach_disabled"},503);
          if (!env.HOOSHI_API_KEY) return json({ok:false,error:"hooshi_key_missing"},503);
          if (url.pathname === "/coach-ci-smoke") {
            const result = await coachPreviewSmoke(env);
            return json(result,result.ok?200:502);
          }
          // Real webhook-shaped Bale messages, with a mock outbound transport and
          // a one-time fake seller. No Bale API key, production D1, or real seller involved.
          const number = String(crypto.getRandomValues(new Uint32Array(1))[0] % 900000000 + 100000000);
          const userId = "81" + number;
          const outsiderId = "82" + number;
          const adminId = "83" + number;
          const marker = crypto.randomUUID().slice(0, 8);
          const sellerName = "فروشنده فرضی " + marker;
          const storeName = "شعبه آزمایشی " + marker;
          const storeKey = key(storeName);
          const sellerKey = "coachci:" + crypto.randomUUID();
          const sent = [];
          const fakeEnv = Object.assign(Object.create(env), {
            __coachTestSend: async (chat, text) => { sent.push({chat, text}); }
          });
          const runBale = async (msg) => hook(new Request("https://preview.invalid/fictional-webhook", {
            method: "POST", headers: {"content-type":"application/json"},
            body: JSON.stringify({message: msg})
          }), fakeEnv);
          const makeMessage = (fromId, text, type = "private") => ({
            from: {id: fromId},
            chat: {id: type === "private" ? fromId : "-123456", type},
            text
          });
          let approvalOk = false, unapprovedBlocked = false, privateOnly = false;
          let answer = "", storedMessages = 0;
          try {
            await env.DB.prepare(
              "INSERT INTO aban_people(seller_key,store_key,store,seller_name,mehr_m,aban_m,days_elapsed,report_id) VALUES(?,?,?,?,400,450,30,-1)"
            ).bind(sellerKey,storeKey,storeName,sellerName).run();
            await env.DB.prepare(
              "INSERT INTO admins(user_id,first_name,username) VALUES(?,?,?)"
            ).bind(adminId,"مدیر آزمایش","coach_ci_admin").run();
            await ensureCoachMetricsTable(env);
            const fakeGroupRows = [
              ["1405-08",3,"cookware",120],
              ["1405-09",3,"cookware",80],
              ["1405-08",3,"tableware",30],
              ["1405-09",3,"tableware",45],
            ];
            for (const [period,day,group,sales] of fakeGroupRows) {
              await env.DB.prepare(
                "INSERT INTO coach_group_sales(seller_key,period,through_day,group_code,sales_m,source_ref) VALUES(?,?,?,?,?,?)"
              ).bind(sellerKey,period,day,group,sales,"ci-fictitious-only").run();
            }
            // The outsider self-registers a known name, but that is not coach authorization.
            await env.DB.prepare(
              "INSERT INTO aban_links(user_id,seller_key) VALUES(?,?)"
            ).bind(outsiderId,sellerKey).run();
            sent.length = 0;
            await runBale(makeMessage(outsiderId,"مربی من"));
            unapprovedBlocked = sent.length === 1 &&
              sent[0].text.includes("تأیید نشده") &&
              !sent[0].text.includes("۴۵۰");
            sent.length = 0;
            const adminMsg = makeMessage(adminId,
              "تایید مربی " + sellerName + " | " + storeName, "group");
            adminMsg.reply_to_message = {from:{id:userId}};
            await runBale(adminMsg);
            const seller = await verifiedCoachSeller(env,userId);
            approvalOk = seller?.seller_key === sellerKey &&
              sent.some(x=>x.text.includes("✅ دسترسی مربی"));
            sent.length = 0;
            await runBale(makeMessage(userId,"مربی من", "group"));
            privateOnly = sent.length === 1 &&
              sent[0].text.includes("فقط در گفت‌وگوی خصوصی") &&
              !sent[0].text.includes("۴۵۰");
            sent.length = 0;
            await runBale(makeMessage(userId,
              "مربی، فروش گروه پخت‌وپز من در آذر نسبت به آبان چه تغییری کرده؟ یک تمرین کاربردی پیشنهاد کن."));
            answer = sent[0]?.text || "";
            const row = await env.DB.prepare(
              "SELECT COUNT(*) AS n FROM coach_messages WHERE user_id=?"
            ).bind(userId).first();
            storedMessages = Number(row?.n || 0);
            const ok = approvalOk && unapprovedBlocked && privateOnly &&
              storedMessages === 2 && Boolean(answer) && /پخت.?و.?پز|قابلمه/.test(answer) &&
              !/در حال حاضر در دسترس نیست|موقتاً برقرار نیست|سقف آزمایشی/.test(answer);
            return json({ok,approvalOk,unapprovedBlocked,privateOnly,
              storedMessages,answer:answer.slice(0,1500),
              scenario:"fictional_bale_webhook_verified_seller_d1"}, ok?200:502);
          } finally {
            // Clean only this run's fake rows; avoid modifying any genuine seller.
            const deletes = [
              ["coach_messages","user_id",userId],
              ["coach_sessions","user_id",userId],
              ["coach_verified_links","user_id",userId],
              ["coach_group_sales","seller_key",sellerKey],
              ["aban_links","user_id",outsiderId],
              ["admins","user_id",adminId],
              ["aban_people","seller_key",sellerKey],
            ];
            for (const [table,field,value] of deletes) {
              try { await env.DB.prepare("DELETE FROM "+table+" WHERE "+field+"=?").bind(value).run(); }
              catch (_) {}
            }
          }
        }
        if (url.pathname === "/coach-preview-test") {
          if (request.method !== "POST") return json({ ok:false, error:"method_not_allowed" },405);
          if (env.COACH_ENABLED !== "true") return json({ok:false,error:"coach_disabled"},503);
          if (!env.COACH_TEST_TOKEN) return json({ok:false,error:"test_token_missing"},503);
          if (request.headers.get("x-coach-test-token") !== env.COACH_TEST_TOKEN) return json({ok:false,error:"invalid_test_token"},401);
          if (!env.HOOSHI_API_KEY) return json({ok:false,error:"hooshi_key_missing"},503);
          const result = await coachPreviewSmoke(env);
          return json(result,result.ok?200:502);
        }
      }
      await init(env);
      if (url.pathname.startsWith("/processor/")) return processor(request, env, url);
      if (request.method === "GET" && url.pathname === "/") {
        const latest = await env.DB.prepare("SELECT id,status,processed_at FROM reports ORDER BY id DESC LIMIT 1").first();
        return json({ ok: true, service: "Rekord Gheyrbarghi Aban", period: "1405/08", last_report: latest || null });
      }
      if (request.method === "GET" && url.pathname === "/setup") {
        const address = url.origin + await secretWebhookPath(env);
        const result = await bale(env, "setWebhook", { url: address });
        // Never disclose the shared webhook address through a public endpoint.
        return json({ ok: true, webhook_configured: true, bale_ok: result.ok !== false });
      }
      if (request.method === "GET" && url.pathname === "/debug") {
        const info = await bale(env, "getWebhookInfo");
        const counts = await env.DB.prepare("SELECT (SELECT COUNT(*) FROM aban_people) AS people,(SELECT COUNT(*) FROM aban_stores) AS stores,(SELECT COUNT(*) FROM aban_links) AS links,(SELECT COUNT(*) FROM reports) AS reports").first();
        const web = info.result || info;
        return json({ ok: true, webhook: {
          configured: Boolean(web.url), pending_update_count: web.pending_update_count ?? null,
        }, counts });
      }
      if (request.method === "POST" && url.pathname === await secretWebhookPath(env)) {
        return hook(request, env);
      }
      return new Response("Not Found", { status: 404 });
    } catch (err) {
      console.log(err?.stack || String(err));
      return json({ ok: false, error: String(err?.message || err) }, 500);
    }
  },
};
