// The public page of a shared list (/l/:token). Anyone with the link sees the
// list and who owes whom, and can add friends and expenses, without the app.
// It talks to Supabase through the same shared_list_* functions as the app.
import { createClient } from "@supabase/supabase-js";
import { sumExpenses } from "./settlement";
import { isRTL, lang, LANGUAGES, setLanguage, t } from "./listI18n";
import "./list.css";

const supabase = createClient(
  import.meta.env.VITE_SUPABASE_URL,
  import.meta.env.VITE_SUPABASE_ANON_KEY,
  { auth: { persistSession: false } }
);

const PLAY_URL = "https://play.google.com/store/apps/details?id=com.gigtunetry.JUBA";
const POLL_MS = 8000;
const token = location.pathname.match(/\/l\/([a-f0-9]{24})/i)?.[1]?.toLowerCase();
const isAndroid = /android/i.test(navigator.userAgent);

// Play link that carries the list, so the app opens it right after install.
const playLink = `${PLAY_URL}&referrer=${encodeURIComponent(
  `utm_source=juba_web&utm_medium=shared_list&juba_list=${token}`
)}`;
// Opens the app when it's installed, the Play Store otherwise (Chrome on Android).
const appLink = `intent://l/${token}#Intent;scheme=juba;package=com.gigtunetry.JUBA;S.browser_fallback_url=${encodeURIComponent(
  playLink
)};end`;

// A random id for this browser, recorded with its changes.
const actor = (() => {
  try {
    let id = localStorage.getItem("jubaWebActor");
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem("jubaWebActor", id);
    }
    return id;
  } catch {
    return null;
  }
})();

const state = { list: null, payerId: null, online: true, sending: false };

const $ = (id) => document.getElementById(id);
const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

// --- Formatting ------------------------------------------------------------

const money = (amount) => {
  const currency = state.list?.currency || "USD";
  try {
    return new Intl.NumberFormat(lang, {
      style: "currency",
      currency,
      maximumFractionDigits: Number.isInteger(amount) ? 0 : 2,
    }).format(amount);
  } catch {
    return `${amount.toFixed(Number.isInteger(amount) ? 0 : 2)} ${currency}`;
  }
};

// Same colors and initials as the app's avatars.
const AVATAR_GRADIENTS = [
  ["#BD1865", "#88209B"], ["#FF7043", "#E64A19"], ["#26A69A", "#00796B"],
  ["#42A5F5", "#3949AB"], ["#AB47BC", "#6A1B9A"], ["#66BB6A", "#2E7D32"],
  ["#FFA726", "#EF6C00"], ["#EC407A", "#AD1457"], ["#5C6BC0", "#283593"],
  ["#8D6E63", "#5D4037"],
];
const avatar = (name = "", size = 32) => {
  let hash = 0;
  for (const char of name.toLocaleLowerCase()) hash = (hash * 31 + char.codePointAt(0)) | 0;
  const [from, to] = AVATAR_GRADIENTS[Math.abs(hash) % AVATAR_GRADIENTS.length];
  const words = name.trim().split(/\s+/).filter(Boolean);
  const first = (word) => Array.from(word)[0] ?? "";
  const letters = (words.length > 1
    ? first(words[0]) + first(words[words.length - 1])
    : first(words[0] ?? "?")
  ).toLocaleUpperCase();
  return `<span class="avatar" style="width:${size}px;height:${size}px;font-size:${Math.round(
    size * (letters.length > 1 ? 0.36 : 0.44)
  )}px;background:linear-gradient(135deg,${from},${to})">${escapeHtml(letters)}</span>`;
};

// The server's list in the app's shape, for the split calculation.
const appShape = () => {
  const list = state.list;
  const friends = list.friends.map((friend) => ({
    id: friend.id,
    name: friend.name,
    shares: Number(friend.shares) || 1,
    expenses: list.expenses
      .filter((expense) => expense.payer === friend.id)
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
      .map((expense) => ({
        id: expense.id,
        amount: Number(expense.amount),
        description: expense.description,
        splitWith: expense.split ?? undefined,
      })),
  }));
  const selectedIds = list.friends.filter((friend) => friend.included).map((f) => f.id);
  return { friends, selectedIds };
};

