export { MyPlusReportStore } from "./myplus-report-store.js";
import operations from "./worker_dey.js";

const previewAccounts = [
  ["701", "f9133412d1cf09b92be02389f9c8e9ebba21458daabe239068ef6e01a16361f2"],
  ["901", "f723f77fe3f0b695fdf643065dbb31ee7d4dd3cc03c0c0740d1559e84caf5f78"],
  ["801", "bf5892a5fde9b449812467d85fd45ea323538bb2898c40a011c6d2cfec3df487"],
];

let ready;
async function seed(env) {
  const initialized = await operations.fetch(new Request("https://myplus-preview.invalid/"), env);
  if (!initialized.ok) throw new Error("Preview database initialization failed");
  const db = env.DB;
  const version = "preview-catalog";
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS aban_links(user_id TEXT PRIMARY KEY,seller_key TEXT)"),
    db.prepare("CREATE TABLE IF NOT EXISTS azar_people(seller_key TEXT PRIMARY KEY,store_key TEXT,seller_name TEXT)"),
    db.prepare("INSERT OR IGNORE INTO dey_stores VALUES('اراک','اراک',3500,4100,12,1),('ساری','ساری',2800,3200,12,1),('گرگان','گرگان',3200,3500,12,1),('کرمانشاه','کرمانشاه',2600,2950,12,1),('چالوس','چالوس',2500,2700,12,1)"),
    db.prepare("INSERT OR IGNORE INTO dey_people VALUES('a:1','اراک','اراک','فروشنده نمونه',800,920,12,1),('a:2','اراک','اراک','همکار نمونه',670,640,12,1)"),
    db.prepare("INSERT OR IGNORE INTO dey_links(user_id,seller_key) VALUES('701','a:1')"),
    db.prepare("INSERT OR IGNORE INTO supervisors(user_id,store,store_key,display_name) VALUES('901','اراک','اراک','سوپروایزر نمونه')"),
    db.prepare("INSERT OR IGNORE INTO myplus_category_reference(id,version,source,codes,unclassified,payload) VALUES(1,?,'مرجع نمونه',1,0,?)").bind(version, JSON.stringify({
      schema: 1, source: "مرجع نمونه", paths: [["خانه و آشپزخانه غیربرقی","پخت و پز","قابلمه",""]], items: [["100",0]],
    })),
    db.prepare("INSERT INTO myplus_coach_snapshot VALUES(1,1,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload WHERE json_extract(myplus_coach_snapshot.payload, '$.version') IS NULL").bind(JSON.stringify({version, people: {
      "a:1": {
        sales: { value: 920, branch: [1, 2], network: [1, 2] },
        orders: { value: 16, branch: [2, 2], network: [2, 2] },
        basket: { value: 57.5, branch: [1, 2], network: [1, 2] },
        groups: { strong: { name: "پخت و پز", value: 610, network: [1, 4] },
          improve: { name: "ظروف چینی", value: 75, network: [4, 4] } },
      },
    }})),
    db.prepare("INSERT INTO myplus_coach_history VALUES(1,12,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload WHERE json_extract(myplus_coach_history.payload, '$.version') IS NULL").bind(JSON.stringify({version, people: {
      "a:1": Array.from({ length: 12 }, () => [800, 14]),
    }})),
    ...previewAccounts.map(([id, hash]) => db.prepare(
      "INSERT OR IGNORE INTO myplus_accounts(user_id,code_hash) VALUES(?,?)"
    ).bind(id, hash)),
  ]);
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/") return Response.redirect(new URL("/myplus/", request.url), 302);
    if (!pathname.startsWith("/myplus/api/")) return new Response("Not found", { status: 404 });
    ready ??= seed(env).catch(error => {
      ready = undefined;
      throw error;
    });
    try { await ready; }
    catch {
      return Response.json({ error: "preview_unavailable" }, { status: 503 });
    }
    return operations.fetch(request, env);
  },
};
