const byId = id => document.getElementById(id);
const notice = byId("notice");
const roles = { seller: "عملکرد ماه من", supervisor: "عملکرد ماه تیم", manager: "عملکرد ماه شبکه", uploader: "کارشناس بارگذاری فروش" };
const errors = {
  unauthenticated: "لطفاً دوباره وارد شوید.",
  invalid_code: "کد ورود معتبر نیست.",
  invalid_activation: "این کد فعال‌سازی نامعتبر، استفاده‌شده یا منقضی است. از مدیر کد تازه بگیرید.",
  activation_account_unavailable: "این حساب در فهرست فعلی کاربران موجود نیست.",
  forbidden: "دسترسی این حساب به این بخش مجاز نیست.",
  invalid_file: "فایل فروش معتبر با پسوند XLSB انتخاب کنید.",
  file_too_large: "حجم فایل باید حداکثر ۲۰ مگابایت باشد.",
  uploads_unavailable: "بارگذاری فایل در این محیط فعال نیست.",
  wallet_identity_review: "هویت حساب نیاز به بررسی مدیر دارد. هدیه جدید ثبت نشد.",
  wallet_unavailable: "کیف پول فعلاً در دسترس نیست. دوباره تلاش کنید.",
  invalid_category_reference: "ساختار فایل مرجع دسته‌بندی معتبر نیست.",
};
const statusLabels = {
  pending: "در صف", processing: "در حال پردازش", done: "پردازش‌شده",
  error: "خطا", superseded: "جایگزین‌شده",
};
const format = new Intl.NumberFormat("fa-IR");
let confirmation;
let reportPoll;
let coachRequest = 0;
let accountRole;
let activityRows = [];
let walletEpoch = 0;

function logoutView() {
  clearTimeout(reportPoll);
  coachRequest++;
  walletEpoch++;
  accountRole = undefined;
  byId("wallet-section").hidden = true;
  byId("wallet-welcome").hidden = true;
  byId("wallet-panel").hidden = true;
  byId("wallet-data").hidden = true;
  for (const id of ["wallet-status", "wallet-total", "wallet-gift", "wallet-promotion", "welcome-admin-result"]) byId(id).textContent = "";
  byId("welcome-admin").open = false;
  byId("manager").hidden = true;
  byId("sales-upload").hidden = true;
  byId("account").hidden = true;
  byId("logout").hidden = true;
  byId("login").hidden = false;
  byId("personal").replaceChildren();
  byId("performance-date").textContent = "";
  byId("performance-date").hidden = true;
  byId("coach-answer").textContent = "";
  byId("coach-answer").hidden = true;
  byId("reports").replaceChildren();
  byId("pending").textContent = "";
  byId("report").textContent = "";
  byId("report").hidden = true;
  byId("supervisor-result").textContent = "";
  byId("supervisor-result").hidden = true;
  byId("confirm-supervisor").hidden = true;
  byId("activity").open = false;
  byId("activity-result").textContent = "";
  byId("activity-store").replaceChildren(new Option("کل شبکه", ""));
  activityRows = [];
  byId("user-access").open = false;
  byId("access-user").replaceChildren(new Option("انتخاب کاربر", ""));
  clearIssuedCode();
  confirmation = null;
}

async function api(endpoint, options) {
  let response, result;
  try {
    response = await fetch("./api/" + endpoint, { cache: "no-store", ...options });
    result = await response.json();
  } catch (error) {
    const failure = new Error("ارتباط با مای‌پلاس برقرار نشد. اگر صفحه را در بله باز کرده‌اید، لینک را مستقیم در Safari یا Chrome باز کنید.");
    failure.name = "MyPlusConnectionError";
    throw failure;
  }
  if (!response.ok) {
    if (result.error === "unauthenticated" || (endpoint === "me" && result.error === "forbidden")) logoutView();
    throw new Error(errors[result.error] || "درخواست انجام نشد. دوباره تلاش کنید.");
  }
  return result;
}

const post = (endpoint, data) => api(endpoint, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(data ?? {}),
});