// --- Server ----------------------------------------------------------------

const toast = (message) => {
  const element = $("toast");
  element.textContent = message;
  element.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => element.classList.remove("show"), 2600);
};

const setOnline = (online) => {
  state.online = online;
  const status = $("status");
  if (!status) return;
  status.classList.toggle("offline", !online);
  status.querySelector("span").textContent = t(online ? "live" : "offline");
};

const applyState = (list) => {
  // Only a real list state replaces what's on screen.
  if (!list || !Array.isArray(list.friends) || !Array.isArray(list.expenses)) {
    throw new Error("Unexpected shared list response");
  }
  const changed = !state.list || list.version !== state.list.version;
  state.list = list;
  if (!list.friends.some((friend) => friend.id === state.payerId)) {
    state.payerId = list.friends[0]?.id ?? null;
  }
  if (changed) renderList();
};

const send = async (changes) => {
  state.sending = true;
  try {
    const { data, error } = await supabase.rpc("shared_list_update", {
      p_token: token,
      p_actor: actor,
      p_changes: changes,
    });
    if (error) throw error;
    if (!data) {
      renderNotFound();
      return false;
    }
    setOnline(true);
    applyState(data);
    return true;
  } catch (error) {
    console.error(error);
    setOnline(false);
    if (changes.length) toast(t("errorSave"));
    return false;
  } finally {
    state.sending = false;
  }
};

const poll = () => {
  if (document.hidden || state.sending) return;
  send([]);
};

// --- Rendering -------------------------------------------------------------

const renderNotFound = () => {
  $("root").innerHTML = `
    <main class="center">
      <div class="brand big">JUBA</div>
      <h1>${escapeHtml(t("notFound"))}</h1>
      <p class="muted">${escapeHtml(t("notFoundDesc"))}</p>
      <a class="button" href="${escapeHtml(PLAY_URL)}">${escapeHtml(t("getApp"))}</a>
    </main>`;
};

// The page frame with the forms; renderList fills the parts that change, so
// polling never clears what someone is typing.
const renderFrame = () => {
  $("root").innerHTML = `
    <header class="hero">
      <div class="hero-top">
        <span class="brand">JUBA</span>
        <div class="hero-actions">
          <span id="status" class="status"><i></i><span>${escapeHtml(t("live"))}</span></span>
          <label class="lang-picker" title="Language">
            <span aria-hidden="true">🌐</span>
            <select id="lang-select" aria-label="Language">${LANGUAGES.map(
              (language) =>
                `<option value="${language.code}" ${language.code === lang ? "selected" : ""}>${escapeHtml(
                  language.name
                )}</option>`
            ).join("")}</select>
          </label>
        </div>
      </div>
      <h1 id="list-name"></h1>
      <p class="hero-sub">${escapeHtml(t("title"))}</p>
    </header>

    <section class="app-banner">
      <div>
        <strong>${escapeHtml(t("promo"))}</strong>
      </div>
      <a class="button small" href="${escapeHtml(isAndroid ? appLink : playLink)}">${escapeHtml(
        t(isAndroid ? "openInApp" : "getApp")
      )}</a>
    </section>

    <section class="card">
      <h2>${escapeHtml(t("friends"))}</h2>
      <div id="friends" class="chips"></div>
      <form id="friend-form" class="row">
        <input id="friend-name" maxlength="30" autocomplete="off" placeholder="${escapeHtml(
          t("addFriendPlaceholder")
        )}" />
        <button type="submit">${escapeHtml(t("add"))}</button>
      </form>
    </section>

    <section class="card">
      <h2>${escapeHtml(t("expenses"))}</h2>
      <form id="expense-form">
        <label class="label">${escapeHtml(t("whoPaid"))}</label>
        <div id="payers" class="chips"></div>
        <div class="row">
          <input id="amount" inputmode="decimal" maxlength="12" autocomplete="off" placeholder="${escapeHtml(
            t("amount")
          )}" />
        </div>
        <div class="row">
          <input id="description" maxlength="40" autocomplete="off" placeholder="${escapeHtml(
            t("description")
          )}" />
        </div>
        <button type="submit" class="wide">+ ${escapeHtml(t("addExpense"))}</button>
      </form>
    </section>

    <section class="card">
      <h2>${escapeHtml(t("paidSoFar"))}</h2>
      <div id="paid"></div>
    </section>

    <section class="card locked">
      <h2>${escapeHtml(t("results"))}</h2>
      <div id="locked" class="locked-body"></div>
    </section>

    <footer>
      <a href="/privacy">${escapeHtml(t("privacy"))}</a> · JUBA
    </footer>
    <div id="toast" class="toast"></div>`;

  $("lang-select").addEventListener("change", (event) => setLanguage(event.target.value));
  $("friend-form").addEventListener("submit", onAddFriend);
  $("expense-form").addEventListener("submit", onAddExpense);
  document.body.addEventListener("click", onClick);
};

