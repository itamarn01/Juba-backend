import { createClient } from "@supabase/supabase-js";
import "./style.css";

const supabase = createClient(
  import.meta.env.VITE_SUPABASE_URL,
  import.meta.env.VITE_SUPABASE_ANON_KEY
);

const PAGE_SIZE = 50;
const ONLINE_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const $ = (id) => document.getElementById(id);
const state = { page: 0, search: "", filter: "all", hasNext: false };

// --- Helpers ---------------------------------------------------------------

const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const timeAgo = (iso) => {
  if (!iso) return "-";
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (minutes < 1) return "עכשיו";
  if (minutes < 60) return `לפני ${minutes} דק'`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `לפני ${hours} שע'`;
  const days = Math.round(hours / 24);
  return `לפני ${days} ימים`;
};

const countryNames = new Intl.DisplayNames(["he"], { type: "region" });

// Country by IP; devices seen before it was recorded fall back to the
// region in the phone's settings, marked with a "?".
const formatCountry = (device) => {
  const code = device.country ?? device.region;
  if (!code) return "-";
  let name = code;
  try {
    name = countryNames.of(code.toUpperCase());
  } catch {
    // Not a valid region code; show it as is.
  }
  const flag = /^[A-Z]{2}$/i.test(code)
    ? String.fromCodePoint(...[...code.toUpperCase()].map((c) => 0x1f1a5 + c.charCodeAt(0)))
    : "";
  const fromSettings = !device.country;
  return `<span title="${escapeHtml(fromSettings ? `${code} (לפי הגדרות המכשיר)` : code)}">${flag} ${escapeHtml(name)}${fromSettings ? " ?" : ""}</span>`;
};

const formatDate = (iso) =>
  iso
    ? new Date(iso).toLocaleString("he-IL", { dateStyle: "short", timeStyle: "short" })
    : "-";

let toastTimer = null;
const showToast = (message, isError = false) => {
  const toast = $("toast");
  toast.textContent = message;
  toast.classList.toggle("error-toast", isError);
  toast.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.add("hidden"), 2500);
};

// --- Auth ------------------------------------------------------------------

const showLogin = (message = "") => {
  $("app").classList.add("hidden");
  $("login").classList.remove("hidden");
  $("login-error").textContent = message;
};

const showApp = async () => {
  const { data, error } = await supabase.from("admins").select("user_id").maybeSingle();
  if (error || !data) {
    await supabase.auth.signOut();
    showLogin("המשתמש הזה אינו מנהל. הוסף אותו לטבלת admins.");
    return;
  }
  $("login").classList.add("hidden");
  $("app").classList.remove("hidden");
  refresh();
};

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("login-error").textContent = "";
  const { error } = await supabase.auth.signInWithPassword({
    email: $("email").value.trim(),
    password: $("password").value,
  });
  if (error) {
    $("login-error").textContent = error.message;
    return;
  }
  showApp();
});

$("logout").addEventListener("click", async () => {
  await supabase.auth.signOut();
  showLogin();
});

// --- Stats -----------------------------------------------------------------

const loadStats = async () => {
  const { data, error } = await supabase.rpc("admin_stats");
  if (error) {
    showToast(error.message, true);
    return;
  }
  const tipTotals = data.tip_totals.length
    ? data.tip_totals.map((t) => `${Number(t.total).toFixed(2)} ${t.currency}`).join(" · ")
    : "0";
  const cards = [
    ["מחוברים עכשיו", data.online, "online"],
    ["פעילים היום", data.active_today],
    ["פעילים השבוע", data.active_week],
    ["חדשים השבוע", data.new_week],
    ["סה\"כ מכשירים", data.devices],
    ["בלי פרסומות", data.ads_disabled],
    ["רכישות Pro", data.pro ?? 0],
    ["Pro במתנה", data.pro_granted ?? 0],
    ["רשימות משותפות", data.shared_lists ?? 0],
    ["טיפים", data.tips],
    ["סה\"כ הכנסות", tipTotals],
  ];
  $("stats").innerHTML = cards
    .map(
      ([label, value, kind]) => `
        <div class="stat ${kind ?? ""}">
          <span class="stat-value">${escapeHtml(value)}</span>
          <span class="stat-label">${escapeHtml(label)}</span>
        </div>`
    )
    .join("");
};