async function loadReports() {
  clearTimeout(reportPoll);
  const { reports, pending } = await api("reports");
  if (byId("sales-upload").hidden) return;
  byId("pending").textContent = "فایل‌های در صف: " + format.format(pending);
  byId("reports").replaceChildren(...reports.map(report => {
    const item = document.createElement("li");
    item.textContent = "#" + format.format(report.id) + " · " + report.file_name +
      " · " + (statusLabels[report.status] || "نامشخص") +
      (report.matched_sellers == null ? "" : " · " + format.format(report.matched_sellers) + " فروشنده") +
      (report.error ? " · " + report.error : "");
    return item;
  }));
  if (pending > 0 || reports.some(report => report.status === "processing")) {
    clearTimeout(reportPoll);
    reportPoll = setTimeout(() => { loadReports().catch(() => {}); }, 8000);
  }
}

async function loadAccount() {
  const { role, report, reportDay, uploads } = await api("me");
  accountRole = role;
  byId("check-activation").hidden = true;
  byId("login").hidden = true;
  byId("account").hidden = false;
  byId("logout").hidden = false;
  byId("title").textContent = roles[role];
  const canAccessUploads = role === "manager" || role === "uploader";
  byId("manager").hidden = role !== "manager";
  byId("process").hidden = role !== "manager";
  byId("sections").hidden = role === "uploader";
  const hasCoach = role === "seller" || role === "supervisor";
  for (const id of ["performance-tab", "coach-tab"]) byId(id).hidden = !hasCoach;
  for (const id of ["performance-label", "coach-label", "coach-soon"]) byId(id).hidden = hasCoach;
  byId("seller-questions").hidden = role !== "seller";
  byId("supervisor-questions").hidden = role !== "supervisor";
  byId("performance-date").textContent = Number.isInteger(reportDay) && reportDay >= 1 && reportDay <= 30
    ? "تا " + format.format(reportDay) + " دی" : "";
  byId("wallet-section").hidden = !hasCoach;
  if (hasCoach) void loadWallet();
  selectAccountSection("performance");
  byId("sales-upload").hidden = !canAccessUploads;
  if (canAccessUploads) {
    byId("personal").replaceChildren();
    byId("upload-form").hidden = !uploads;
    return role === "manager" ? Promise.all([loadReports(), loadCategoryReference()]) : loadReports();
  }
  const personal = byId("personal");
  const totals = role === "seller"
    ? report.split("\n").map(line => line.match(/(تارگت شخصی|فروش تاکنون):\s*(.+)$/u))
    : [];
  if (totals.length === 2 && totals.every(Boolean)) {
    const metrics = document.createElement("dl");
    metrics.className = "metrics";
    for (const [, title, value] of totals) {
      const card = document.createElement("div");
      if (title === "فروش تاکنون") card.className = "sales";
      const label = document.createElement("dt");
      label.textContent = title;
      const amount = document.createElement("dd");
      amount.textContent = value;
      card.append(label, amount);
      metrics.append(card);
    }
    personal.replaceChildren(metrics);
    return;
  }
  const details = document.createElement("pre");
  details.textContent = report;
  personal.replaceChildren(details);
}

function action(element, event, work) {
  element.addEventListener(event, async e => {
    e.preventDefault();
    const button = event === "submit" ? e.submitter || element.querySelector("button") : element;
    button.disabled = true;
    notice.textContent = "";
    try { await work(); }
    catch (error) { notice.textContent = error.message; }
    finally { button.disabled = false; }
  });
}

function selectAccountSection(section) {
  const titles = { performance: roles[accountRole], coach: "مربی من", wallet: "کیف پول من" };
  byId("title").textContent = titles[section];
  const date = byId("performance-date");
  date.hidden = section !== "performance" || !date.textContent;
  for (const [name, panel] of [["performance", "personal"], ["coach", "coach-panel"], ["wallet", "wallet-panel"]]) {
    const selected = name === section;
    byId(panel).hidden = !selected;
    const nav = byId(name + "-section");
    if (selected) nav.setAttribute("aria-current", "page");
    else nav.removeAttribute("aria-current");
  }
}

const coachFormat = new Intl.NumberFormat("fa-IR", { maximumFractionDigits: 1 });
const coachMoney = value => coachFormat.format(value) + " میلیون تومان";
const coachRank = rank => coachFormat.format(rank[0]) + " از " + coachFormat.format(rank[1]) + " نفر";