const renderList = () => {
  const list = state.list;
  document.title = `${list.name || t("title")} · JUBA`;
  $("list-name").textContent = list.name || t("title");

  $("friends").innerHTML = list.friends.length
    ? list.friends
        .map(
          (friend) => `
          <span class="chip ${friend.included ? "" : "muted-chip"}">
            ${avatar(friend.name, 26)}
            <span>${escapeHtml(friend.name)}</span>
            <button type="button" class="x" data-remove-friend="${escapeHtml(
              friend.id
            )}" aria-label="×">×</button>
          </span>`
        )
        .join("")
    : `<p class="muted">${escapeHtml(t("noFriends"))}</p>`;

  $("payers").innerHTML = list.friends
    .map(
      (friend) => `
        <button type="button" class="chip pick ${
          friend.id === state.payerId ? "picked" : ""
        }" data-payer="${escapeHtml(friend.id)}">${escapeHtml(friend.name)}</button>`
    )
    .join("");
  $("expense-form").classList.toggle("disabled", list.friends.length === 0);

  renderResults();
};

// What everyone paid so far. Who owes whom is only shown in the app (a reason
// to install it): the locked card holds placeholders, never the real amounts.
const renderResults = () => {
  const { friends } = appShape();
  const names = Object.fromEntries(friends.map((friend) => [friend.id, friend.name]));
  if (friends.length === 0) {
    $("paid").innerHTML = `<p class="muted">${escapeHtml(t("noFriends"))}</p>`;
  } else {
    const total = friends.reduce((sum, friend) => sum + sumExpenses(friend), 0);
    // Each person with their expenses, in the app's order.
    $("paid").innerHTML = `
      <div class="stats">
        <div class="stat"><span>${escapeHtml(t("total"))}</span><strong>${escapeHtml(
          money(total)
        )}</strong></div>
      </div>
      ${friends
        .map(
          (friend) => `
          <div class="person">
            <div class="person-head">
              ${avatar(friend.name, 30)}
              <span class="grow person-name">${escapeHtml(friend.name)}</span>
              <strong>${escapeHtml(money(sumExpenses(friend)))}</strong>
            </div>
            ${
              friend.expenses.length
                ? `<ul class="person-expenses">${friend.expenses
                    .map(
                      (expense) => `
                    <li>
                      <span class="expense-icon" aria-hidden="true">${expense.splitWith ? "👥" : "🏷️"}</span>
                      <div class="grow">
                        <div>${escapeHtml(expense.description || t("generalExpense"))}</div>
                        ${
                          expense.splitWith
                            ? `<div class="muted small">${escapeHtml(
                                t("sharedBy", {
                                  names: expense.splitWith
                                    .map((id) => names[id])
                                    .filter(Boolean)
                                    .join(", "),
                                })
                              )}</div>`
                            : ""
                        }
                      </div>
                      <span class="expense-amount">${escapeHtml(money(expense.amount))}</span>
                      <button type="button" class="x" data-remove-expense="${escapeHtml(
                        expense.id
                      )}" aria-label="×">×</button>
                    </li>`
                    )
                    .join("")}</ul>`
                : `<p class="muted small person-empty">${escapeHtml(t("noExpenses"))}</p>`
            }
          </div>`
        )
        .join("")}`;
  }

  const rows = Math.max(1, Math.min(friends.length - 1, 4));
  $("locked").innerHTML = `
    <ul class="transfers blurred" aria-hidden="true">${Array.from({ length: rows })
      .map(
        (_, index) => `
        <li>
          ${avatar(friends[index]?.name ?? "?", 34)}
          <div class="grow"><b>••••••</b> → <b>••••••</b></div>
          <strong class="amount">•••</strong>
        </li>`
      )
      .join("")}</ul>
    <div class="lock-overlay">
      <div class="lock-icon">🔒</div>
      <strong>${escapeHtml(t("lockedTitle"))}</strong>
      <p>${escapeHtml(t("lockedDesc"))}</p>
      <a class="button" href="${escapeHtml(isAndroid ? appLink : playLink)}">${escapeHtml(
        t(isAndroid ? "seeInApp" : "getAppToSee")
      )}</a>
    </div>`;
};