// --- Devices ---------------------------------------------------------------

const loadDevices = async () => {
  let query = supabase
    .from("device_overview")
    .select("*")
    .order("last_seen_at", { ascending: false })
    .range(state.page * PAGE_SIZE, state.page * PAGE_SIZE + PAGE_SIZE);

  if (state.search) query = query.ilike("id_text", `%${state.search}%`);
  if (state.filter === "online") {
    query = query.gt("last_seen_at", new Date(Date.now() - ONLINE_MS).toISOString());
  } else if (state.filter === "today") {
    query = query.gt("last_seen_at", new Date(Date.now() - DAY_MS).toISOString());
  } else if (state.filter === "pro") {
    query = query.or("has_pro.eq.true,pro_override.eq.grant");
  } else if (state.filter === "tippers") {
    query = query.gt("tips_count", 0);
  } else if (state.filter === "adfree") {
    query = query.eq("ads_disabled", true);
  }

  const { data, error } = await query;
  if (error) {
    showToast(error.message, true);
    return;
  }
  // One extra row was requested to know whether a next page exists.
  state.hasNext = data.length > PAGE_SIZE;
  const rows = data.slice(0, PAGE_SIZE);

  $("devices-body").innerHTML = rows.length
    ? rows
        .map((device) => {
          const online = Date.now() - new Date(device.last_seen_at).getTime() < ONLINE_MS;
          return `
            <tr>
              <td class="mono">
                <span class="dot ${online ? "dot-online" : ""}" title="${online ? "מחובר" : ""}"></span>
                <button class="link copy" data-copy="${device.id}" title="${device.id}">${device.id.slice(0, 8)}</button>
              </td>
              <td title="${escapeHtml(formatDate(device.last_seen_at))}">${timeAgo(device.last_seen_at)}</td>
              <td>${formatDate(device.created_at)}</td>
              <td>${device.launches}</td>
              <td>${escapeHtml(device.app_version ?? "-")}</td>
              <td>${formatCountry(device)}</td>
              <td>${escapeHtml([device.language, device.region].filter(Boolean).join("-") || "-")}</td>
              <td>${[device.has_pro ? "⭐ Pro" : "", device.tips_count ? `☕ ${device.tips_count}` : ""].filter(Boolean).join(" ") || "-"}</td>
              <td>
                <select class="pro-select ${device.pro_override ? `pro-${device.pro_override}` : ""}" data-pro="${device.id}" title="${escapeHtml(proTitle(device))}">
                  <option value="" ${device.pro_override ? "" : "selected"}>${device.has_pro ? "⭐ קנה" : "רגיל"}</option>
                  <option value="grant" ${device.pro_override === "grant" ? "selected" : ""}>🎁 Pro במתנה</option>
                  <option value="revoke" ${device.pro_override === "revoke" ? "selected" : ""}>🚫 בלי Pro</option>
                </select>
              </td>
              <td>
                <label class="switch" title="${device.ads_disabled ? "פרסומות כבויות" : "פרסומות פעילות"}">
                  <input type="checkbox" data-ads="${device.id}" ${device.ads_disabled ? "" : "checked"} />
                  <span class="slider"></span>
                </label>
              </td>
              <td>
                <input class="note" data-note="${device.id}" value="${escapeHtml(device.note ?? "")}" placeholder="..." />
              </td>
              <td>
                <button class="danger" data-delete="${device.id}" title="מחיקת המידע של המכשיר (בקשת מחיקה)">מחיקה</button>
              </td>
            </tr>`;
        })
        .join("")
    : `<tr><td colspan="12" class="empty">אין מכשירים</td></tr>`;

  $("page-label").textContent = `עמוד ${state.page + 1}`;
  $("prev").disabled = state.page === 0;
  $("next").disabled = !state.hasNext;
};