function dailyFocus({ orders, basket, sales, target, day }) {
  const orderRank = orders?.branch;
  const basketRank = basket?.branch;
  if (orders?.value >= 3 && orderRank?.[1] >= 5 && basketRank?.[1] >= 5) {
    const top = ([rank, count]) => rank <= Math.ceil(count / 3);
    const bottom = ([rank, count]) => rank > Math.ceil(2 * count / 3);
    const ranks = "در شعبه، رتبه تعداد فاکتورت " + coachRank(orderRank) +
      " و رتبه میانگین سبدت " + coachRank(basketRank) + " است.";
    if (top(orderRank) && bottom(basketRank)) return [
      ranks,
      "امروز روی کامل‌تر کردن سبد تمرکز کن. وقتی مشتری کالای اصلی‌اش را انتخاب کرد، یک کالای مکمل متناسب با نیازش پیشنهاد بده.",
    ];
    if (top(basketRank) && bottom(orderRank)) return [
      ranks,
      "امروز روی بیشتر کردن تعداد خریدها تمرکز کن. با هر مشتری از نیازش شروع کن و بعد دو گزینه روشن متناسب با بودجه‌اش نشان بده.",
    ];
  }
  const actual = sales?.value;
  const expected = target * day / 30;
  if (day >= 5 && day < 30 && target > 0 && Number.isFinite(actual) && actual < expected * .9) {
    return [
      coachMoney(expected - actual) + " از مسیر خطی تارگت تا روز گزارش عقب هستی.",
      "با فروش فعلی، برای رسیدن به تارگت به میانگین " + coachMoney((target - actual) / (30 - day)) +
        " فروش در هر روز باقی‌مانده نیاز داری. در شروع شیفت این عدد را مرور کن و پیگیری خریدهای نیمه‌تمام را در اولویت بگذار.",
    ];
  }
  return ["در این گزارش هنوز نشانه روشنی برای اولویت دادن به تعداد فاکتور، اندازه سبد یا جبران فاصله تا تارگت دیده نمی‌شود."];
}

function coachAnswer(data, question) {
  if (!data.available) return "هنوز گزارش تحلیل فروش برای حساب شما آماده نیست.";
  const date = "تا " + coachFormat.format(data.day) + " دی، بر اساس آخرین گزارش";
  if (question === "focus") return [date, ...dailyFocus(data)].join("\n");
  if (question === "groups") {
    const { strong, improve } = data.groups;
    const groupLabel = group => group.path?.join(" ← ") || group.name;
    const lines = [
      strong && "جایگاه بهتر: " + groupLabel(strong) + "، با " + coachMoney(strong.value) + " فروش و رتبه " + coachRank(strong.network) + " در شبکه.",
      improve && "جای بهبود: " + groupLabel(improve) + "، با " + coachMoney(improve.value) + " فروش و رتبه " + coachRank(improve.network) + " در شبکه.",
    ].filter(Boolean);
    return [date, ...lines, ...(lines.length ? [] : ["داده کافی برای مقایسه گروه‌های کالا وجود ندارد."])].join("\n");
  }
  const metric = data[question];
  if (metric.value == null) return date + "\nداده فاکتور برای محاسبه این شاخص کافی نیست.";
  const labels = {
    basket: "میانگین سبد غیربرقی تو " + coachMoney(metric.value) + " است.",
    orders: "تا این تاریخ " + coachFormat.format(metric.value) + " فاکتور غیربرقی داشته‌ای.",
    sales: coachMoney(metric.value) + " فروش خالص غیربرقی داشته‌ای.",
  };
  const lines = [date, labels[question]];
  const previous = data.previous?.[question];
  if (previous != null) {
    const difference = metric.value - previous;
    if (question === "orders") {
      lines.push(difference === 0 ? "تعداد فاکتور با همین روز ماه قبل برابر است." :
        coachFormat.format(Math.abs(difference)) + " فاکتور " + (difference > 0 ? "بیشتر" : "کمتر") + " از همین روز ماه قبل.");
    } else if (previous > 0) {
      const percent = 100 * difference / previous;
      lines.push(Math.abs(percent) < .05 ? "با همین روز ماه قبل تقریباً برابر است." :
        coachFormat.format(Math.abs(percent)) + "٪ " + (percent > 0 ? "رشد" : "افت") + " نسبت به همین روز ماه قبل.");
    } else {
      lines.push("مبلغ همین بازه در ماه قبل: " + coachMoney(previous) + ".");
    }
  } else {
    lines.push("داده هم‌دوره ماه قبل برای مقایسه در دسترس نیست.");
  }
  if (metric.branch) lines.push("رتبه در " + data.store + ": " + coachRank(metric.branch) + ".");
  if (metric.network) lines.push("رتبه در شبکه: " + coachRank(metric.network) + ".");
  return lines.join("\n");
}

