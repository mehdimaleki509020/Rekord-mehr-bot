export { MyPlusReportStore } from "./myplus-report-store.js";
import { getMyPlusFile, initializeMyPlus, issueMyPlusCode, myPlusSellerKey, myPlusSupervisorId, removeMyPlusFile, salesUploaderId, serveMyPlus } from "./myplus-operations.js";
import { sellerBonus, supervisorBonus } from "./dey_rules.js";
import { freezeAutumn, applyAutumn, signature } from "./dey_baseline.js";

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
const token = (env) => env.BALE_TOKEN || env.BALE_BOT_TOKEN || env.BOT_TOKEN || "";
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
const send = (env, chat, text) => chat ? bale(env, "sendMessage", { chat_id: chat, text }) : Promise.resolve();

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

// Start the GitHub XLSB processor when a report is uploaded.
// A Cloudflare cron retry runs independently of GitHub's unreliable cron.
// The D1 lease avoids duplicate workflow launches for the same report.
export async function kickProcessor(env, requestFetch = fetch, nowSeconds = Math.floor(Date.now() / 1000)) {
  const report = await env.DB.prepare(
    "SELECT id FROM reports WHERE status='pending' ORDER BY id DESC LIMIT 1"
  ).first();
  if (!report) return { ok: false, reason: "empty" };
  if (env.MYPLUS_ASSETS && !(await env.DB.prepare("SELECT version FROM myplus_category_reference WHERE id=1").first())) {
    return { ok: false, reason: "category_reference_missing", report_id: report.id };
  }
  if (!String(env.GITHUB_ACTIONS_TOKEN || "").trim()) {
    return { ok: false, reason: "not_configured", report_id: report.id };
  }
  const claim = await env.DB.prepare(
    "INSERT INTO processor_dispatch_state(id,report_id,requested_at) VALUES(1,?,?) " +
    "ON CONFLICT(id) DO UPDATE SET report_id=excluded.report_id,requested_at=excluded.requested_at " +
    "WHERE processor_dispatch_state.report_id<>excluded.report_id " +
    "OR processor_dispatch_state.requested_at<=excluded.requested_at-180"
  ).bind(Number(report.id), nowSeconds).run();
  if (!Number(claim.meta?.changes || 0)) {
    return { ok: true, reason: "already_requested", report_id: report.id };
  }
  const result = await dispatchProcessor(env, requestFetch);
  if (!result.ok) {
    // Clear only OUR failed request, not the lease of a newer upload.
    await env.DB.prepare(
      "DELETE FROM processor_dispatch_state WHERE id=1 AND report_id=? AND requested_at=?"
    ).bind(Number(report.id), nowSeconds).run();
    return { ...result, report_id: report.id };
  }
  return { ok: true, reason: "dispatched", report_id: report.id };
}