const proTitle = (device) =>
  device.pro_override === "grant"
    ? "קיבל Pro בלי תשלום"
    : device.pro_override === "revoke"
      ? "רואה את הגרסה החינמית גם אם קנה"
      : device.has_pro
        ? "קנה Pro ב-Google Play"
        : "לפי רכישה ב-Google Play";

const updateDevice = async (id, values, successMessage) => {
  const { error } = await supabase.from("devices").update(values).eq("id", id);
  if (error) {
    showToast(error.message, true);
    return false;
  }
  showToast(successMessage);
  return true;
};

$("devices-body").addEventListener("change", async (event) => {
  const target = event.target;
  if (target.dataset.ads) {
    const adsDisabled = !target.checked;
    const saved = await updateDevice(
      target.dataset.ads,
      { ads_disabled: adsDisabled },
      adsDisabled ? "הפרסומות כובו למכשיר הזה" : "הפרסומות הופעלו למכשיר הזה"
    );
    if (saved) loadStats();
    else target.checked = !target.checked;
  } else if (target.dataset.pro) {
    const override = target.value || null;
    const saved = await updateDevice(
      target.dataset.pro,
      { pro_override: override },
      override === "grant"
        ? "המכשיר קיבל Pro. זה יופיע באפליקציה תוך 2 דקות, או בפתיחה הבאה"
        : override === "revoke"
          ? "המכשיר יראה את הגרסה החינמית"
          : "Pro חזר לפי הרכישה ב-Google Play"
    );
    if (saved) {
      loadStats();
      loadDevices();
    } else {
      loadDevices();
    }
  } else if (target.dataset.note) {
    updateDevice(target.dataset.note, { note: target.value.trim() || null }, "ההערה נשמרה");
  }
});

// For data deletion requests. Users see the first 8 characters of their
// device ID in the app's "What is JUBA" screen; search for them here.
const deleteDevice = async (id) => {
  const confirmed = confirm(
    `למחוק את המכשיר ${id.slice(0, 8)}?\n\n` +
      "המחיקה סופית. הטיפים של המכשיר יישארו לצורכי הנהלת חשבונות, בלי קישור למכשיר.\n" +
      "אם האפליקציה עדיין מותקנת אצל המשתמש, היא תירשם מחדש בפתיחה הבאה."
  );
  if (!confirmed) return;
  // RLS skips rows silently, so check that a row was actually deleted.
  const { data, error } = await supabase.from("devices").delete().eq("id", id).select("id");
  if (error || !data.length) {
    showToast(error?.message ?? "המחיקה נכשלה. הרץ ב-Supabase את supabase/schema.sql המעודכן.", true);
    return;
  }
  showToast("המכשיר נמחק");
  refresh();
};

$("devices-body").addEventListener("click", async (event) => {
  const { copy, delete: deleteId } = event.target.dataset;
  if (deleteId) {
    deleteDevice(deleteId);
    return;
  }
  if (!copy) return;
  await navigator.clipboard.writeText(copy);
  showToast("המזהה הועתק");
});

let searchTimer = null;
$("search").addEventListener("input", (event) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.search = event.target.value.trim().toLowerCase();
    state.page = 0;
    loadDevices();
  }, 300);
});

$("filter").addEventListener("change", (event) => {
  state.filter = event.target.value;
  state.page = 0;
  loadDevices();
});

$("prev").addEventListener("click", () => {
  state.page = Math.max(0, state.page - 1);
  loadDevices();
});

$("next").addEventListener("click", () => {
  state.page += 1;
  loadDevices();
});

// --- Tips ------------------------------------------------------------------