function supervisorAnswer(data, question) {
  if (!data.available) return "هنوز گزارشی برای فروشگاه شما ثبت نشده است.";
  const { day, store, sales, record, bonus, network, team } = data;
  const period = day >= 1 && day <= 30 ? " تا " + format.format(day) + " دی" : "";
  const lines = [store + period];
  const hasRecord = record >= 0;
  if (question === "store-sales") {
    lines.push("فروش غیربرقی شعبه: " + coachMoney(sales));
    if (hasRecord) {
      lines.push("رکورد ماهانه پاییز: " + coachMoney(record));
      if (sales < record) lines.push("فاصله تا رکورد: " + coachMoney(record - sales));
      else if (sales > record) lines.push("فروش مازاد بر رکورد: " + coachMoney(sales - record));
      else lines.push("فروش شعبه به رکورد پاییز رسیده است.");
    } else lines.push("رکورد پاییز شعبه هنوز تعیین نشده است.");
  } else if (question === "store-rank") {
    lines.push(network
      ? "رتبه فروش شعبه در شبکه: " + format.format(network.rank) + " از " + format.format(network.count) + " شعبه دارای گزارش هم‌دوره"
      : "برای محاسبه رتبه، گزارش هم‌دوره شعب کافی نیست.");
  } else if (question === "team-sales") {
    if (!team.length) lines.push("در این بازه فروشنده‌ای با رکورد هم‌دوره برای شعبه ثبت نشده است.");
    for (const person of team) lines.push(person.name + " · " + coachMoney(person.sales));
  } else if (question === "store-bonus") {
    lines.push(hasRecord ? "پاداش محاسبه‌شده تا این گزارش: " + coachMoney(bonus)
      : "محاسبه پاداش پس از تعیین رکورد پاییز شعبه انجام می‌شود.");
    if (hasRecord && sales <= record) lines.push("پاداش از فروش مازاد بر رکورد پاییز محاسبه می‌شود.");
  } else {
    const next = team.filter(person => person.target > 0 && person.sales > 0 && person.sales < person.target)
      .sort((a, b) => (a.target - a.sales) - (b.target - b.sales))[0];
    if (day === 30) lines.push("این گزارش مربوط به پایان دی است. با تیم مرور کنید کدام فروشندگان به هدف خود رسیدند و چه کاری به آن‌ها کمک کرد.");
    else if (next) {
      lines.push(next.name + " در میان فروشندگان دارای فروش زیر هدف، کمترین فاصله را تا هدف شخصی دارد (" +
        coachMoney(next.target - next.sales) + ").");
      lines.push("امروز با او خریدهای ناتمام غیربرقی را مرور کنید و برای پیگیری هر خرید یک اقدام مشخص تعیین کنید.");
    } else lines.push("در جلسه کوتاه تیم، خریدهای ناتمام غیربرقی را مرور کنید و برای پیگیری هر خرید یک نفر تعیین کنید.");
  }
  return lines.join("\n");
}

for (const section of ["performance", "coach", "wallet"]) {
  byId(section + "-tab").addEventListener("click", () => {
    selectAccountSection(section);
    if (section === "wallet") void loadWallet();
  });
}

const walletMoney = value => format.format(value) + " تومان";
async function loadWallet() {
  if (!["seller", "supervisor"].includes(accountRole)) return;
  const epoch = ++walletEpoch;
  byId("wallet-status").textContent = "در حال دریافت کیف پول…";
  try {
    const data = await post("wallet");
    if (epoch !== walletEpoch) return;
    byId("wallet-total").textContent = walletMoney(data.total);
    byId("wallet-gift").textContent = walletMoney(data.welcome);
    byId("wallet-promotion").textContent = data.promotion === null ? "در انتظار گزارش" : walletMoney(data.promotion);
    byId("wallet-month").firstChild.textContent = "🏆 پاداش پروموشن " + data.month + " ";
    byId("wallet-promotion-date").textContent = Number.isInteger(data.reportDay) && data.reportDay > 0
      ? "تا " + format.format(data.reportDay) + " دی · غیرقطعی" : "تا آخرین گزارش · غیرقطعی";
    byId("wallet-status").textContent = "";
    byId("wallet-data").hidden = false;
    byId("wallet-welcome").hidden = !data.showWelcome;
  } catch (error) {
    if (epoch === walletEpoch) {
      byId("wallet-data").hidden = true;
      byId("wallet-status").textContent = error.message;
    }
  }
}