// --- Actions ---------------------------------------------------------------

const parseAmount = (text) => {
  const normalized = text.trim().replace(",", ".");
  if (!/^(\d{1,9}(\.\d{0,2})?|\.\d{1,2})$/.test(normalized)) return null;
  const value = parseFloat(normalized);
  return value > 0 ? value : null;
};

async function onAddFriend(event) {
  event.preventDefault();
  const input = $("friend-name");
  const name = input.value.trim();
  if (!name) return toast(t("errorName"));
  if (state.list.friends.some((f) => f.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    return toast(t("errorNameExists"));
  }
  const position = Math.max(-1, ...state.list.friends.map((f) => f.position)) + 1;
  const id = newId();
  input.value = "";
  if (await send([{ type: "friend", id, name, shares: 1, included: true, position }])) {
    if (!state.payerId) state.payerId = id;
    renderList();
  } else {
    input.value = name;
  }
}

async function onAddExpense(event) {
  event.preventDefault();
  const amount = parseAmount($("amount").value);
  if (!state.payerId || amount === null) return toast(t("errorAmount"));
  const description = $("description").value.trim();
  const position = state.list.expenses.filter((e) => e.payer === state.payerId).length;
  const saved = await send([
    {
      type: "expense",
      id: newId(),
      payer: state.payerId,
      amount,
      description: description || null,
      split: null,
      original: null,
      position,
    },
  ]);
  if (saved) {
    $("amount").value = "";
    $("description").value = "";
  }
}

function onClick(event) {
  const target = event.target.closest("[data-payer],[data-remove-expense],[data-remove-friend]");
  if (!target) return;
  const { payer, removeExpense, removeFriend } = target.dataset;
  if (payer) {
    state.payerId = payer;
    renderList();
  } else if (removeExpense) {
    if (confirm(t("confirmDelete"))) send([{ type: "delete_expense", id: removeExpense }]);
  } else if (removeFriend) {
    const friend = state.list.friends.find((f) => f.id === removeFriend);
    if (friend && confirm(t("confirmDeleteFriend", { name: friend.name }))) {
      send([{ type: "delete_friend", id: removeFriend }]);
    }
  }
}

// --- Start -----------------------------------------------------------------

document.documentElement.lang = lang;
document.documentElement.dir = isRTL ? "rtl" : "ltr";

if (!token) {
  renderNotFound();
} else {
  $("root").innerHTML = `<main class="center"><div class="brand big">JUBA</div><p class="muted">${escapeHtml(
    t("loading")
  )}</p></main>`;
  supabase
    .rpc("shared_list_get", { p_token: token })
    .then(({ data, error }) => {
      if (error) throw error;
      if (!data) return renderNotFound();
      renderFrame();
      applyState(data);
      setInterval(poll, POLL_MS);
      document.addEventListener("visibilitychange", poll);
    })
    .catch((error) => {
      console.error(error);
      renderNotFound();
    });
}