const loadTips = async () => {
  const { data, error } = await supabase
    .from("tips")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) {
    showToast(error.message, true);
    return;
  }
  $("tips-body").innerHTML = data.length
    ? data
        .map(
          (tip) => `
            <tr>
              <td>${formatDate(tip.created_at)}</td>
              <td>${escapeHtml(tip.product_id)}</td>
              <td>${escapeHtml(tip.display_price ?? [tip.price, tip.currency].filter(Boolean).join(" "))}</td>
              <td class="mono">${
                tip.device_id
                  ? `<button class="link copy" data-copy="${tip.device_id}">${tip.device_id.slice(0, 8)}</button>`
                  : "-"
              }</td>
              <td class="mono small">${escapeHtml(tip.order_id ?? "-")}</td>
            </tr>`
        )
        .join("")
    : `<tr><td colspan="5" class="empty">עדיין אין רכישות</td></tr>`;
};

$("tips-body").addEventListener("click", async (event) => {
  const id = event.target.dataset.copy;
  if (!id) return;
  await navigator.clipboard.writeText(id);
  showToast("המזהה הועתק");
});

// --- Funnel ----------------------------------------------------------------

// The app's path from opening it to buying Pro, in order.
const FUNNEL_STEPS = [
  ["app_open", "פתחו את האפליקציה"],
  ["friend_added", "הוסיפו חבר"],
  ["expense_added", "הוסיפו הוצאה"],
  ["calculate", "חישבו תוצאות"],
  ["results_shared", "שיתפו תוצאות"],
  ["pro_viewed", "ראו את מסך ה-Pro"],
  ["pro_purchase_started", "לחצו על קנייה"],
  ["pro_purchased", "קנו Pro"],
];

const EVENT_LABELS = {
  ...Object.fromEntries(FUNNEL_STEPS),
  intro_shown: "ראו את מסך ההסבר",
  draft_restored: "רשימה שוחזרה מהפעם הקודמת",
  friend_removed: "הסירו חבר",
  expense_edited: "ערכו הוצאה",
  expense_deleted: "מחקו הוצאה",
  expense_undo: "ביטלו מחיקה",
  step: "עברו שלב",
  currency_changed: "החליפו מטבע רשימה",
  expense_currency: "בחרו מטבע להוצאה (Pro)",
  interstitial_shown: "ראו פרסומת מסך מלא",
  pdf_exported: "ייצאו PDF",
  list_saved: "שמרו רשימה",
  list_loaded: "טענו רשימה",
  new_list: "התחילו רשימה חדשה",
  invite_shared: "המליצו על JUBA",
  rewarded_watched: "צפו בסרטון מתגמל",
  pro_restored: "שחזרו רכישה",
  pro_purchase_failed: "רכישה נכשלה",
  language_changed: "החליפו שפה",
  list_shared: "שיתפו רשימה לעריכה משותפת",
  shared_link_sent: "שלחו קישור לרשימה",
  shared_list_joined: "הצטרפו לרשימה משותפת",
  shared_list_left: "הפסיקו לסנכרן רשימה",
};

const PRO_REASON_LABELS = {
  header: "כפתור PRO בכותרת",
  results: "כרטיס במסך התוצאות",
  pdf: "כפתור PDF",
  currency: "בחירת מטבע",
  split: "חלוקה לפי הוצאה",
};

const percent = (part, whole) => (whole ? `${Math.round((part / whole) * 100)}%` : "-");