action(byId("wallet-refresh"), "click", loadWallet);
action(byId("welcome-open-wallet"), "click", async () => {
  selectAccountSection("wallet");
  await post("wallet-acknowledge");
  // Invalidate any in-flight wallet request that could redisplay the announcement.
  walletEpoch++;
  byId("wallet-welcome").hidden = true;
  await loadWallet();
});

async function loadWelcomeAdmin() {
  const panel = byId("welcome-admin-result");
  panel.textContent = "در حال دریافت…";
  try {
    const { count, total, recipients } = await api("wallet-summary");
    if (accountRole !== "manager") return;
    panel.textContent = [
      "تعداد دریافت‌کنندگان: " + format.format(count),
      "مجموع تعهد ثبت‌شده: " + walletMoney(total),
      "",
      ...recipients.map(row => row.name + " · " + row.store + " · " +
        (row.role === "seller" ? "فروشنده" : "سوپروایزر") + " · " + walletMoney(row.amount)),
    ].join("\n");
  } catch (error) {
    if (accountRole === "manager") panel.textContent = error.message;
  }
}
byId("welcome-admin").addEventListener("toggle", event => {
  if (event.currentTarget.open) void loadWelcomeAdmin();
});
action(byId("welcome-admin-refresh"), "click", loadWelcomeAdmin);
for (const button of document.querySelectorAll("[data-coach]")) {
  action(button, "click", async () => {
    const request = ++coachRequest;
    const answer = byId("coach-answer");
    answer.textContent = "در حال خواندن آخرین گزارش…";
    answer.hidden = false;
    try {
      const data = await api("coach");
      if (request === coachRequest) {
        const renderAnswer = accountRole === "supervisor" ? supervisorAnswer : coachAnswer;
        answer.textContent = renderAnswer(data, button.dataset.coach);
      }
    } catch (error) {
      if (request === coachRequest) answer.textContent = error.message;
    }
  });
}

function showReport(id, report) {
  byId(id).textContent = report;
  byId(id).hidden = false;
}

action(byId("activate-form"), "submit", async () => {
  try {
    await post("activate", { code: byId("activation-code").value });
  } catch (error) {
    if (error.name === "MyPlusConnectionError") byId("check-activation").hidden = false;
    throw error;
  }
  byId("activate-form").reset();
  try {
    await loadAccount();
  } catch (error) {
    if (error.name !== "MyPlusConnectionError") throw error;
    byId("check-activation").hidden = false;
    throw new Error("کد پذیرفته شد. برای باز کردن حساب، «بررسی وضعیت ورود» را بزنید.");
  }
});
action(byId("check-activation"), "click", loadAccount);
action(byId("logout"), "click", async () => { await post("logout"); logoutView(); });
for (const button of document.querySelectorAll("[data-report]")) {
  action(button, "click", async () => showReport("report", (await api(button.dataset.report)).report));
}
action(byId("branch-form"), "submit", async () => {
  showReport("report", (await api("branch?name=" + encodeURIComponent(byId("branch").value.trim()))).report);
});
action(byId("upload-form"), "submit", async () => {
  const file = byId("file").files[0];
  if (!file) return;
  if (file.size > 20 * 1024 * 1024) throw new Error(errors.file_too_large);
  notice.textContent = "در حال بارگذاری فایل…";
  const receipt = await api("reports?filename=" + encodeURIComponent(file.name), { method: "POST", body: file });
  byId("upload-form").reset();
  const receiptMessage = receipt.duplicate ? "این فایل قبلاً دریافت شده." : "فایل دریافت شد.";
  notice.textContent = receiptMessage + (receipt.id ? " گزارش " + format.format(receipt.id) : "");
  await loadReports();
});
action(byId("refresh-reports"), "click", loadReports);
action(byId("process"), "click", async () => {
  const result = await post("process");
  notice.textContent = result.ok ? "درخواست پردازش ثبت شد." :
    result.reason === "empty" ? "فایلی در صف نیست." :
    result.reason === "category_reference_missing" ? "ابتدا مرجع دسته‌بندی چهارسطحی را ثبت کنید." :
    "درخواست فوری ارسال نشد. فایل در صف محفوظ است.";
  await loadReports();
});