async function init(env) {
  if (initialized) return;
  if (!env.DB) throw Error("D1 binding DB is missing");
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS dey_people(seller_key TEXT PRIMARY KEY,store_key TEXT NOT NULL,store TEXT NOT NULL,seller_name TEXT NOT NULL,target_m REAL NOT NULL,dey_m REAL NOT NULL,days_elapsed INTEGER NOT NULL,report_id INTEGER NOT NULL)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS dey_people_store ON dey_people(store_key)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS dey_stores(store_key TEXT PRIMARY KEY,store TEXT NOT NULL,target_m REAL NOT NULL,dey_m REAL NOT NULL,days_elapsed INTEGER NOT NULL,report_id INTEGER NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS myplus_coach_snapshot(id INTEGER PRIMARY KEY CHECK(id=1), report_id INTEGER NOT NULL, payload TEXT NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS myplus_coach_history(id INTEGER PRIMARY KEY CHECK(id=1), through_day INTEGER NOT NULL, payload TEXT NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS dey_links(user_id TEXT PRIMARY KEY,seller_key TEXT NOT NULL,linked_at TEXT DEFAULT CURRENT_TIMESTAMP)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS dey_autumn_archive(id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS azar_links(user_id TEXT PRIMARY KEY,seller_key TEXT NOT NULL,linked_at TEXT DEFAULT CURRENT_TIMESTAMP)"),
    env.DB.prepare("INSERT OR IGNORE INTO dey_links(user_id,seller_key,linked_at) SELECT user_id,seller_key,linked_at FROM azar_links"),
    // Old tables remain intact, allowing previously registered Aban users to migrate automatically.
    env.DB.prepare("CREATE TABLE IF NOT EXISTS sellers(seller_key TEXT PRIMARY KEY,store TEXT,store_key TEXT,seller_name TEXT,baseline_m REAL,target20_m REAL,target30_m REAL,target40_m REAL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS links(user_id TEXT PRIMARY KEY,seller_key TEXT,linked_at TEXT DEFAULT CURRENT_TIMESTAMP)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS reports(id INTEGER PRIMARY KEY AUTOINCREMENT,file_id TEXT,file_name TEXT,file_size INTEGER,file_path TEXT,uploader_user_id TEXT,uploader_chat_id TEXT,status TEXT DEFAULT 'pending',created_at TEXT DEFAULT CURRENT_TIMESTAMP,started_at TEXT,processed_at TEXT,matched_sellers INTEGER,sales_m REAL,note TEXT)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS reports_status ON reports(status,id)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS processor_dispatch_state(id INTEGER PRIMARY KEY CHECK(id=1),report_id INTEGER NOT NULL,requested_at INTEGER NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS admins(user_id TEXT PRIMARY KEY,first_name TEXT,username TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS supervisors(user_id TEXT PRIMARY KEY,store TEXT,store_key TEXT,display_name TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS bot_migrations(id TEXT PRIMARY KEY,applied_at TEXT DEFAULT CURRENT_TIMESTAMP)"),
  ]);
  if (env.MYPLUS_ASSETS) await initializeMyPlus(env.DB);
  // Never requeue archived Aban failures when Dey processing starts.
  initialized = true;
}

export function sellerMessage(person) {
  return [
    "🎯 تارگت شخصی: " + (Number(person.target_m)<0?"در انتظار تعیین":money(person.target_m)),
    "📊 فروش تاکنون: " + money(person.dey_m),
  ].join("\n");
}

function branchNetworkRank(branch, branches) {
  const cohort = consolidateStoreReports(branches).filter(b =>
    b.report_id === branch.report_id && Number(b.days_elapsed) === Number(branch.days_elapsed) &&
    Number(b.days_elapsed) > 0 && b.dey_m != null && Number.isFinite(Number(b.dey_m)));
  if (cohort.length < 5 || !cohort.some(b => b.store_key === branch.store_key)) return null;
  const values = cohort.map(b => Number(b.dey_m));
  const own = Number(branch.dey_m);
  return {
    rank: 1 + values.filter(value => value > own).length,
    count: values.length,
    average: values.reduce((sum, value) => sum + value, 0) / values.length,
    highest: Math.max(...values),
  };
}

export function branchBenchmarks(branch, branches, people) {
  const network = branchNetworkRank(branch, branches);
  const lines = [];
  if (network) {
    lines.push("جایگاه فروش شعبه (بازه یکسان؛ "+network.count+" شعبه دارای گزارش):");
    lines.push("رتبه: "+network.rank+" از "+network.count+" | میانگین: "+money(network.average)+" | ماکسیمم: "+money(network.highest)+" | فاصله تا اول: "+money(network.highest-Number(branch.dey_m)));
  } else lines.push("مقایسه شبکه: داده هم‌دوره کافی نیست.");
  if(people.length)lines.push("میانگین فروش فروشندگان دارای رکورد شعبه: "+money(people.reduce((a,p)=>a+Number(p.dey_m),0)/people.length));
  if(Number(branch.days_elapsed)===30&&Number(branch.target_m)>0)lines.push("رشد فروش نسبت به رکورد پاییز: "+((Number(branch.dey_m)/Number(branch.target_m)-1)*100).toLocaleString("fa-IR",{maximumFractionDigits:1})+"٪");
  return lines;
}
export function branchMessage(branch, people, branches=[]) {
  const date = branch.days_elapsed ? " تا " + Number(branch.days_elapsed).toLocaleString("fa-IR") + " دی" : " تا آخرین گزارش";
  const prize = supervisorBonus(branch.target_m, branch.dey_m);
  const lines = [
    "🏆 رکورد رشد دی | سوپروایزر " + branch.store,
    "🎯 رکورد ماهانه پاییز شعبه: " + (Number(branch.target_m)<0?"در انتظار تعیین":money(branch.target_m)),
    "📊 فروش" + date + ": " + money(branch.dey_m),
    "💰 جایزه سوپروایزر: " + money(prize),
    "",
    ...branchBenchmarks(branch,branches,people),
    "",
    "👥 فروشندگان (مبنای پاداش | فروش دی | جایزه):",
  ];
  people.sort((a, b) => Number(b.dey_m) - Number(a.dey_m));
  for (const p of people) {
    lines.push(p.seller_name + ": " + (Number(p.target_m)<0?"در انتظار تعیین":money(p.target_m)) + " | " +
      money(p.dey_m) + " | " + money(sellerBonus(p.target_m, p.dey_m)));
  }
  return lines.join("\n");
}

// Report-only store grouping. Do NOT mutate underlying sales, user links,
// supervisor identities or incentive payout calculations.
const ONLINE_CHANNEL_KEYS = new Set([key("ایکامرس"), key("باسلام"), key("تپسی شاپ")]);
const HIDDEN_REPORT_KEYS = new Set([key("ریتیل ستاد"), key("هاب مرکزی تهران")]);

export function consolidateStoreReports(branches) {
  const results = [];
  let online = null;
  for (const original of branches) {
    const storeKey = key(original.store);
    if (HIDDEN_REPORT_KEYS.has(storeKey)) continue;
    if (ONLINE_CHANNEL_KEYS.has(storeKey)) {
      if (!online) {
        online = {
          ...original,
          store: "آنلاین",
          store_key: key("آنلاین"),
          dey_m: 0,
          // Useful for branch comparison views; it remains a VIRTUAL group.
          target_m: 0,
        };
        results.push(online);
      }
      online.dey_m += Number(original.dey_m || 0);
      online.target_m += Number(original.target_m || 0);
      online.days_elapsed = Math.max(Number(online.days_elapsed || 0), Number(original.days_elapsed || 0));
      continue;
    }
    results.push({ ...original });
  }
  return results;
}

export function networkMessage(branches) {
  const visible = consolidateStoreReports(branches);
  if (!visible.length) return "⏳ هنوز گزارشی برای شبکه بارگذاری نشده است.";
  const sorted = visible.sort((a, b) =>
    Number(b.dey_m || 0) - Number(a.dey_m || 0) ||
    String(a.store).localeCompare(String(b.store), "fa"));
  const total = sorted.reduce((sum, store) => sum + Number(store.dey_m || 0), 0);
  const day = Math.max(0, ...sorted.map((store) => Number(store.days_elapsed || 0)));
  const date = day ? " تا " + day.toLocaleString("fa-IR") + " دی" : " تا آخرین گزارش";
  return [
    "📊 شبکه غیربرقی | فروش" + date,
    "کل فروش: " + money(total),
    "",
    ...sorted.map((store, index) =>
      (index + 1).toLocaleString("fa-IR") + ") " + store.store + ": " + money(store.dey_m)),
  ].join("\n");
}

// A private, read-only manager report. Use the same target and award functions
// as the seller panels, so displayed winners always match the bot's rules.
export function winnersMessages(people) {
  const winners = people.map((person) => ({
    ...person,
    award: sellerBonus(person.target_m, person.dey_m),
  })).filter((person) => person.award > 0)
    .sort((a, b) => b.award - a.award || Number(b.dey_m) - Number(a.dey_m) ||
      String(a.seller_name).localeCompare(String(b.seller_name), "fa"));
  const day = Math.max(0, ...people.map((person) => Number(person.days_elapsed || 0)));
  const date = day ? " تا " + day.toLocaleString("fa-IR") + " دی" : " تا آخرین گزارش";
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
      "🏆 مشمولان پاداش دی" + date + " | صفحه " +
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
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM dey_stores").first();
  return Number(row?.n || 0) > 0;
}

async function mine(env, userId) {
  const link = await env.DB.prepare("SELECT seller_key FROM dey_links WHERE user_id=?").bind(String(userId)).first();
  if (link) {
    const current = await env.DB.prepare("SELECT * FROM dey_people WHERE seller_key=?").bind(link.seller_key).first();
    if (current) return current;
    const old = await env.DB.prepare("SELECT * FROM azar_people WHERE seller_key=?").bind(link.seller_key).first();
    if (old) {
      const candidates=(await env.DB.prepare("SELECT * FROM dey_people WHERE store_key=?").bind(old.store_key).all()).results||[];
      const matches=candidates.filter(p=>signature(p.seller_name)===signature(old.seller_name));
      if(matches.length===1){
        await env.DB.prepare("INSERT OR REPLACE INTO dey_links(user_id,seller_key) VALUES(?,?)").bind(String(userId),matches[0].seller_key).run();
        return matches[0];
      }
    }
  }
  const previous = await env.DB.prepare("SELECT seller_key FROM aban_links WHERE user_id=?")
    .bind(String(userId)).first();
  if (previous) {
    const current = await env.DB.prepare("SELECT * FROM dey_people WHERE seller_key=?").bind(previous.seller_key).first();
    if (current) {
      await env.DB.prepare("INSERT OR REPLACE INTO dey_links(user_id,seller_key) VALUES(?,?)")
        .bind(String(userId),current.seller_key).run();
      return current;
    }
  }
  const old = await env.DB.prepare("SELECT s.store_key,s.seller_name FROM links l JOIN sellers s ON s.seller_key=l.seller_key WHERE l.user_id=?")
    .bind(String(userId)).first();
  if (!old) return null;
  const newKey = key(old.store_key) + ":" + nameKey(old.seller_name);
  const person = await env.DB.prepare("SELECT * FROM dey_people WHERE seller_key=?").bind(newKey).first();
  if (person) await env.DB.prepare("INSERT OR REPLACE INTO dey_links(user_id,seller_key) VALUES(?,?)")
    .bind(String(userId), person.seller_key).run();
  return person;
}

async function status(env, userId) {
  if (!(await hasData(env))) return "⏳ هنوز گزارش فروش دی پردازش نشده است.";
  const person = await mine(env, userId);
  if (!person) return "برای ثبت نام بنویسید:\nثبت نام [نام و نام خانوادگی]\nاگر همنام دارید: ثبت نام [نام] | [نام شعبه]";
  return sellerMessage(person);
}

async function branchData(env, store) {
  const storeKey = key(store);
  const branch = await env.DB.prepare("SELECT * FROM dey_stores WHERE store_key=?").bind(storeKey).first();
  if (!branch) return null;
  const people = (await env.DB.prepare("SELECT * FROM dey_people WHERE store_key=?").bind(storeKey).all()).results || [];
  const branches=(await env.DB.prepare("SELECT * FROM dey_stores WHERE report_id=?").bind(branch.report_id).all()).results||[];
  return { branch, people, branches };
}

async function branchPerformance(env, store, data) {
  const snapshot = data === undefined ? await branchData(env, store) : data;
  if (!snapshot) return { report: "⏳ اطلاعات فروشگاه «" + store + "» در گزارش دی یافت نشد." };
  const { branch, people, branches } = snapshot;
  return { report: branchMessage(branch, people, branches), reportDay: branch.days_elapsed };
}

async function branchStatus(env, store) {
  return (await branchPerformance(env, store)).report;
}

async function networkStatus(env) {
  const branches = (await env.DB.prepare(
    "SELECT * FROM dey_stores ORDER BY dey_m DESC,store ASC"
  ).all()).results || [];
  const people=(await env.DB.prepare("SELECT * FROM dey_people").all()).results||[];
  const eligible=(await env.DB.prepare("SELECT DISTINCT store_key FROM supervisors").all()).results||[];
  const supervisorKeys=new Set(eligible.map(x=>x.store_key));
  const sellerTotal=people.reduce((a,p)=>a+sellerBonus(p.target_m,p.dey_m),0);
  const supTotal=branches.filter(b=>supervisorKeys.has(b.store_key)).reduce((a,b)=>a+supervisorBonus(b.target_m,b.dey_m),0);
  const total=sellerTotal+supTotal;
  const day=Math.max(0,...branches.map(b=>Number(b.days_elapsed)||0));
  const forecast=day>0?people.reduce((a,p)=>a+sellerBonus(p.target_m,p.dey_m*30/day),0)+branches.filter(b=>supervisorKeys.has(b.store_key)).reduce((a,b)=>a+supervisorBonus(b.target_m,b.dey_m*30/day),0):0;
  const qualified=people.filter(p=>sellerBonus(p.target_m,p.dey_m)>0).length;
  const qualifiedSup=branches.filter(b=>supervisorKeys.has(b.store_key)&&supervisorBonus(b.target_m,b.dey_m)>0).length;
  return networkMessage(branches)+"\n\nپاداش فروشندگان: "+money(sellerTotal)+"\nپاداش سوپروایزرها: "+money(supTotal)+"\nجمع پاداش موقت: "+money(total)+"\nمصرف بودجه ۵۰۰ میلیونی: "+(total/5).toLocaleString("fa-IR",{maximumFractionDigits:1})+"٪"+"\nمشمولان: "+qualified+" فروشنده | "+qualifiedSup+" سوپروایزر"+(day>0?"\nبرآورد خطی پاداش پایان ماه: "+money(forecast):"")+(total>500?"\n⚠️ پاداش محاسبه‌شده از بودجه عبور کرده؛ تأیید مدیر لازم است.":"");
}

async function winnersStatus(env) {
  const people = (await env.DB.prepare(
    "SELECT seller_name,store,target_m,dey_m,days_elapsed FROM dey_people"
  ).all()).results || [];
  if (!people.length) return ["⏳ هنوز اطلاعات فروشندگان دی ثبت نشده است."];
  return winnersMessages(people);
}

async function resolveBranchName(env, text) {
  const names = (await env.DB.prepare("SELECT store,store_key FROM dey_stores").all()).results || [];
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
  const ids = String(env.ADMIN_IDS || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (ids.includes(String(user.id))) return true;
  if (await env.DB.prepare("SELECT 1 AS x FROM admins WHERE user_id=?").bind(String(user.id)).first()) return true;
  // Never grant admin rights to the first person who messages an empty bot.
  // Existing admins in D1 and explicitly configured ADMIN_IDS are trusted.
  return false;
}

async function myPlusIdentity(env, userId) {
  if (userId === salesUploaderId) return { role: "uploader" };
  const sellerKey = myPlusSellerKey(userId);
  if (sellerKey !== null) {
    const person = await env.DB.prepare("SELECT * FROM dey_people WHERE seller_key=?").bind(sellerKey).first();
    return person ? { role: "seller", report: sellerMessage(person), reportDay: person.days_elapsed, person } : null;
  }
  const supervisorId = myPlusSupervisorId(userId);
  if (supervisorId !== null) {
    const supervisor = await supervisorOf(env, supervisorId);
    if (!supervisor) return null;
    const branchSnapshot = await branchData(env, supervisor.store);
    return { role: "supervisor", supervisor, branchSnapshot, ...await branchPerformance(env, supervisor.store, branchSnapshot) };
  }
  return (await admin(env, { id: userId })) ? { role: "manager" } : null;
}

async function sellerCoach(env, person) {
  const [snapshot, history, reference] = await env.DB.batch([
    env.DB.prepare("SELECT payload FROM myplus_coach_snapshot WHERE report_id=?").bind(person.report_id),
    env.DB.prepare("SELECT through_day,payload FROM myplus_coach_history WHERE id=1"),
    env.DB.prepare("SELECT version FROM myplus_category_reference WHERE id=1"),
  ]);
  const saved = snapshot.results[0];
  if (!saved) return { available: false };
  const version = reference.results[0]?.version;
  const snapshotData = JSON.parse(saved.payload);
  if (!version || snapshotData.version !== version) return { available: false };
  const record = snapshotData.people[person.seller_key] ?? {
    sales: { value: person.dey_m }, orders: { value: person.dey_m === 0 ? 0 : null },
    basket: { value: null }, groups: { strong: null, improve: null },
  };
  const previous = history.results[0];
  const day = person.days_elapsed;
  const historyData = previous?.through_day >= day ? JSON.parse(previous.payload) : null;
  const old = historyData?.version === version && historyData.policy === snapshotData.policy
    ? historyData.people[person.seller_key]?.[day - 1] : null;
  return {
    available: true, day, store: person.store, target: person.target_m, ...record,
    previous: old ? { sales: old[0], orders: old[1], basket: old[1] > 0 ? old[0] / old[1] : null } : null,
  };
}

function supervisorCoach(snapshot) {
  if (!snapshot) return { available: false };
  const { branch, people, branches } = snapshot;
  const team = people.filter(person => person.report_id === branch.report_id &&
    Number(person.days_elapsed) === Number(branch.days_elapsed));
  return {
    available: true,
    role: "supervisor",
    day: branch.days_elapsed,
    store: branch.store,
    sales: branch.dey_m,
    record: branch.target_m,
    bonus: supervisorBonus(branch.target_m, branch.dey_m),
    network: branchNetworkRank(branch, branches),
    team: team.map(person => ({
      name: person.seller_name, sales: person.dey_m, target: person.target_m,
    })),
  };
}

const myPlusOperations = {
  identity: myPlusIdentity,
  coach: sellerCoach,
  supervisorCoach,
  staff: (env, userId) => admin(env, { id: userId }),
  network: networkStatus,
  winners: winnersStatus,
  branch: branchStatus,
  kick: kickProcessor,
  replace: (env, userId, command) => replaceSupervisor(env, {
    from: { id: userId }, chat: { id: userId, type: "private" }, text: command,
  }, true),
};

async function register(env, userId, input) {
  if (!(await hasData(env))) return "ابتدا گزارش فروش دی باید بارگذاری و پردازش شود.";
  const parts = input.split("|").map((value) => value.trim());
  const wantedName = nameKey(parts[0]);
  const wantedStore = parts[1] ? key(parts[1]) : "";
  if (!wantedName) return "لطفاً نام و نام خانوادگی را وارد کنید.";
  const all = (await env.DB.prepare("SELECT * FROM dey_people").all()).results || [];
  let matches = all.filter((row) => nameKey(row.seller_name) === wantedName &&
    (!wantedStore || row.store_key === wantedStore));
  if (matches.length === 0) matches = all.filter((row) =>
    (nameKey(row.seller_name).includes(wantedName) || wantedName.includes(nameKey(row.seller_name))) &&
    (!wantedStore || row.store_key === wantedStore));
  if (matches.length !== 1) return matches.length > 1 ?
    "چند فروشنده با این نام پیدا شد. بنویسید: ثبت نام [نام کامل] | [نام شعبه]" :
    "نام پیدا نشد؛ نام و فروشگاه را مطابق گزارش فروش وارد کنید.";
  const person = matches[0];
  // Avoid allowing a second Bale account to claim an already-linked seller.
  const registered = await env.DB.prepare("SELECT user_id FROM dey_links WHERE seller_key=? LIMIT 1")
    .bind(person.seller_key).first();
  if (registered && String(registered.user_id) !== String(userId)) {
    return "این فروشنده قبلاً به یک حساب بله متصل شده است. برای اصلاح حساب با مدیر طرح هماهنگ کنید.";
  }
  const previousOwner = await env.DB.prepare("SELECT user_id FROM aban_links WHERE seller_key=? LIMIT 1")
    .bind(person.seller_key).first();
  if (previousOwner && String(previousOwner.user_id) !== String(userId)) {
    return "این فروشنده قبلاً در طرح پاییز ثبت شده است. برای اصلاح حساب با مدیر طرح هماهنگ کنید.";
  }
  await env.DB.prepare("INSERT OR REPLACE INTO dey_links(user_id,seller_key) VALUES(?,?)")
    .bind(String(userId), person.seller_key).run();
  return sellerMessage(person);
}

export async function replaceSupervisor(env,message,isAdmin){
 const raw=String(message.text||"").trim();
 const propose=/^جایگزینی سرپرست\s+(.+)$/u.exec(raw);
 const confirm=/^ت[اأ]یید جایگزینی\s+([a-f0-9]{12})$/u.exec(raw);
 if(!propose&&!confirm)return null;
 if(!isAdmin||message.chat?.type!=="private"||String(message.chat.id)!==String(message.from?.id))return "این دستور فقط در گفت‌وگوی خصوصی مدیر مجاز است.";
 const manager=String(message.from.id);
 await env.DB.prepare("CREATE TABLE IF NOT EXISTS supervisor_pending(manager_id TEXT PRIMARY KEY,nonce TEXT NOT NULL,store_key TEXT NOT NULL,seller_key TEXT NOT NULL,target_id TEXT NOT NULL,expires INTEGER NOT NULL)").run();
 if(propose){
  const parts=propose[1].split("|").map(v=>v.trim());
  if(parts.length!==2||!parts[0]||key(parts[1]).length<3)return "فرمت: جایگزینی سرپرست نام فروشگاه | نام فروشنده";
  const store=await env.DB.prepare("SELECT store,store_key FROM dey_stores WHERE store_key=?").bind(key(parts[0])).first();
  if(!store)return "نام دقیق فروشگاه یافت نشد.";
  const all=(await env.DB.prepare("SELECT seller_key,seller_name FROM dey_people WHERE store_key=?").bind(store.store_key).all()).results||[];
  const wanted=nameKey(parts[1]);let matches=all.filter(p=>nameKey(p.seller_name)===wanted);
  if(!matches.length)matches=all.filter(p=>nameKey(p.seller_name).includes(wanted));
  if(matches.length!==1)return matches.length?"چند فروشنده منطبق است؛ نام کامل را وارد کنید: "+matches.map(p=>p.seller_name).join("، "):"فروشنده یافت نشد.";
  const p=matches[0],links=(await env.DB.prepare("SELECT user_id FROM dey_links WHERE seller_key=? UNION SELECT user_id FROM aban_links WHERE seller_key=? AND NOT EXISTS (SELECT 1 FROM dey_links z WHERE z.user_id=aban_links.user_id)").bind(p.seller_key,p.seller_key).all()).results||[];
  if(links.length!==1)return "برای این فروشنده حساب ثبت‌شده یکتا یافت نشد؛ هیچ دسترسی تغییر نکرد.";
  const target=String(links[0].user_id);
  if(target===manager||await admin(env,{id:target}))return "حساب مدیر را نمی‌توان از این مسیر به سرپرست تبدیل کرد.";
  const existing=await supervisorOf(env,target);
  if(existing&&existing.store_key!==store.store_key)return "این حساب سرپرست شعبه دیگری است؛ ابتدا وضعیت آن بررسی شود.";
  const nonce=crypto.randomUUID().replace(/-/g,"").slice(0,12);
  await env.DB.prepare("INSERT OR REPLACE INTO supervisor_pending(manager_id,nonce,store_key,seller_key,target_id,expires) VALUES(?,?,?,?,?,?)").bind(manager,nonce,store.store_key,p.seller_key,target,Date.now()+600000).run();
  const previous=(await env.DB.prepare("SELECT display_name FROM supervisors WHERE store_key=?").bind(store.store_key).all()).results||[];
  return "فروشگاه: "+store.store+"\nسرپرست جدید: "+p.seller_name+"\nدسترسی سرپرست‌های قبلی این شعبه لغو می‌شود: "+(previous.map(x=>x.display_name).join("، ")||"هیچ‌کس")+"\nبرای تأیید تا ۱۰ دقیقه:\nتایید جایگزینی "+nonce;
 }
 const pending=await env.DB.prepare("SELECT * FROM supervisor_pending WHERE manager_id=? AND nonce=? AND expires>=?").bind(manager,confirm[1],Date.now()).first();
 if(!pending)return "درخواست معتبر نیست یا منقضی شده است. جایگزینی را دوباره آغاز کنید.";
 const p=await env.DB.prepare("SELECT seller_name,store,store_key FROM dey_people WHERE seller_key=? AND store_key=?").bind(pending.seller_key,pending.store_key).first();
 const links=(await env.DB.prepare("SELECT user_id FROM dey_links WHERE seller_key=? UNION SELECT user_id FROM aban_links WHERE seller_key=? AND NOT EXISTS (SELECT 1 FROM dey_links z WHERE z.user_id=aban_links.user_id)").bind(pending.seller_key,pending.seller_key).all()).results||[];
 const existing=await supervisorOf(env,pending.target_id);
 if(!p||links.length!==1||String(links[0].user_id)!==pending.target_id||pending.target_id===manager||await admin(env,{id:pending.target_id})||(existing&&existing.store_key!==pending.store_key))return "اطلاعات حساب تغییر کرده است؛ جایگزینی را دوباره آغاز کنید.";
 // Transactional replacement; consume the pending nonce and keep all sales and admin records.
 const guard="EXISTS(SELECT 1 FROM supervisor_pending WHERE manager_id=? AND nonce=? AND expires>=?)";
 const now=Date.now(),args=[manager,confirm[1],now];
 const result=await env.DB.batch([
  env.DB.prepare("DELETE FROM supervisors WHERE store_key=? AND "+guard).bind(pending.store_key,...args),
  env.DB.prepare("INSERT INTO supervisors(user_id,store,store_key,display_name) SELECT ?,?,?,? WHERE "+guard).bind(pending.target_id,p.store,p.store_key,p.seller_name,...args),
  env.DB.prepare("DELETE FROM supervisor_pending WHERE manager_id=? AND nonce=?").bind(manager,confirm[1])
 ]);
 if(!result[1]?.meta?.changes)return "جایگزینی انجام نشد؛ درخواست را دوباره آغاز کنید.";
 return "✅ "+p.seller_name+" به عنوان تنها سرپرست "+p.store+" ثبت شد. دسترسی سرپرست‌های قبلی شعبه لغو شد؛ سوابق فروش و نقش مدیر بدون تغییر ماند.";
}

async function assignSupervisor(env, user, message, storeName) {
  if (!(await admin(env, user))) return "⛔ مخصوص مدیر طرح است.";
  const target = message.reply_to_message?.from;
  if (!target?.id) return "روی پیام مستقیم سوپروایزر Reply کنید یا از دستور جایگزینی سرپرست استفاده کنید.";
  if(target.is_bot||String(target.id)===String(user.id)||await admin(env,target)||message.reply_to_message?.forward_from||message.reply_to_message?.forward_origin||message.reply_to_message?.forward_date)return "ثبت از پیام فورواردشده یا حساب مدیر مجاز نیست؛ از دستور جایگزینی سرپرست استفاده کنید.";
  const store = await env.DB.prepare("SELECT * FROM dey_stores WHERE store_key=?").bind(key(storeName)).first();
  if (!store) return "فروشگاه پیدا نشد؛ ابتدا گزارش فروش دی را بارگذاری کنید.";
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
  const previous = await env.DB.prepare(
    "SELECT id,status FROM reports WHERE file_id=? ORDER BY id DESC LIMIT 1"
  ).bind(String(file.file_id)).first();
  if (previous && ["pending", "processing", "done"].includes(previous.status)) {
    if (previous.status === "pending") {
      // If the original dispatch failed, allow the same file to restart it.
      await kickProcessor(env);
    }
    await send(env, chat, "ℹ️ این فایل قبلاً به‌عنوان گزارش شماره " + previous.id +
      " دریافت شده است. وضعیت: " + previous.status + ". نیازی به بارگذاری دوباره نیست.");
    return;
  }
  const result = await bale(env, "getFile", { file_id: file.file_id });
  if (!result?.result?.file_path) throw Error("Bale getFile returned no file_path");
  const row = await env.DB.prepare("INSERT INTO reports(file_id,file_name,file_size,file_path,uploader_user_id,uploader_chat_id,status) VALUES(?,?,?,?,?,?,'pending')")
    .bind(String(file.file_id), name, Number(file.file_size || 0), result.result.file_path,
      String(message.from?.id || ""), String(chat)).run();
  // This requests processing automatically on every new upload.
  const dispatch = await kickProcessor(env);
  const messageStatus = dispatch.ok ?
    dispatch.reason === "already_requested" ? "🔄 درخواست پردازش خودکار قبلاً ارسال شده است." :
      "🚀 درخواست پردازش خودکار به GitHub ارسال شد." :
    dispatch.reason === "category_reference_missing" ?
      "گزارش در صف است. برای شروع پردازش، مدیر باید مرجع دسته‌بندی را در مای‌پلاس ثبت کند." :
    dispatch.reason === "not_configured" ?
      "⚠️ گزارش در صف محفوظ است؛ برای شروع خودکار Secret با نام GITHUB_ACTIONS_TOKEN را در Cloudflare تنظیم کنید." :
      "⚠️ اتصال پردازش خودکار پاسخ نداد؛ گزارش محفوظ است و Cloudflare دوباره تلاش می‌کند.";
  await send(env, chat, "✅ گزارش دریافت شد. شماره: " + row.meta?.last_row_id +
    "\n" + messageStatus);
}

async function hook(request, env) {
  const update = await request.json();
  const message = update.message;
  if (!message) return new Response("OK");
  if (message.document) {
    await upload(env, message);
    return new Response("OK");
  }
  const chat = message.chat?.id;
  const user = message.from || {};
  const text = String(message.text || "").trim();
  const sup = await supervisorOf(env, user.id);
  const isAdmin = await admin(env, user);
  if (env.MYPLUS_ASSETS && text === "کد مای پلاس") {
    if (message.chat?.type !== "private" || String(chat) !== String(user.id)) {
      await send(env, chat, "برای دریافت کد مای‌پلاس، در گفت‌وگوی خصوصی ربات بنویسید «کد مای پلاس».");
    } else if (isAdmin) {
      const code = await issueMyPlusCode(env.DB, String(user.id));
      const app = new URL("/myplus/?staff=1", request.url);
      await send(env, chat, "کد ورود مدیر به مای‌پلاس\n" + code + "\n" + app.href +
        "\nاین کد را محرمانه نگه دارید. دریافت کد تازه، کد و نشست‌های قبلی را باطل می‌کند.");
    } else {
      await send(env, chat, "برای ورود به مای‌پلاس، کد یک‌بارمصرف فعال‌سازی را از مدیر طرح دریافت کنید.");
    }
    return new Response("OK");
  }
  const replacement=await replaceSupervisor(env,message,isAdmin);
  if(replacement!==null){await send(env,chat,replacement);return new Response("OK");}

  // Personal sales, registration and management details are private only.
  const privateCommands = text === "/start" || text === "شروع" ||
    text === "وضعیت من" || text === "ثبت نام" || text === "ثبت‌نام" ||
    /^ثبت[ ‌-]?نام\s+/u.test(text) || text === "تیم من" ||
    text === "وضعیت شعبه" || text.startsWith("وضعیت شعبه ") ||
    text === "شبکه" || text === "برندگان" || text === "برندگان دی" ||
    text === "آخرین گزارش" || text === "پردازش فوری" || text === "وضعیت پردازش";
  if (privateCommands && message.chat?.type !== "private") {
    await send(env, chat, "🔒 برای حفظ محرمانگی اطلاعات، این دستور را در گفت‌وگوی خصوصی ربات ارسال کنید.");
    return new Response("OK");
  }
  if (text === "/start" || text === "شروع" || text === "وضعیت من") {
    if (sup && !isAdmin) await send(env, chat, await branchStatus(env, sup.store));
    else if (isAdmin) await send(env, chat, [
      "🏆 رکورد رشد دی | مدیر طرح",
      "• برای فروش کل و رتبه شعب: شبکه",
      "• برای جزئیات یک شعبه: فقط نام فروشگاه را بنویسید",
      "• فروشندگان مشمول پاداش: برندگان دی",
      "• گزارش وضعیت اتصال و صف: وضعیت پردازش",
      "• برای اجرای دستی صف: پردازش فوری",
      "• آخرین گزارش",
      "• ارسال فایل تجمعی SalesReport.xlsb تا روز گزارش (اولین فایل شامل کل پاییز و دی) در گفت‌وگوی خصوصی",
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
    if (sup && !isAdmin) await send(env, chat, await branchStatus(env, sup.store));
    else if (isAdmin) await send(env, chat, await branchStatus(env, text.slice("وضعیت شعبه".length).trim()));
    else await send(env, chat, "⛔ این دستور مخصوص سوپروایزر و مدیر است.");
    return new Response("OK");
  }
  if (text === "شبکه" && isAdmin) {
    await send(env, chat, await networkStatus(env));
    return new Response("OK");
  }
  if (text === "برندگان دی" || text === "برندگان") {
    if (!isAdmin) await send(env, chat, "⛔ این گزارش مخصوص مدیر طرح است.");
    else if (message.chat?.type !== "private") await send(env, chat,
      "برای دریافت فهرست مشمولان در گفت‌وگوی خصوصی ربات بنویسید: برندگان دی");
    else for (const page of await winnersStatus(env)) await send(env, chat, page);
    return new Response("OK");
  }
  if (text === "وضعیت پردازش") {
    if (!isAdmin || message.chat?.type !== "private") {
      await send(env, chat, "⛔ این گزارش فقط در گفت‌وگوی خصوصی مدیر طرح قابل مشاهده است.");
    } else {
      const last = await env.DB.prepare("SELECT id,status,created_at,processed_at,note FROM reports ORDER BY id DESC LIMIT 1").first();
      const queue = await env.DB.prepare("SELECT COUNT(*) AS n FROM reports WHERE status='pending'").first();
      await send(env, chat, [
        "🔧 وضعیت پردازش خودکار گزارش‌های غیربرقی",
        "اتصال فوری GitHub: " + (String(env.GITHUB_ACTIONS_TOKEN || "").trim() ? "✅ تنظیم شده" : "❌ تنظیم نشده"),
        "گزارش‌های در صف: " + Number(queue?.n || 0).toLocaleString("fa-IR"),
        last ? "آخرین گزارش: #" + last.id + " | " + last.status : "هنوز گزارشی دریافت نشده است.",
        last?.processed_at ? "زمان پایان: " + last.processed_at + " (UTC)" : "",
        last?.status === "error" ? "علت خطا: " + String(last.note || "").slice(0, 250) : "",
      ].filter(Boolean).join("\n"));
    }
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
        const result = await kickProcessor(env);
        await send(env, chat, result.ok ?
          result.reason === "already_requested" ?
            "🔄 پردازش گزارش شماره " + pending.id + " قبلاً درخواست شده است." :
            "🚀 درخواست پردازش گزارش شماره " + pending.id + " به GitHub ارسال شد." :
          result.reason === "category_reference_missing" ?
            "ابتدا مرجع دسته‌بندی چهارسطحی را در پنل مدیر مای‌پلاس ثبت کنید." :
          result.reason === "not_configured" ?
            "⚠️ اتصال فوری فعال نیست: Secret با نام GITHUB_ACTIONS_TOKEN را در Cloudflare ثبت کنید." :
            "⚠️ GitHub فعلاً درخواست را نپذیرفت؛ بررسی مجدد خودکار فعال است.");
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

// Restore the CLOSED Aban baseline from the archived Aban tables, never from
// partial month-8 rows in an Dey report. The archive is read-only here.
// Include old sellers/stores with zero Dey sales so no user link disappears.
function statementsForSnapshot(env, data, reportId) {
  const people = [], stores = [], peopleKeys = new Set(), storeKeys = new Set();
  for (const s of data.stores) {
    const id = key(s.store);
    if (!id || id !== s.store_key || storeKeys.has(id)) throw Error("Invalid or duplicate store key");
    storeKeys.add(id);
    stores.push([id, s.store, finiteAmount(s.target_m), finiteAmount(s.dey_m),
      Number(data.days_elapsed || 0), reportId]);
  }
  for (const p of data.sellers) {
    const storeKey = key(p.store), personKey = storeKey + ":" + nameKey(p.seller_name);
    if (!storeKeys.has(storeKey) || personKey !== p.seller_key ||
      peopleKeys.has(personKey)) throw Error("Invalid or duplicate seller");
    peopleKeys.add(personKey);
    people.push([personKey, storeKey, p.store, p.seller_name,
      finiteAmount(p.target_m), finiteAmount(p.dey_m), Number(data.days_elapsed || 0), reportId]);
  }
  return [
    env.DB.prepare("DELETE FROM dey_people"),
    env.DB.prepare("DELETE FROM dey_stores"),
    ...insertMany(env, "dey_stores",
      ["store_key", "store", "target_m", "dey_m", "days_elapsed", "report_id"], stores),
    ...insertMany(env, "dey_people",
      ["seller_key", "store_key", "store", "seller_name", "target_m", "dey_m", "days_elapsed", "report_id"], people),
    ...statementsForCoach(env, data.coach, reportId, data.category_reference_version, data.category_policy),
    env.DB.prepare("UPDATE reports SET status='done',processed_at=CURRENT_TIMESTAMP,matched_sellers=?,sales_m=?,note=?,file_path=NULL WHERE id=?")
      .bind(people.length, finiteAmount(data.sales_m), "دی ۱۴۰۵ | روز " + data.days_elapsed +
        " | فروشندگان " + people.length + " | شعب " + stores.length, reportId),
  ];
}

function statementsForCoach(env, coach, reportId, version, policy) {
  if (!version || !coach?.people) return [];
  const statements = [];
  const snapshot = JSON.stringify({ version, policy, people: coach.people });
  if (new TextEncoder().encode(snapshot).byteLength < 1_500_000) statements.push(env.DB.prepare(
    "INSERT INTO myplus_coach_snapshot VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET report_id=excluded.report_id,payload=excluded.payload"
  ).bind(reportId, snapshot));
  if (coach.previous?.through > 0 && coach.previous?.people) {
    const previous = JSON.stringify({ version, policy, people: coach.previous.people });
    if (new TextEncoder().encode(previous).byteLength < 1_500_000) statements.push(env.DB.prepare(
      "INSERT INTO myplus_coach_history VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET " +
      "through_day=excluded.through_day,payload=excluded.payload WHERE excluded.through_day >= myplus_coach_history.through_day " +
      "OR json_extract(myplus_coach_history.payload, '$.version') IS NOT ? " +
      "OR json_extract(myplus_coach_history.payload, '$.policy') IS NOT ?"
    ).bind(coach.previous.through, previous, version, policy ?? null));
  }
  return statements;
}

function alignCoachKeys(raw, saved) {
  if (!raw.coach) return;
  const identity = person => person.store_key + ":" + signature(person.seller_name);
  const keys = new Map(saved.sellers.map(person => [identity(person), person.seller_key]));
  const aliases = new Map(raw.sellers.map(person => [person.seller_key, keys.get(identity(person)) ?? person.seller_key]));
  const remap = people => Object.fromEntries(Object.entries(people ?? {}).map(
    ([key, record]) => [aliases.get(key) ?? key, record]
  ));
  saved.coach = { people: remap(raw.coach.people) };
  if (raw.coach.previous) saved.coach.previous = {
    through: raw.coach.previous.through, people: remap(raw.coach.previous.people),
  };
}

async function processor(request, env, url) {
  if (!(await authorize(request))) return json({ ok: false, error: "unauthorized" }, 401);
  if (request.method === "GET" && url.pathname === "/processor/category-reference") {
    const ref = await env.DB.prepare("SELECT version,payload FROM myplus_category_reference WHERE id=1").first();
    return ref ? json({ version: ref.version, catalog: JSON.parse(ref.payload) }) :
      json({ error: "category_reference_missing" }, 409);
  }
  if (request.method === "GET" && url.pathname === "/processor/pending") {
    if (!(await env.DB.prepare("SELECT version FROM myplus_category_reference WHERE id=1").first())) {
      return json({ ok: true, job: null, reason: "category_reference_missing" });
    }
    await env.DB.prepare("UPDATE reports SET status='pending',started_at=NULL WHERE status='processing' AND started_at < datetime('now','-30 minutes')").run();
    // Atomically claim the most recent cumulative report.
    const claimed = await env.DB.prepare(
      "UPDATE reports SET status='processing',started_at=CURRENT_TIMESTAMP " +
      "WHERE id=(SELECT id FROM reports WHERE status='pending' ORDER BY id DESC LIMIT 1) " +
      "AND status='pending' RETURNING id,file_name,file_size"
    ).all();
    const report = (claimed.results || [])[0];
    return json({ ok: true, job: report || null });
  }
  let match = url.pathname.match(/^\/processor\/jobs\/(\d+)\/file$/);
  if (request.method === "GET" && match) {
    const report = await env.DB.prepare("SELECT file_path FROM reports WHERE id=?").bind(Number(match[1])).first();
    if (!report?.file_path) return json({ error: "not_found" }, 404);
    const appFile = await getMyPlusFile(env, report.file_path);
    if (appFile) return appFile;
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
    const reference = await env.DB.prepare("SELECT version FROM myplus_category_reference WHERE id=1").first();
    if (!reference || data.category_reference_version !== reference.version) {
      return json({ error: "category_reference_changed" }, 409);
    }
    if (data.period_year !== 1405 || data.period_month !== 10 ||
        !Array.isArray(data.sellers) || !Array.isArray(data.stores) ||
        data.stores.length === 0 || Number(data.dey_rows || 0) === 0 ||
        data.sellers.length > 5000 || Number(data.days_elapsed || 0) < 1 ||
        Number(data.days_elapsed || 0) > 30) {
      return json({ error: "invalid_dey_snapshot" }, 422);
    }
    const later = await env.DB.prepare(
      "SELECT id FROM reports WHERE status='done' AND id>? LIMIT 1"
    ).bind(reportId).first();
    if (later) {
      await env.DB.prepare("UPDATE reports SET status='superseded', " +
        "processed_at=CURRENT_TIMESTAMP,note='Newer report already saved',file_path=NULL WHERE id=?")
        .bind(reportId).run();
      await removeMyPlusFile(env, report.file_path);
      return json({ ok: true, superseded: true });
    }
    const last = await env.DB.prepare("SELECT MAX(days_elapsed) AS day FROM dey_stores").first();
    if (Number(last?.day || 0) > Number(data.days_elapsed || 0)) {
      return json({ error: "report_is_older_than_current_snapshot" }, 409);
    }
    const saved = await env.DB.prepare("SELECT payload FROM dey_autumn_archive WHERE id=1").first();
    let archive;
    try {
      archive = saved ? JSON.parse(saved.payload) : freezeAutumn(data);
      const savedData = applyAutumn(data,archive);
      alignCoachKeys(data, savedData);
      data = savedData;
    } catch (e) {
      return json({error:String(e.message||e)},422);
    }
    const archiveStatement = saved ? [] : [env.DB.prepare("INSERT INTO dey_autumn_archive(id,payload) VALUES(1,?)").bind(JSON.stringify(archive))];
    const committed = await env.DB.batch([
      ...archiveStatement,
      ...statementsForSnapshot(env, data, reportId),
      env.DB.prepare("UPDATE reports SET status='superseded',processed_at=CURRENT_TIMESTAMP, " +
        "note='Replaced by newer complete Dey report'," +
        "file_path=CASE WHEN file_path LIKE 'myplus/%' THEN file_path ELSE NULL END " +
        "WHERE status='pending' AND id<? RETURNING file_path").bind(reportId),
    ]);
    const superseded = committed.at(-1).results ?? [];
    await Promise.all([
      removeMyPlusFile(env, report.file_path),
      ...superseded.map(row => removeMyPlusFile(env, row.file_path)),
    ]);
    if (report.uploader_chat_id) await send(env, report.uploader_chat_id, [
      "✅ گزارش دی پردازش و جایگزین شد.",
      "فروش تا روز " + data.days_elapsed + " دی: " + money(data.sales_m),
      "فروشندگان: " + data.sellers.length + " | فروشگاه‌ها: " + data.stores.length,
      "مبنای قطعی پاییز ثابت و محفوظ است.",
    ].join("\n")).catch((err) => console.log("Upload notice failed:", String(err)));
    return json({ ok: true, saved_sellers: data.sellers.length, saved_stores: data.stores.length });
  }
  match = url.pathname.match(/^\/processor\/jobs\/(\d+)\/error$/);
  if (request.method === "POST" && match) {
    const data = await request.json().catch(() => ({}));
    const report = await env.DB.prepare("UPDATE reports SET status='error',processed_at=CURRENT_TIMESTAMP,note=? WHERE id=? AND status='processing' RETURNING file_path")
      .bind(String(data.error || "processor error").slice(0, 1000), Number(match[1])).first();
    await removeMyPlusFile(env, report?.file_path);
    return json({ ok: true });
  }
  return json({ error: "not_found" }, 404);
}

export default {
  async scheduled(_controller, env) {
    await init(env);
    // Recover abandoned GitHub jobs without waiting for GitHub's irregular cron.
    await env.DB.prepare("UPDATE reports SET status='pending',started_at=NULL " +
      "WHERE status='processing' AND started_at < datetime('now','-30 minutes')").run();
    const result = await kickProcessor(env);
    if (!result.ok && !["empty", "not_configured", "category_reference_missing"].includes(result.reason)) {
      console.log("Automatic report retry:", result.reason);
    }
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      await init(env);
      if (env.MYPLUS_ASSETS && url.pathname.startsWith("/myplus/api/")) {
        return await serveMyPlus(request, env, myPlusOperations);
      }
      if (url.pathname.startsWith("/processor/")) return processor(request, env, url);
      if (request.method === "GET" && url.pathname === "/") {
        const latest = await env.DB.prepare("SELECT id,status,processed_at FROM reports ORDER BY id DESC LIMIT 1").first();
        return json({ ok: true, service: "Rekord Gheyrbarghi Dey", period: "1405/10", last_report: latest || null });
      }
      if (request.method === "GET" && url.pathname === "/setup") {
        const address = url.origin + await secretWebhookPath(env);
        const result = await bale(env, "setWebhook", { url: address });
        // Never disclose the shared webhook address through a public endpoint.
        return json({ ok: true, webhook_configured: true, bale_ok: result.ok !== false });
      }
      if (request.method === "GET" && url.pathname === "/debug") {
        const info = await bale(env, "getWebhookInfo");
        const counts = await env.DB.prepare("SELECT (SELECT COUNT(*) FROM dey_people) AS people,(SELECT COUNT(*) FROM dey_stores) AS stores,(SELECT COUNT(*) FROM dey_links) AS links,(SELECT COUNT(*) FROM reports) AS reports").first();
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
      if (url.pathname.startsWith("/myplus/api/")) {
        return new Response('{"error":"server_error"}', {
          status: 500, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        });
      }
      return json({ ok: false, error: String(err?.message || err) }, 500);
    }
  },
};