const loadFunnel = async () => {
  const days = Number($("funnel-days").value);
  const { data, error } = await supabase.rpc("admin_funnel", { p_days: days });
  if (error) {
    $("funnel").innerHTML = `<p class="empty">${escapeHtml(
      error.message.includes("admin_funnel")
        ? "הרץ ב-Supabase את supabase/schema.sql המעודכן כדי להפעיל את המשפך."
        : error.message
    )}</p>`;
    return;
  }
  const devicesBy = Object.fromEntries(data.events.map((e) => [e.name, e.devices]));
  const opened = devicesBy.app_open ?? 0;
  const reasons = Object.entries(data.pro_reasons)
    .sort((a, b) => b[1] - a[1])
    .map(([reason, n]) => `${PRO_REASON_LABELS[reason] ?? reason}: ${n}`)
    .join(" · ");

  $("funnel-summary").innerHTML = [
    ["פתחו את האפליקציה", opened],
    ["חזרו ביום נוסף", `${data.returning} (${percent(data.returning, opened)})`],
    ["חישבו תוצאות", `${devicesBy.calculate ?? 0} (${percent(devicesBy.calculate ?? 0, opened)})`],
    ["קנו Pro", `${devicesBy.pro_purchased ?? 0} (${percent(devicesBy.pro_purchased ?? 0, opened)})`],
  ]
    .map(
      ([label, value]) => `
        <div class="stat">
          <span class="stat-value">${escapeHtml(value)}</span>
          <span class="stat-label">${escapeHtml(label)}</span>
        </div>`
    )
    .join("");

  let previous = null;
  $("funnel").innerHTML =
    FUNNEL_STEPS.map(([name, label]) => {
      const devices = devicesBy[name] ?? 0;
      // Some steps can be reached without the one before (the Pro screen opens
      // from the header too), so a share over 100% isn't shown.
      const fromPrevious =
        previous === null || devices > previous
          ? ""
          : ` · ${percent(devices, previous)} מהשלב הקודם`;
      previous = devices;
      const width = opened ? Math.max(1, Math.round((devices / opened) * 100)) : 0;
      return `
        <div class="funnel-row">
          <div class="funnel-label">${escapeHtml(label)}</div>
          <div class="funnel-track"><div class="funnel-bar" style="width:${width}%"></div></div>
          <div class="funnel-value">${devices} <span class="muted-note">${percent(devices, opened)}${fromPrevious}</span></div>
        </div>`;
    }).join("") +
    (reasons ? `<p class="muted-note funnel-reasons">מאיפה הגיעו למסך ה-Pro: ${escapeHtml(reasons)}</p>` : "");

  $("events-body").innerHTML = data.events.length
    ? data.events
        .map(
          (event) => `
            <tr>
              <td>${escapeHtml(EVENT_LABELS[event.name] ?? event.name)} <span class="mono small">${escapeHtml(event.name)}</span></td>
              <td>${event.devices}</td>
              <td>${event.count}</td>
            </tr>`
        )
        .join("")
    : `<tr><td colspan="3" class="empty">עדיין אין אירועים. הם מגיעים מגרסה 1.3.0 ומעלה.</td></tr>`;
};

$("funnel-days").addEventListener("change", loadFunnel);

// --- Tabs & refresh --------------------------------------------------------

document.querySelectorAll(".tabs button").forEach((button) => {
  button.addEventListener("click", () => {
    document.querySelectorAll(".tabs button").forEach((b) => b.classList.remove("active"));
    button.classList.add("active");
    const tab = button.dataset.tab;
    $("devices-tab").classList.toggle("hidden", tab !== "devices");
    $("tips-tab").classList.toggle("hidden", tab !== "tips");
    $("funnel-tab").classList.toggle("hidden", tab !== "funnel");
  });
});

const refresh = () => {
  loadStats();
  loadDevices();
  loadTips();
  loadFunnel();
};

$("refresh").addEventListener("click", refresh);

// Keep "online now" fresh while the panel is open, but not while a note is
// being typed (the refresh would redraw the table under the cursor).
setInterval(() => {
  const editing = document.activeElement?.classList.contains("note");
  if (!document.hidden && !editing && !$("app").classList.contains("hidden")) refresh();
}, 60000);

// --- Start -----------------------------------------------------------------

const { data: sessionData } = await supabase.auth.getSession();
if (sessionData.session) showApp();
else showLogin();