function showCategoryReference(reference) {
  const status = byId("category-reference-status");
  status.textContent = reference ? reference.source + " · " + format.format(reference.codes) + " کد کالا" +
    (reference.unclassified ? " · " + format.format(reference.unclassified) + " کد بدون دسته‌بندی" : "") :
    "برای شروع پردازش فایل‌های فروش، ابتدا مرجع دسته‌بندی را ثبت کنید.";
}

async function loadCategoryReference() {
  const { reference } = await api("category-reference");
  if (!byId("manager").hidden) showCategoryReference(reference);
}

action(byId("category-reference-form"), "submit", async () => {
  const file = byId("category-reference-file").files[0];
  if (!file) return;
  const { reference } = await api("category-reference", { method: "POST", body: file });
  byId("category-reference-form").reset();
  showCategoryReference(reference);
  notice.textContent = "مرجع دسته‌بندی ثبت شد.";
  await loadReports();
});
action(byId("supervisor-form"), "submit", async () => {
  confirmation = null;
  byId("confirm-supervisor").hidden = true;
  const command = "جایگزینی سرپرست " + byId("supervisor-branch").value.trim() + " | " + byId("seller").value.trim();
  const { report } = await post("replace-supervisor", { command });
  confirmation = report.match(/تایید جایگزینی [a-f0-9]{12}$/u)?.[0];
  byId("confirm-supervisor").hidden = !confirmation;
  showReport("supervisor-result", report.replace(/\nتایید جایگزینی [a-f0-9]{12}$/u, ""));
});
action(byId("confirm-supervisor"), "click", async () => {
  if (!confirmation) return;
  const { report } = await post("replace-supervisor", { command: confirmation });
  confirmation = null;
  byId("confirm-supervisor").hidden = true;
  showReport("supervisor-result", report);
});

function clearIssuedCode() {
  byId("issued-code").value = "";
  byId("activation-result").hidden = true;
}

function renderActivity() {
  const store = byId("activity-store").value;
  const metrics = [
    ["eligible", "حساب‌های ثبت‌شده"],
    ["activated", "حساب‌های فعال‌شده"],
    ["today", "کاربران فعال امروز"],
    ["weekly", "کاربران فعال ۷ روز اخیر"],
    ["repeat_users", "کاربران فعال در دست‌کم دو روز این هفته"],
    ["coach", "کاربران «مربی من» در ۷ روز اخیر"],
  ];
  const blocks = [["seller", "فروشندگان"], ["supervisor", "سوپروایزرها"]].map(([role, label]) => {
    const rows = activityRows.filter(row => row.role === role && (!store || row.store === store));
    return [label, ...metrics.map(([key, title]) =>
      title + " · " + format.format(rows.reduce((sum, row) => sum + row[key], 0))
    )].join("\n");
  });
  byId("activity-result").textContent = blocks.join("\n\n");
}

async function loadActivity() {
  const result = byId("activity-result");
  result.textContent = "در حال خواندن آمار…";
  try {
    const { rows } = await api("activity");
    if (accountRole !== "manager") return;
    activityRows = rows;
    const select = byId("activity-store");
    const selection = select.value;
    const stores = [...new Set(rows.map(row => row.store).filter(Boolean))].sort((a, b) => a.localeCompare(b, "fa"));
    select.replaceChildren(new Option("کل شبکه", ""), ...stores.map(store => new Option(store, store)));
    select.value = stores.includes(selection) ? selection : "";
    renderActivity();
  } catch (error) {
    if (accountRole === "manager") result.textContent = error.message;
  }
}

byId("activity").addEventListener("toggle", event => {
  if (event.currentTarget.open) loadActivity();
});
byId("activity-store").addEventListener("change", renderActivity);
action(byId("activity-refresh"), "click", loadActivity);

byId("user-access").addEventListener("toggle", async event => {
  if (!event.currentTarget.open) {
    clearIssuedCode();
    return;
  }
  const select = byId("access-user");
  const previous = select.value;
  select.disabled = true;
  try {
    const { sellers, supervisors, uploaders = [] } = await api("activation-sellers");
    const groups = [
      ["فروشندگان", "seller", sellers, "seller_name", "seller_key"],
      ["سوپروایزرها", "supervisor", supervisors, "display_name", "user_id"],
      ["کارشناسان", "uploader", uploaders, "name", "key"],
    ];
    select.replaceChildren(new Option("انتخاب کاربر", ""), ...groups.map(([label, role, users, name, key]) => {
      const group = document.createElement("optgroup");
      group.label = label;
      for (const user of users) {
        const text = (user[name] || label) + (user.store ? " · " + user.store : "");
        group.append(new Option(text, JSON.stringify({ role, key: user[key] })));
      }
      return group;
    }));
    select.value = previous;
    if (!select.value) select.selectedIndex = 0;
  } catch (error) {
    notice.textContent = error.message;
  } finally { select.disabled = false; }
});
byId("access-user").addEventListener("change", clearIssuedCode);

action(byId("user-access-form"), "submit", async () => {
  const select = byId("access-user");
  if (select.disabled || !select.value) return;
  const selection = select.value;
  clearIssuedCode();
  const { code } = await post("activation-issue", JSON.parse(selection));
  if (!byId("user-access").open || select.value !== selection) return;
  byId("issued-code").value = code;
  byId("activation-result").hidden = false;
});
action(byId("revoke-access"), "click", async () => {
  const select = byId("access-user");
  if (select.disabled || !select.value) {
    notice.textContent = "کاربر را انتخاب کنید.";
    return;
  }
  const label = select.selectedOptions[0].textContent;
  if (!window.confirm("لینک و ورودهای فعال‌شده از پنل برای «" + label + "» لغو شود؟")) return;
  clearIssuedCode();
  await post("activation-revoke", JSON.parse(select.value));
  notice.textContent = "دسترسی فعال‌شده از پنل لغو شد.";
});
action(byId("copy-activation"), "click", async () => {
  const code = byId("issued-code");
  if (!code.value) return;
  try {
    await navigator.clipboard.writeText(code.value);
    notice.textContent = "کد کپی شد.";
  } catch {
    code.focus();
    code.select();
    notice.textContent = "کد انتخاب شد. آن را کپی کنید.";
  }
});

const activationCode = new URLSearchParams(location.hash.slice(1)).get("activate");
if (activationCode) {
  history.replaceState(null, "", location.pathname + location.search);
  logoutView();
  byId("activation-code").value = activationCode;
  byId("activation-code").focus();
} else {
  if (new URLSearchParams(location.search).get("staff") === "1") {
    byId("login-title").textContent = "ورود مدیر";
    byId("login-purpose").textContent = "مدیریت دسترسی و گزارش فروش";
    byId("login-gift").hidden = true;
    byId("login-story").hidden = true;
    byId("activate-panel").hidden = true;
    const template = byId("staff-login-template");
    template.replaceWith(template.content.cloneNode(true));
    action(byId("staff-login-form"), "submit", async () => {
      await post("staff-login", { code: byId("staff-code").value });
      byId("staff-login-form").reset();
      await loadAccount();
    });
  }
  loadAccount().catch(error => {
    if (byId("login").hidden) {
      logoutView();
      notice.textContent = error.message;
      if (error.name === "MyPlusConnectionError") byId("check-activation").hidden = false;
    }
  });
}

const installed = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone;
byId("install").hidden = Boolean(installed);

let installPrompt;
window.addEventListener("beforeinstallprompt", event => {
  event.preventDefault();
  installPrompt = event;
  byId("install-native").hidden = false;
});
window.addEventListener("appinstalled", () => { byId("install").hidden = true; });
action(byId("install-native"), "click", async () => {
  if (!installPrompt) return;
  await installPrompt.prompt();
  const outcome = await installPrompt.userChoice;
  installPrompt = undefined;
  byId("install-native").hidden = true;
  if (outcome.outcome === "accepted") byId("install").hidden = true;
});
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}
