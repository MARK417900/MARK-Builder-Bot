const express = require("express");
const TelegramBot = require("node-telegram-bot-api");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;

/* SERVER */
app.get("/", (req, res) => {
  res.send("✅ Bot Backend Running");
});

app.listen(PORT, () => {
  console.log("Server running on port " + PORT);
});

/* CONFIG */
const token = process.env.BOT_TOKEN ; // set in your host's environment variables (never hard-code it)
const ADMINS = (process.env.ADMIN_IDS || "8521844327").split(",").map(Number).filter(Boolean);
const CHANNEL = process.env.COMMUNITY_CHANNEL || "https://t.me/+pNRg_oJqSaFlZWE1"; // link shown on the "Join Community" button
// FORCE-JOIN: set COMMUNITY_CHAT_ID to @channelusername or -100xxxxxxxxxx and make the bot ADMIN there.
// For channels with "Approve new members" (join requests) the bot also needs the "Invite users" admin right.
const CHECK_CHAT = process.env.COMMUNITY_CHAT_ID || -1003345786666 || (CHANNEL.startsWith("@") ? CHANNEL : "");
const SUPPORT = process.env.SUPPORT_USERNAME || "@mark41_001";
const UPI = process.env.ADMIN_UPI_ID || "7900603854@fam";
const BUILDER_NAME = process.env.BUILDER_NAME || "MARK";

// DATA STORAGE
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "database.json"); // point to a persistent disk/volume if your host has one

const FIRST_CLAIM = 1;     // first "Claim Free Coins"
const CLAIM_MIN = 1;       // every later claim is random between MIN and MAX (with decimals/points)
const CLAIM_MAX = 2;
const BOT_COST = 5;        // MRK to create one bot
const REFER_MIN = 1;       // MRK per referral (random between MIN and MAX)
const REFER_MAX = 4;
const DEPOSIT_MIN = 10;     // Buy MRK limits (in INR)
const DEPOSIT_MAX = 10000;
const QR_FILE = path.join(__dirname, "PaymentQR.jpg"); // keep PaymentQR.jpg in the same folder as this file

// 10 INR = 2 MRK (1 INR = 0.2 MRK). Bigger deposits get a bonus (use BONUS = [] for no bonus).
const MRK_PER_INR = 0.2;
const mrk = (inr) => Math.round(inr * MRK_PER_INR * 100) / 100;
const BONUS = [{ from: 500, pct: 15 }, { from: 100, pct: 10 }, { from: 50, pct: 5 }];
function coinsFor(inr) {
  let pct = 0;
  for (const t of BONUS) {
    if (inr >= t.from) { pct = t.pct; break; }
  }
  return Math.round(inr * MRK_PER_INR * (1 + pct / 100) * 100) / 100;
}
// coloured keyboard buttons in child bots (Telegram Bot API 9.4+). Set false if you ever see button errors.
const BTN_COLORS = true;

const PLANS = {
  d: { name: "24 hours", inr: 24, icon: "⏱" },
  m: { name: "28 days", inr: 89, icon: "📅" },
  p: { name: "Permanent", inr: 199, icon: "♾" },
};
const HOST = { site: "🌐 Website", tg: "🤖 Telegram Bot" };

if (!token) {
  console.log("❌ BOT_TOKEN is missing (set it as an environment variable)");
  process.exit(1);
}

// updates we need (join requests + bot being added to channels)
const UPDATES = JSON.stringify(["message", "callback_query", "chat_join_request", "my_chat_member"]);
const pollOpts = (autoStart) => ({ polling: { autoStart: autoStart, params: { allowed_updates: UPDATES } } });

// main bot starts polling only AFTER saved data is loaded (see boot())
const bot = new TelegramBot(token, pollOpts(false));
bot.on("polling_error", (e) => console.log("Polling error:", e.message));

/* DATABASE (saved to DATA_FILE automatically, restorable from Admin panel) */
const users = {};
const bots = {};
const deletedBots = {}; // deleted child bots are archived, never lost
const orders = {};
const joinReq = {};     // pending join requests of the main community: { chatKey: { userId: {time} } }
const meta = { lastBackup: 0 }; // saved with the database
const audit = [];       // admin action log (capped)
/* runtime only (not saved) */
const state = {};
const adminCtx = {};
const running = {};
const startTime = Date.now();
let makerName = "";

/* HELPERS */
const HTML = { parse_mode: "HTML", disable_web_page_preview: true };
const isAdmin = (id) => ADMINS.includes(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const send = (id, text, extra) => bot.sendMessage(id, text, { ...HTML, ...extra });
const myBots = (uid) => Object.values(bots).filter((b) => b.ownerId === uid);
const rand2 = (a, b) => Math.round((a + Math.random() * (b - a)) * 100) / 100;
const channelUrl = () => (CHANNEL.startsWith("http") ? CHANNEL : "https://t.me/" + CHANNEL.replace("@", ""));

function ago(t) {
  const s = Math.floor((Date.now() - t) / 1000);
  if (s < 60) return "Just now";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return Math.floor(s / 86400) + "d ago";
}

function logAudit(by, action, extra) {
  audit.unshift({ time: Date.now(), by: by, action: action, extra: extra === undefined ? "" : String(extra) });
  if (audit.length > 500) audit.length = 500;
}

/* join-request tracking (works for both main bot and child bots) */
function chatKeys(chat) {
  const keys = [String(chat.id)];
  if (chat.username) keys.push("@" + chat.username.toLowerCase());
  return keys;
}
function noteRequest(store, chat, uid) {
  for (const k of chatKeys(chat)) {
    if (!store[k]) store[k] = {};
    if (!store[k][uid]) store[k][uid] = { time: Date.now() };
  }
}
function hasRequest(store, ch, uid) {
  const k = String(ch).toLowerCase();
  return !!(store && store[k] && store[k][uid]);
}
const isInside = (m) => !(m.status === "left" || m.status === "kicked" || (m.status === "restricted" && m.is_member === false));

/* ---- persistence ---- */
const TIME_KEYS = new Set([
  "time", "joined", "created", "lastClaim", "lastSeen", "firstSeen", "communityJoinedAt", "verifiedAt",
  "createdAt", "handledAt", "savedAt", "startedAt", "bannedAt", "deletedAt", "lastBackup", "blockedAt",
]);

// adds a readable "<key>ISO" date next to every timestamp (for the exported file)
function withIso(v) {
  if (Array.isArray(v)) return v.map(withIso);
  if (v && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v)) {
      o[k] = withIso(v[k]);
      if (TIME_KEYS.has(k) && typeof v[k] === "number" && v[k] > 0) o[k + "ISO"] = new Date(v[k]).toISOString();
    }
    return o;
  }
  return v;
}
function stripIso(v) {
  if (Array.isArray(v)) return v.map(stripIso);
  if (v && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v)) {
      if (k.endsWith("ISO") && TIME_KEYS.has(k.slice(0, -3))) continue;
      o[k] = stripIso(v[k]);
    }
    return o;
  }
  return v;
}

let lastSaved = "";
function flush() {
  try {
    const core = JSON.stringify({ users, bots, deletedBots, orders, joinReq, audit, meta });
    if (core === lastSaved) return;
    const out = '{"version":2,"savedAt":' + Date.now() + "," + core.slice(1);
    const tmp = DATA_FILE + ".tmp";
    fs.writeFileSync(tmp, out);
    fs.renameSync(tmp, DATA_FILE); // atomic: file is never half-written
    lastSaved = core;
  } catch (e) {
    console.log("❌ Save error:", e.message);
  }
}

// full export: EVERY detail of every user / bot / order / withdrawal with all timings
function snapshot() {
  const childUsers = Object.values(bots).reduce((s, b) => s + Object.keys(b.users || {}).length, 0);
  return withIso({
    version: 2,
    savedAt: Date.now(),
    startedAt: startTime,
    totals: {
      users: Object.keys(users).length,
      bots: Object.keys(bots).length,
      runningBots: Object.keys(running).length,
      childUsers: childUsers,
      orders: Object.keys(orders).length,
    },
    runningBotIds: Object.keys(running),
    users, bots, deletedBots, orders, joinReq, audit, meta,
  });
}

const stamp = () => new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16);
async function sendBackup(to, why) {
  const data = snapshot();
  const t = data.totals;
  await bot.sendDocument(to, Buffer.from(JSON.stringify(data, null, 2)),
    { caption: "📥 " + why + " — " + t.users + " users, " + t.bots + " bots, " + t.childUsers + " bot-users, " + t.orders + " orders" },
    { filename: "database_" + stamp() + ".json", contentType: "application/json" });
  meta.lastBackup = Date.now();
}

// replace everything with the content of a database file, then restart child bots
async function applyData(raw) {
  const d = stripIso(raw);
  if (!d || typeof d !== "object" || !d.users || !d.bots) throw new Error("This is not a valid database file");
  const wasRunning = Object.keys(running);
  wasRunning.forEach((id) => stopChild(id));
  if (wasRunning.length) await sleep(1500);
  for (const o of [users, bots, deletedBots, orders, joinReq]) for (const k of Object.keys(o)) delete o[k];
  Object.assign(users, d.users);
  Object.assign(bots, d.bots);
  Object.assign(deletedBots, d.deletedBots || {});
  Object.assign(orders, d.orders || {});
  Object.assign(joinReq, d.joinReq || {});
  audit.length = 0;
  (d.audit || []).forEach((x) => audit.push(x));
  meta.lastBackup = Number(d.meta && d.meta.lastBackup) || 0;
  for (const u of Object.values(users)) {
    u.history = u.history || [];
    if (u.welcomed === undefined) u.welcomed = true;
  }
  for (const b of Object.values(bots)) {
    b.users = b.users || {}; b.codes = b.codes || {}; b.wds = b.wds || {}; b.st = b.st || {};
    b.joinReq = b.joinReq || {}; b.cfg = b.cfg || {};
  }
  for (const b of Object.values(bots)) {
    if (b.active !== false) { startChild(b); await sleep(300); }
  }
}

/* USERS */
function addCoins(u, amount, why) {
  u.coins = Math.round((u.coins + amount) * 100) / 100;
  u.history.unshift({ time: Date.now(), amount, why });
  u.history = u.history.slice(0, 200);
}

function getUser(from, refBy) {
  const now = Date.now();
  if (!users[from.id]) {
    users[from.id] = {
      id: from.id, coins: 0, currency: "INR", joined: now, firstSeen: now, lastSeen: now, lastClaim: 0, claims: 0,
      banned: false, bannedAt: 0, welcomed: false, communityJoinedAt: 0, history: [],
      refs: 0, refBy: 0, refPaid: false,
    };
    // only brand-new users can be referred (never yourself, referrer must exist)
    if (refBy && refBy !== from.id && users[refBy]) users[from.id].refBy = refBy;
  }
  const u = users[from.id];
  u.name = from.first_name || "User";
  u.username = from.username || "";
  u.lastSeen = now;
  if (u.blocked) { u.blocked = false; u.blockedAt = 0; } // they are talking to us again
  return u;
}

// no welcome coins anymore. The referrer is paid once the new user has joined / requested the community
function ensureWelcome(u) {
  if (u.welcomed === false) {
    u.welcomed = true;
    u.communityJoinedAt = Date.now();
    const r = u.refBy && !u.refPaid ? users[u.refBy] : null;
    if (u.refBy) u.refPaid = true;
    if (r && !r.banned) {
      const amt = rand2(REFER_MIN, REFER_MAX);
      r.refs = (r.refs || 0) + 1;
      addCoins(r, amt, "Referral: " + u.name);
      send(r.id, "🎉 <b>New referral!</b> " + esc(u.name) + " joined with your link.\n+<b>" + amt + " MRK</b> · Balance: <b>" + r.coins.toFixed(2) + " MRK</b>").catch(() => {});
    }
  }
}

// FORCE-JOIN: a user passes only if they are a member OR have sent a join request
async function hasJoined(id) {
  if (!CHECK_CHAT || isAdmin(id)) return true;
  try {
    const m = await bot.getChatMember(CHECK_CHAT, id);
    if (isInside(m)) return true;
  } catch (e) {
    console.log("⚠️ Cannot check membership (bot must be ADMIN in the channel and COMMUNITY_CHAT_ID must be right):", e.message);
  }
  return hasRequest(joinReq, CHECK_CHAT, id);
}

const joinPrompt = () => ({
  reply_markup: {
    inline_keyboard: [
      [{ text: "📢 Join Community", url: channelUrl() }],
      [{ text: "✅ I’ve Joined", callback_data: "join" }],
    ],
  },
});
const JOIN_TEXT = "🔒 <b>Please join our community first.</b>\nJoin the channel (or send a join request), then tap “I’ve Joined” or send /start.";

/* TEXTS & KEYBOARDS */
const MENU = {
  reply_markup: {
    keyboard: [
      ["👤 Profile", "⚙️ Manage Bots","🖥 Hosting"],
      ["➕ Create New Bot"],
      ["💳 Buy MRK", "🪙 Claim Free Coins"],
      ["🆘 Help / Support", "📖 Guide"],
    ],
    resize_keyboard: true,
  },
};

const WELCOME =
  "✨ <b>Welcome to MARK Builder Bot</b>\n──────────────────\n" +
  "🟢 Launched Officially By <b>MARK</b>!\n\n" +
  "⚡ The <b>Ultimate</b> All-in-One Solution for creating <b>UPI Pay, Crypto Pay &amp; Redeem Code Bots</b> — with zero coding!\n\n" +
  "🖥 Host your <b>website</b> or <b>Telegram bot</b> with us.\n";

// real, live numbers only
function welcomeText() {
  return WELCOME + "\n\n📊 <b>Live Stats</b>\n👥 Users: <b>" + Object.keys(users).length + "</b>  |  🤖 Bots: <b>" +
    Object.keys(bots).length + "</b>  |  ⚡ Active: <b>" + Object.keys(running).length + "</b>";
}

const joinKb = () => (CHANNEL ? { inline_keyboard: [[{ text: "📢 Join Community", url: channelUrl() }]] } : null);

async function sendWelcome(id) {
  await send(id, "🏠 <b>Main menu</b> is ready 👇", MENU);
  const kb = joinKb();
  return send(id, welcomeText(), kb ? { reply_markup: kb } : {});
}

const TYPES = {
  upi: {
    label: "💳 UPI Bot", linkBtn: "🔗 Link UPI", linkName: "UPI ID", balTitle: "💰 YOUR BALANCE", refTitle: "🎀 Refer &amp; Earn", bonusName: "Daily Bonus", giftName: "Gift Code",
    linkAsk: "🔗 Send your <b>UPI ID</b> (example: <code>name@bank</code>):", linkOk: (v) => /^[\w.\-]{2,}@[\w]{2,}$/.test(v),
  },
  crypto: {
    label: "₿ Crypto Pay Bot", linkBtn: "🔗 Link Wallet", linkName: "Wallet", balTitle: "💰 YOUR BALANCE", refTitle: "🎁 Referral", bonusName: "Daily Bonus", giftName: "Gift Code",
    linkAsk: "🔗 Send your <b>wallet address</b> (with network, e.g. USDT TRC20):", linkOk: (v) => v.length >= 20,
  },
  redeem: {
    label: "🎟 Redeem Code Bot", linkBtn: "🔗 Link UPI", linkName: "UPI ID", balTitle: "👤 YOUR ACCOUNT", refTitle: "🔗 Invite Link", bonusName: "Extra Cash", giftName: "Redeem",
    linkAsk: "🔗 Send your <b>UPI ID</b> (example: <code>name@bank</code>):", linkOk: (v) => /^[\w.\-]{2,}@[\w]{2,}$/.test(v),
  },
};

function accountText(u) {
  const mine = myBots(u.id);
  const active = mine.filter((b) => running[b.id]).length;
  const last = mine.length ? ago(Math.max(...mine.map((b) => b.created))) : "Never";
  const value = u.currency === "USD" ? "$" + (u.coins / MRK_PER_INR / 85).toFixed(2) : "₹" + (u.coins / MRK_PER_INR).toFixed(2);
  return (
    "👤 <b>USER ACCOUNT &amp; ASSETS</b>\n──────────────────\n" +
    "🙋 <b>Name:</b> " + esc(u.name) + "\n" +
    "🆔 <b>User ID:</b> <code>" + u.id + "</code>\n──────────────────\n" +
    "💼 <b>WALLET &amp; BALANCES:</b>\n" +
    "┣ 🪙 <b>MRK Coins:</b> <code>" + u.coins.toFixed(2) + " MRK</code>\n" +
    "┣ 💵 <b>Wallet Value:</b> " + value + "\n" +
    "┗ 💱 <b>Display Currency:</b> " + u.currency + "\n──────────────────\n" +
    "🤖 <b>BOT CREATION OVERVIEW:</b>\n" +
    "┣ 🤖 <b>Bots Created:</b> " + mine.length + "\n" +
    "┣ ⚡ <b>Active Bots:</b> " + active + "\n" +
    "┗ 🕒 <b>Last Bot Created:</b> " + last + "\n──────────────────\n" +
    "💡 <i>Tap buttons below to switch currency or refresh.</i>"
  );
}

const accountKb = (u) => ({
  inline_keyboard: [[
    { text: "💱 Currency: " + u.currency, callback_data: "acc:cur" }
  ]],
});

const createKb = {
  inline_keyboard: [
    [{ text: "💳 UPI Bot", callback_data: "new:upi" }, { text: "₿ Crypto Pay Bot", callback_data: "new:crypto" }],
    [{ text: "🎟 Redeem Code Bot", callback_data: "new:redeem" }],
    [{ text: "📝 Request Custom Bot", callback_data: "new:request" }],
  ],
};

/* BOT TYPE SETUP SCREENS: photo (same folder as this file) + caption, shown when a bot type is tapped */
const SETUP = {
  upi: {
    img: "upi.jpg", type: "UPI Manual Pay", theme: "UPI Manual Classic",
    wd: "Full control over your payouts! Users submit their <b>UPI ID</b> and you get a clear request to <b>approve (pay)</b> or <b>reject</b> in one tap.",
    extra: "🎁 Refer &amp; Earn • Daily Bonus • Gift Codes",
  },
  crypto: {
    img: "crypto.jpg", type: "Crypto Pay (USDT)", theme: "Crypto Pay Classic",
    wd: "Pay your users in <b>USDT</b>! Users submit their <b>wallet address</b> (with network) and you get a clear request to <b>approve (pay)</b> or <b>reject</b> in one tap.",
    extra: "🎁 Refer &amp; Earn • Daily Bonus • Gift Codes",
  },
  redeem: {
    img: "redeem.jpg", type: "Redeem Code", theme: "Redeem Code Classic",
    wd: "Create <b>gift codes</b> in seconds (<code>CODE AMOUNT USES</code>) and share them. Users redeem codes for balance, then withdraw to their <b>UPI ID</b> for you to approve or reject.",
    extra: "🎟 Gift Codes • Refer &amp; Earn • Daily Bonus",
  },
};

function setupCaption(k) {
  const S = SETUP[k];
  return (
    "🤖 <b>NORMAL BOT SETUP</b>\n──────────────────\n" +
    "🏷 <b>Bot Type:</b> <code>" + S.type + "</code>\n" +
    "🎨 <b>Theme:</b> " + S.theme + "\n──────────────────\n" +
    "⚡ <b>Manual Withdrawal System:</b>\n" + S.wd + "\n\n" +
    "🛡 <b>Security &amp; Control:</b>\n" +
    "┣ 📱 Share Contact Verification\n" +
    "┣ 🌍 Country Lock\n" +
    "┗ 📢 Force-Join (members &amp; join requests)\n\n" +
    S.extra + "\n💸 Withdraw limits • Tax • Min refers\n──────────────────\n" +
    "💎 <b>Cost:</b> " + BOT_COST + " MRK  •  Live in seconds"
  );
}

async function sendSetup(id, k) {
  const kb = { inline_keyboard: [[{ text: "✅ Create This Bot", callback_data: "new:go:" + k }, { text: "⬅️ Back", callback_data: "new:back" }]] };
  const cap = setupCaption(k);
  try {
    return await bot.sendPhoto(id, path.join(__dirname, SETUP[k].img), { caption: cap, parse_mode: "HTML", reply_markup: kb });
  } catch (e) {
    console.log("Setup image error (" + SETUP[k].img + "):", e.message);
    return send(id, cap, { reply_markup: kb });
  }
}

/* ADMIN PANEL = REPLY KEYBOARDS (not inline) */
const ADMIN_KB = {
  reply_markup: {
    keyboard: [["📥 Fetch Data", "📤 Restore Data"], ["📢 Broadcast", "🤖 Bot Status"], ["👥 User Data", "🧩 Child Bots"], ["🏠 Exit Admin"]],
    resize_keyboard: true,
  },
};
const USER_KB = {
  reply_markup: {
    keyboard: [["➕ Add Coins", "➖ Deduct Coins"], ["🚫 Ban User", "✅ Unban User"], ["⬅️ Admin Menu"]],
    resize_keyboard: true,
  },
};

const manageText = (id) => (myBots(id).length ? "⚙️ <b>Manage Bots</b>\nSelect a bot:" : "⚙️ <b>Manage Bots</b>\n\nYou have no bots yet. Use ➕ Create New Bot.");
const manageKb = (id) => ({
  inline_keyboard: myBots(id).map((b) => [{ text: (running[b.id] ? "🟢 " : "🔴 ") + "@" + b.username, callback_data: "mb:view:" + b.id }]),
});
const botCard = (b) =>
  "🤖 <b>@" + esc(b.username) + "</b>\nType: " + TYPES[b.type].label +
  "\nStatus: " + (running[b.id] ? "🟢 Running" : "🔴 Stopped") +
  "\nUsers: " + Object.keys(b.users).length + "\nCreated: " + ago(b.created);
const botKb = (b) => ({
  inline_keyboard: [
    [{ text: running[b.id] ? "⏹ Stop" : "▶️ Start", callback_data: "mb:toggle:" + b.id }, { text: "🗑 Delete", callback_data: "mb:del:" + b.id }],
    [{ text: "⬅️ Back", callback_data: "mb:list" }],
  ],
});

function userCard(t) {
  return "👤 <b>" + esc(t.name) + "</b> " + (t.username ? "(@" + esc(t.username) + ")" : "") +
    "\n🆔 <code>" + t.id + "</code>\n🪙 " + t.coins.toFixed(2) + " MRK\n🤖 Bots: " + myBots(t.id).length +
    "\n👥 Referrals: " + (t.refs || 0) +
    "\n🚫 Banned: " + (t.banned ? "Yes" : "No") +
    "\n🕒 First seen: " + new Date(t.firstSeen || t.joined).toISOString().replace("T", " ").slice(0, 16) + " UTC" +
    "\n👀 Last seen: " + ago(t.lastSeen || t.joined);
}

async function notifyAdmins(text, kb) {
  for (const a of ADMINS) await send(a, text, kb ? { reply_markup: kb } : {}).catch(() => {});
}

function adminStatus() {
  const now = Date.now();
  const s = Math.floor((now - startTime) / 1000);
  const all = Object.values(users);
  const active24 = all.filter((x) => now - (x.lastSeen || 0) < 86400000).length;
  const active7 = all.filter((x) => now - (x.lastSeen || 0) < 7 * 86400000).length;
  const blocked = all.filter((x) => x.blocked).length;
  const childUsers = Object.values(bots).reduce((n, b) => n + Object.keys(b.users || {}).length, 0);
  const lb = meta.lastBackup ? new Date(meta.lastBackup).toISOString().replace("T", " ").slice(0, 16) + " UTC (" + ago(meta.lastBackup) + ")" : "Never";
  return "📊 <b>Bot Status</b>\n──────────────────\n" +
    "👥 <b>Total users:</b> " + all.length + "\n" +
    "🟢 <b>Active (24h):</b> " + active24 + "\n" +
    "📅 <b>Active (7d):</b> " + active7 + "\n" +
    "🚫 <b>Blocked the bot:</b> " + blocked + "\n──────────────────\n" +
    "🧩 <b>Child bots:</b> " + Object.keys(bots).length + " (running " + Object.keys(running).length + ")\n" +
    "👤 <b>Child bot users:</b> " + childUsers + "\n" +
    "🧾 <b>Pending orders:</b> " + Object.values(orders).filter((o) => o.status === "pending").length + "\n──────────────────\n" +
    "💾 <b>Last backup:</b> " + lb + "\n" +
    "⏱ <b>Uptime:</b> " + Math.floor(s / 3600) + "h " + Math.floor((s % 3600) / 60) + "m\n" +
    "🧠 <b>Memory:</b> " + (process.memoryUsage().rss / 1048576).toFixed(0) + " MB\n" +
    "🔒 <b>Force-join:</b> " + (CHECK_CHAT ? "ON" : "OFF — set COMMUNITY_CHAT_ID");
}

/* admin: child bots list (inline, paged) */
const CB_PAGE = 8;
const cbPages = () => Math.max(1, Math.ceil(Object.keys(bots).length / CB_PAGE));
const clampPage = (p) => Math.min(Math.max(Number(p) || 0, 0), cbPages() - 1);

function childBotsText(page) {
  const list = Object.values(bots);
  const run = list.filter((b) => running[b.id]).length;
  const us = list.reduce((n, b) => n + Object.keys(b.users || {}).length, 0);
  return "🧩 <b>Child Bots</b>\n──────────────────\n🤖 Total: <b>" + list.length + "</b>  |  🟢 Running: <b>" + run + "</b>  |  🔴 Stopped: <b>" + (list.length - run) +
    "</b>\n👥 Bot users: <b>" + us + "</b>\n\n" + (list.length ? "Select a bot (page " + (page + 1) + "/" + cbPages() + "):" : "No child bots yet.");
}
function childBotsKb(page) {
  const rows = Object.values(bots).slice(page * CB_PAGE, (page + 1) * CB_PAGE).map((b) => [
    { text: (running[b.id] ? "🟢 " : "🔴 ") + "@" + b.username + "  •  " + Object.keys(b.users || {}).length + " 👥", callback_data: "adm:view:" + b.id },
  ]);
  const nav = [];
  if (page > 0) nav.push({ text: "⬅️ Prev", callback_data: "adm:list:" + (page - 1) });
  if (page < cbPages() - 1) nav.push({ text: "Next ➡️", callback_data: "adm:list:" + (page + 1) });
  if (nav.length) rows.push(nav);
  return { inline_keyboard: rows };
}
function adminBotCard(b) {
  const owner = users[b.ownerId];
  const us = Object.values(b.users || {});
  const pend = Object.values(b.wds || {}).filter((w) => w.status === "pending").length;
  return "🤖 <b>@" + esc(b.username) + "</b>\n──────────────────\n" +
    "🏷 Type: " + TYPES[b.type].label + "\n" +
    "📡 Status: " + (running[b.id] ? "🟢 Running" : "🔴 Stopped") + "\n" +
    "👤 Owner: " + esc(owner ? owner.name : "Unknown") + (owner && owner.username ? " (@" + esc(owner.username) + ")" : "") + " — <code>" + b.ownerId + "</code>\n" +
    "👥 Users: <b>" + us.length + "</b>  |  🚫 Banned: <b>" + us.filter((x) => x.banned).length + "</b>\n" +
    "💰 Balances: " + money(b, us.reduce((n, x) => n + x.bal, 0)) + "\n💸 Paid out: " + money(b, us.reduce((n, x) => n + x.paid, 0)) + "\n" +
    "⏳ Pending withdrawals: " + pend + "\n📢 Force channels: " + ((b.cfg && b.cfg.channels && b.cfg.channels.length) || 0) + "\n🕒 Created: " + ago(b.created);
}
const adminBotKb = (b) => ({
  inline_keyboard: [[{ text: running[b.id] ? "⏹ Stop" : "▶️ Start", callback_data: "adm:toggle:" + b.id }], [{ text: "⬅️ Back", callback_data: "adm:list:0" }]],
});

function historyText(u) {
  const rows = u.history.slice(0, 15).map((h) => (h.amount >= 0 ? "🟢 +" : "🔴 ") + h.amount + " MRK — " + esc(h.why) + " <i>(" + ago(h.time) + ")</i>");
  return "📜 <b>Coin History</b>\n\n" + (rows.join("\n") || "No transactions yet.");
}
const HOST_KB = { reply_markup: { keyboard: [["✅ Done"]], resize_keyboard: true } };

// inline buttons under "Claim Free Coins": history + refer & earn
const historyKb = {
  inline_keyboard: [
    [{ text: "📜 Coin History", callback_data: "hist:show" }],
    [{ text: "🎀 Refer & Earn", callback_data: "ref:show" }],
  ],
};
function referLink(u) {
  return "https://t.me/" + makerName.replace("@", "") + "?start=ref_" + u.id;
}
function referText(u) {
  return "🎀 <b>Refer &amp; Earn</b>\n──────────────────\nEarn <b>" + REFER_MIN + " - " + REFER_MAX + " MRK</b> for every friend who joins through your link!\n\n🔗 Your link:\n<code>" + referLink(u) +
    "</code>\n\n👥 Total referrals: <b>" + (u.refs || 0) + "</b>";
}

/* GUIDE */
const GUIDE_HOME = "📖 <b>MARK BUILDER — COMPLETE BEGINNER GUIDE</b>\n──────────────────\nBuild and run powerful Telegram bots in minutes without writing a single line of code.\n\n👇 Select a topic below for step-by-step instructions:";
const GUIDE = {
  token: "🔑 <b>1. Get Bot Token</b>\n\n1️⃣ Open @BotFather and send /newbot\n2️⃣ Choose a name and a username (must end with <code>bot</code>)\n3️⃣ Copy the <b>API token</b> it gives you\n\n⚠️ Never share your token with anyone except this bot.",
  launch: "🤖 <b>2. Launch Your Bot</b>\n\n1️⃣ Tap ➕ Create New Bot (cost: <b>" + BOT_COST + " MRK</b>)\n2️⃣ Pick a type: UPI, Crypto Pay or Redeem Code\n3️⃣ Send your BotFather token\n4️⃣ That's it — your bot goes live instantly!\n5️⃣ Open it, press /start, then send /adminhelp for your <b>Admin Panel</b>",
  earn: "💰 <b>3. Earn Money</b>\n\nYour bot pays users for referrals and daily bonuses. From your Admin Panel you control the refer bonus, withdraw limits, tax and force-join channels.\n\nShare your bot link to grow users, and approve withdrawals right inside your bot.",
  coins: "🪙 <b>4. Free Coins &amp; Refer</b>\n\n• Tap 🪙 Claim Free Coins every 24 hours.\n• Tap 🎀 Refer &amp; Earn there to get your personal link.\n• You get <b>" + REFER_MIN + " - " + REFER_MAX + " MRK</b> for every friend who joins through it.",
  buy: "💳 <b>5. Buy MRK</b>\n\n1️⃣ Tap 💳 Buy MRK and enter an amount (₹" + DEPOSIT_MIN + " – ₹" + DEPOSIT_MAX + ")\n2️⃣ Pay using the QR / UPI ID shown\n3️⃣ Tap ✅ I Have Paid and upload the screenshot\n4️⃣ Admin approves and your MRK is added\n\n<i>₹10 = 2 MRK, with bonus on bigger deposits.</i>",
  host: "🖥 <b>6. Hosting</b>\n\nTap 🖥 Hosting, choose Website or Telegram Bot, pick a plan and pay with MRK. Then send your files and details one by one and tap ✅ Done.",
  custom: "💡 <b>7. Request Custom Bot</b>\n\nTap ➕ Create New Bot → 📝 Request Custom Bot and describe the features you want. Our team will contact you.\nSupport: " + esc(SUPPORT),
};
const guideKb = () => ({
  inline_keyboard: [
    [{ text: "🔑 1. Get Bot Token", callback_data: "gd:token" }, { text: "🤖 2. Launch Your Bot", callback_data: "gd:launch" }],
    [{ text: "💰 3. Earn Money", callback_data: "gd:earn" }, { text: "🪙 4. Free Coins & Refer", callback_data: "gd:coins" }],
    [{ text: "💳 5. Buy MRK", callback_data: "gd:buy" }, { text: "🖥 6. Hosting", callback_data: "gd:host" }],
    [{ text: "💡 7. Request Custom", callback_data: "gd:custom" }],
    [{ text: "➕ Create Your Bot", callback_data: "gd:create" }, { text: "❌ Close Guide", callback_data: "gd:close" }],
  ],
});

/* MENU BUTTONS */
const ACTIONS = {
  "👤 Profile": (msg, u) => send(msg.chat.id, accountText(u), { reply_markup: accountKb(u) }),

  "🪙 Claim Free Coins": (msg, u) => {
    const left = u.lastClaim + 24 * 3600 * 1000 - Date.now();
    if (left > 0) {
      return send(msg.chat.id, "⏳ Already claimed. Come back in <b>" + Math.floor(left / 3600000) + "h " + Math.floor((left % 3600000) / 60000) + "m</b>.\n\n🎀 Want more now? Invite friends: <b>" + REFER_MIN + " - " + REFER_MAX + " MRK</b> per referral!", { reply_markup: historyKb });
    }
    const amount = u.claims === 0 ? FIRST_CLAIM : rand2(CLAIM_MIN, CLAIM_MAX);
    u.claims++;
    u.lastClaim = Date.now();
    addCoins(u, amount, u.claims === 1 ? "First free claim" : "Daily free coins");
    return send(msg.chat.id, "🎉 You claimed <b>" + amount + " MRK</b>!" + (u.claims === 1 ? "\n🎁 <i>First-claim bonus</i>" : "") + "\nBalance: <b>" + u.coins.toFixed(2) + " MRK</b>\n\n🎀 Invite friends and earn <b>" + REFER_MIN + " - " + REFER_MAX + " MRK</b> per referral!", { reply_markup: historyKb });
  },

  "➕ Create New Bot": (msg) =>
    send(msg.chat.id, "➕ <b>Create New Bot</b>\n\nChoose a bot type. Cost: <b>" + BOT_COST + " MRK</b>.\nNeed something custom? Tap <b>Request New Bot</b>.", { reply_markup: createKb }),

  "⚙️ Manage Bots": (msg, u) => send(msg.chat.id, manageText(u.id), { reply_markup: manageKb(u.id) }),

  "💳 Buy MRK": (msg) => {
    state[msg.chat.id] = { step: "depamt" };
    return send(msg.chat.id,
      "💳 <b>Buy MRK Coins</b>\n<i>₹10 = 2 MRK (bigger deposits include a bonus)</i>\n\nEnter the amount you want to deposit (₹" + DEPOSIT_MIN + " – ₹" + DEPOSIT_MAX + "):",
      { reply_markup: { keyboard: [["❌ Cancel"]], resize_keyboard: true } });
  },

  "🖥 Hosting": (msg) =>
    send(msg.chat.id,
      "🖥 <b>HOSTING SERVICES</b>\n──────────────────\n" +
      "⚡ Hassle-free hosting, set up for you by the <b>MARK</b> team.\n\n" +
      "🌐 <b>Website</b> — your site, live on your domain\n" +
      "🤖 <b>Telegram Bot</b> — your bot, running non-stop\n\n" +
      "✨ <b>What you get</b>\n┣ 🛠 Full setup by our team\n┣ 💳 Pay easily with MRK\n┗ 💬 Priority support\n\n" +
      "👇 <b>What do you want to host?</b>", {
      reply_markup: { inline_keyboard: [[{ text: HOST.site, callback_data: "host:plans:site" }, { text: HOST.tg, callback_data: "host:plans:tg" }]] },
    }),

  "📖 Guide": (msg) => send(msg.chat.id, GUIDE_HOME, { reply_markup: guideKb() }),

  "🆘 Help / Support": (msg) =>
    send(msg.chat.id,
      "🆘 <b>Help / Support</b>\n\n• <b>Create bot:</b> pick a type → send the token from @BotFather → your bot goes live.\n" +
      "• Open your new bot and press /start once to get your admin panel.\n• <b>Buy MRK:</b> pay by UPI, send screenshot, admin approves.\n• <b>Hosting:</b> pay with MRK, then send your details.",
      { reply_markup: { inline_keyboard: [[{ text: "💬 Contact Support", url: "https://t.me/" + SUPPORT.replace("@", "") }]] } }),
};

/* ADMIN KEYBOARD HANDLER (returns true if handled) */
async function adminKeyboard(msg, text) {
  const id = msg.chat.id;
  if (text === "/admin" || text === "⬅️ Admin Menu") {
    delete state[id];
    await send(id, "🛠 <b>Admin Panel</b>\n\nChoose an action from the keyboard below 👇", ADMIN_KB);
    return true;
  }
  if (text === "🏠 Exit Admin") {
    delete state[id];
    delete adminCtx[id];
    await send(id, "🏠 Back to main menu.", MENU);
    return true;
  }
  if (text === "📥 Fetch Data") {
    delete state[id];
    await sendBackup(id, "database.json");
    return true;
  }
  if (text === "📤 Restore Data") {
    state[id] = { step: "restore" };
    await send(id, "📤 Send the <b>database.json</b> file you downloaded with 📥 Fetch Data.\n\n⚠️ This <b>replaces ALL current data</b> and restarts all child bots. /cancel to abort.");
    return true;
  }
  if (text === "📢 Broadcast") {
    state[id] = { step: "broadcast" };
    await send(id, "📢 Send the message to broadcast (text, photo, anything). /cancel to abort.");
    return true;
  }
  if (text === "🤖 Bot Status") {
    delete state[id];
    await send(id, adminStatus());
    return true;
  }
  if (text === "🧩 Child Bots") {
    delete state[id];
    await send(id, childBotsText(0), { reply_markup: childBotsKb(0) });
    return true;
  }
  if (text === "👥 User Data") {
    state[id] = { step: "find" };
    await send(id, "👥 Send a <b>user ID</b> or <b>@username</b>. /cancel to abort.");
    return true;
  }
  if (["➕ Add Coins", "➖ Deduct Coins", "🚫 Ban User", "✅ Unban User"].includes(text)) {
    const t = users[adminCtx[id]];
    if (!t) {
      await send(id, "Pick a user first with 👥 User Data.");
      return true;
    }
    if (text === "➕ Add Coins" || text === "➖ Deduct Coins") {
      state[id] = { step: "amount", uid: t.id, sign: text === "➕ Add Coins" ? 1 : -1 };
      await send(id, "Send the amount of MRK:");
    } else {
      t.banned = text === "🚫 Ban User";
      t.bannedAt = t.banned ? Date.now() : 0;
      logAudit(id, t.banned ? "ban user" : "unban user", t.id);
      await send(id, userCard(t), USER_KB);
    }
    return true;
  }
  return false;
}

/* MESSAGES */
bot.on("message", async (msg) => {
  try {
    if (msg.chat.type !== "private" || !msg.from) return;
    const id = msg.chat.id;
    const rm = (msg.text || "").match(/^\/start\s+ref_(\d+)/); // referral link: /start ref_<userId>
    const u = getUser(msg.from, rm ? Number(rm[1]) : 0);
    const text = (msg.text || "").trim();

    if (u.banned) return send(id, "🚫 You are banned.");

    if (text === "/cancel" || text === "❌ Cancel") {
      delete state[id];
      return send(id, "✅ Cancelled.", MENU);
    }
    if (text === "/admin" && !isAdmin(id)) return send(id, "⛔ Admins only.");
    if (isAdmin(id) && (await adminKeyboard(msg, text))) return;

    // FORCE-JOIN GATE: nothing below works until the user joined / requested
    if (!(await hasJoined(id))) {
      delete state[id];
      return send(id, JOIN_TEXT, joinPrompt());
    }
    ensureWelcome(u);

    if (text.startsWith("/start")) {
      delete state[id];
      return sendWelcome(id);
    }
    if (ACTIONS[text]) {
      delete state[id];
      return ACTIONS[text](msg, u);
    }
    if (state[id]) return handleState(msg, u);

    send(id, "Use the menu below 👇", MENU);
  } catch (e) {
    console.log("Message error:", e.message);
  }
});

/* join requests / channel events of the MAIN community */
bot.on("chat_join_request", (req) => {
  try {
    noteRequest(joinReq, req.chat, req.from.id);
    bot.sendMessage(req.user_chat_id || req.from.id, "✅ <b>Join request received!</b>\nTap below (or send /start) to continue.", {
      ...HTML,
      reply_markup: { inline_keyboard: [[{ text: "✅ I’ve Joined", callback_data: "join" }]] },
    }).catch(() => {});
  } catch (e) {
    console.log("Join request error:", e.message);
  }
});

// helper: when you add the bot as admin somewhere, admins get the chat id to put in COMMUNITY_CHAT_ID
bot.on("my_chat_member", (upd) => {
  try {
    const st = upd.new_chat_member && upd.new_chat_member.status;
    if (upd.chat.type === "private") { // a user blocked / unblocked the bot
      const t = users[upd.chat.id];
      if (t) { t.blocked = st === "kicked"; t.blockedAt = t.blocked ? Date.now() : 0; }
      return;
    }
    if (st === "administrator" && upd.chat.type !== "private") {
      notifyAdmins("ℹ️ Bot is now admin in <b>" + esc(upd.chat.title || "") + "</b>\nChat ID: <code>" + upd.chat.id + "</code>\n\nTo enforce force-join set <code>COMMUNITY_CHAT_ID=" + upd.chat.id + "</code>");
    }
  } catch (e) {}
});

/* STEP-BY-STEP FLOWS */
async function handleState(msg, u) {
  const id = msg.chat.id;
  const st = state[id];
  const text = (msg.text || "").trim();

  /* user: create bot -> token (the bot is created right after a valid token) */
  if (st.step === "token") {
    if (!/^\d+:[\w-]{30,}$/.test(text)) return send(id, "❌ That is not a bot token. Send the token from @BotFather, or /cancel.");
    bot.deleteMessage(id, msg.message_id).catch(() => {}); // hide the token
    let me;
    try {
      me = await new TelegramBot(text).getMe();
    } catch (e) {
      return send(id, "❌ Telegram rejected that token. Try again or /cancel.");
    }
    if (bots[me.id]) return send(id, "⚠️ This bot is already registered.");
    delete state[id];
    if (u.coins < BOT_COST) return send(id, "❌ You need " + BOT_COST + " MRK. Claim free coins or buy MRK.", MENU);
    const T = TYPES[st.type];
    addCoins(u, -BOT_COST, "Created " + T.label + " @" + me.username);
    const rec = {
      id: String(me.id), ownerId: u.id, username: me.username, type: st.type, token: text,
      config: {}, active: true, created: Date.now(), users: {}, codes: {}, wds: {}, st: {}, joinReq: {}, chMeta: {}, panelShown: false,
      cfg: {
        welcome: "", botOn: true, wdOn: true, verify: false, country: "",
        channels: [], community: "", payoutChat: "",
        referMin: 1, referMax: 1, daily: 1, wdTax: 0, wdMin: 0, wdMax: 0, minRefs: 0,
        offText: "🔴 Bot is currently offline. Please try again later.",
        wdOffText: "🔴 Withdrawals are currently closed.",
      },
    };
    bots[rec.id] = rec;
    startChild(rec);
    // push the admin panel to the owner right away (works only if they already opened the bot)
    if (running[rec.id]) {
      running[rec.id].sendMessage(rec.ownerId, panelText(rec, { first_name: u.name }), { ...HTML, reply_markup: panelKb(rec) })
        .then(() => { rec.panelShown = true; }).catch(() => {});
    }
    return send(id,
      "🎉 <b>CONGRATULATIONS! YOUR BOT IS READY</b> 🎉\n──────────────────\n" +
      "Your brand new bot has been successfully created and is now online!\n\n" +
      "🤖 <b>Your Bot:</b> @" + esc(rec.username) + "\n" +
      "🎨 <b>Theme:</b> " + SETUP[st.type].theme + "\n" +
      "💎 <b>Cost:</b> " + BOT_COST + " MRK\n\n" +
      "👇 <b>HOW TO USE YOUR BOT:</b>\n" +
      "1️⃣ Click on your bot's username above to open it.\n" +
      "2️⃣ Send /start to start it.\n" +
      "3️⃣ Send /adminhelp inside your bot to see all admin commands.\n\n" +
      "✨ <i>Share your bot with friends to grow your network!</i> ✨\n──────────────────\n" +
      "🛡 <i>Powered by MARK Builder</i>",
      { reply_markup: { inline_keyboard: [[{ text: "🤖 Open @" + rec.username, url: "https://t.me/" + rec.username }]] } });
  }

  /* user: request new bot */
  if (st.step === "request") {
    delete state[id];
    await notifyAdmins("📝 <b>New bot request</b>\nFrom: " + esc(u.name) + " — <code>" + u.id + "</code>\n\n" + esc(text || "[non-text message]"));
    return send(id, "✅ Request sent! Our team will contact you soon.", MENU);
  }

  /* user: hosting details after payment */
  if (st.step === "hostinfo") {
    const o = orders[st.orderId];
    if (/^(✅\s*)?done$/i.test(text)) {
      if (!st.n) return send(id, "📎 Send at least one file or message first, then tap ✅ Done.");
      delete state[id];
      o.handledAt = Date.now();
      await notifyAdmins("✅ <b>Hosting order #" + o.id + "</b> — " + esc(u.name) + " (<code>" + u.id + "</code>) finished sending <b>" + st.n + "</b> item(s).");
      return send(id, "✅ All " + st.n + " item(s) sent to our team. We’ll set up your hosting shortly.", MENU);
    }
    if (!st.n) {
      await notifyAdmins("🖥 <b>Hosting order #" + o.id + "</b>\n" + HOST[o.host] + " — " + PLANS[o.plan].name + " (₹" + o.inr + ")\nFrom: " +
        esc(u.name) + " — <code>" + u.id + "</code>\n\n<b>Details / files below 👇</b>");
    }
    for (const a of ADMINS) await bot.copyMessage(a, id, msg.message_id).catch(() => {});
    st.n = (st.n || 0) + 1;
    return send(id, "📥 Received (" + st.n + "). Send more files one by one, or tap <b>✅ Done</b> when finished.", HOST_KB);
  }

  /* user: deposit amount -> fixed QR (PaymentQR.png) */
  if (st.step === "depamt") {
    const inr = Number(text);
    if (!/^\d+$/.test(text) || inr < DEPOSIT_MIN || inr > DEPOSIT_MAX) {
      return send(id, "❌ Enter a valid amount between ₹" + DEPOSIT_MIN + " and ₹" + DEPOSIT_MAX + ", or tap ❌ Cancel.");
    }
    const coins = coinsFor(inr);
    state[id] = { step: "depwait", pack: { inr: inr, coins: coins } };
    const caption = "💰 <b>Deposit ₹" + inr + "</b>\n\nAmount to Pay: <b>₹" + inr + "</b>\nYou get: <b>" + coins + " MRK</b>\n\nUPI ID: <code>" + esc(UPI) +
      "</code>\n\n📷 After payment, tap “I Have Paid” and upload the screenshot.";
    const kb = { inline_keyboard: [[{ text: "✅ I Have Paid", callback_data: "dep:paid" }, { text: "❌ Cancel", callback_data: "dep:cancel" }]] };
    try {
      return await bot.sendPhoto(id, QR_FILE, { caption: caption, parse_mode: "HTML", reply_markup: kb });
    } catch (e) {
      console.log("QR send error:", e.message);
      return send(id, caption + "\n\n⚠️ <i>QR not available, please pay to the UPI ID above.</i>", { reply_markup: kb });
    }
  }
  if (st.step === "depwait" && !msg.photo && !msg.document) {
    return send(id, "👆 Pay using the QR above, then tap <b>✅ I Have Paid</b> (or ❌ Cancel).");
  }

  /* user: payment screenshot for MRK */
  if (st.step === "shot" || st.step === "depwait") {
    if (!msg.photo && !msg.document) return send(id, "📸 Please send the payment screenshot, or /cancel.");
    delete state[id];
    const o = { id: Date.now().toString(36), type: "coins", userId: u.id, inr: st.pack.inr, coins: st.pack.coins, status: "pending", createdAt: Date.now(), handledAt: 0, handledBy: 0 };
    orders[o.id] = o;
    for (const a of ADMINS) {
      await bot.copyMessage(a, id, msg.message_id).catch(() => {});
      await send(a, "💳 <b>Coin purchase #" + o.id + "</b>\nFrom: " + esc(u.name) + " — <code>" + u.id + "</code>\nPack: ₹" + o.inr + " → " + o.coins + " MRK", {
        reply_markup: { inline_keyboard: [[{ text: "✅ Approve", callback_data: "ord:ok:" + o.id }, { text: "❌ Reject", callback_data: "ord:no:" + o.id }]] },
      }).catch(() => {});
    }
    return send(id, "✅ Screenshot received. You’ll get your MRK once an admin verifies it.", MENU);
  }

  /* admin: restore database */
  if (st.step === "restore") {
    if (!msg.document) return send(id, "📎 Send the database.json file, or /cancel.");
    delete state[id];
    try {
      await send(id, "⏳ Restoring…");
      const link = await bot.getFileLink(msg.document.file_id);
      const res = await fetch(link);
      const data = await res.json();
      await applyData(data);
      logAudit(id, "restore database", msg.document.file_name || "");
      flush();
      return send(id, "✅ <b>Restored.</b>\n👥 Users: " + Object.keys(users).length + "\n🤖 Child bots: " + Object.keys(bots).length + " (running " + Object.keys(running).length + ")\n🧾 Orders: " + Object.keys(orders).length, ADMIN_KB);
    } catch (e) {
      return send(id, "❌ Restore failed: " + esc(e.message), ADMIN_KB);
    }
  }

  /* admin: broadcast */
  if (st.step === "broadcast") {
    delete state[id];
    const list = Object.values(users).filter((x) => !x.banned);
    await send(id, "📢 Sending to " + list.length + " users…");
    let ok = 0, fail = 0;
    for (const x of list) {
      try { await bot.copyMessage(x.id, id, msg.message_id); ok++; } catch (e) { fail++; if (/403/.test(e.message)) { x.blocked = true; x.blockedAt = Date.now(); } }
      await sleep(50);
    }
    logAudit(id, "broadcast", ok + " ok / " + fail + " failed");
    return send(id, "✅ Broadcast done.\nDelivered: <b>" + ok + "</b>\nFailed: <b>" + fail + "</b>", ADMIN_KB);
  }

  /* admin: find user */
  if (st.step === "find") {
    delete state[id];
    const q = text.replace("@", "").toLowerCase();
    const t = Object.values(users).find((x) => String(x.id) === q || (x.username || "").toLowerCase() === q);
    if (!t) return send(id, "❌ User not found.", ADMIN_KB);
    adminCtx[id] = t.id;
    return send(id, userCard(t), USER_KB);
  }

  /* admin: add / deduct coins */
  if (st.step === "amount") {
    delete state[id];
    const amt = parseFloat(text);
    const t = users[st.uid];
    if (!t || !(amt > 0)) return send(id, "❌ Invalid amount.", USER_KB);
    addCoins(t, st.sign * amt, st.sign > 0 ? "Added by admin" : "Deducted by admin");
    logAudit(id, st.sign > 0 ? "add coins" : "deduct coins", t.id + " " + amt);
    send(t.id, (st.sign > 0 ? "🟢 +" : "🔴 -") + amt + " MRK " + (st.sign > 0 ? "added to" : "deducted from") + " your account by admin.").catch(() => {});
    return send(id, "✅ Done.\n\n" + userCard(t), USER_KB);
  }
}

/* BUTTON CLICKS */
bot.on("callback_query", async (q) => {
  let answered = false;
  const alert = (t) => {
    answered = true;
    return bot.answerCallbackQuery(q.id, { text: t, show_alert: true }).catch(() => {});
  };
  try {
    await handleCallback(q, alert);
  } catch (e) {
    console.log("Callback error:", e.message);
  }
  if (!answered) bot.answerCallbackQuery(q.id).catch(() => {});
});

async function handleCallback(q, alert) {
  if (!q.message || !q.data) return;
  const [group, a, b, c] = q.data.split(":");
  const id = q.message.chat.id;
  const mid = q.message.message_id;
  const u = getUser(q.from);
  const edit = (text, kb) => bot.editMessageText(text, { chat_id: id, message_id: mid, ...HTML, reply_markup: kb }).catch(() => {});

  if (u.banned) return alert("Banned");
  if (group === "ord" && !isAdmin(u.id)) return alert("Admins only");

  /* joined community */
  if (group === "join") {
    if (await hasJoined(u.id)) {
      ensureWelcome(u);
      bot.deleteMessage(id, mid).catch(() => {});
      return sendWelcome(id);
    }
    return alert("You haven’t joined (or requested to join) yet.");
  }

  // FORCE-JOIN GATE for every button
  if (!(await hasJoined(u.id))) return alert("🔒 Join our community first, then send /start.");
  ensureWelcome(u);

  /* admin: child bots (list / view / start / stop) */
  if (group === "adm") {
    if (!isAdmin(u.id)) return alert("Admins only");
    if (a === "list") {
      const pg = clampPage(b);
      return edit(childBotsText(pg), childBotsKb(pg));
    }
    const bt = bots[b];
    if (!bt) return alert("Bot not found");
    if (a === "toggle") {
      if (running[bt.id]) { stopChild(bt.id); bt.active = false; } else { bt.active = true; startChild(bt); }
      logAudit(u.id, running[bt.id] ? "stop child bot" : "start child bot", "@" + bt.username);
    }
    return edit(adminBotCard(bt), adminBotKb(bt));
  }

  /* guide */
  if (group === "gd") {
    if (a === "close") return bot.deleteMessage(id, mid).catch(() => {});
    if (a === "create") return ACTIONS["➕ Create New Bot"](q.message, u);
    if (a === "home") return edit(GUIDE_HOME, guideKb());
    if (GUIDE[a]) return edit(GUIDE[a], { inline_keyboard: [[{ text: "⬅️ Back to Guide", callback_data: "gd:home" }]] });
    return;
  }

  /* refer & earn (inline, under Claim Free Coins) */
  if (group === "ref") {
    const link = referLink(u);
    return send(id, referText(u), {
      reply_markup: {
        inline_keyboard: [[{ text: "📤 Share Link", url: "https://t.me/share/url?url=" + encodeURIComponent(link) + "&text=" + encodeURIComponent("Join MARK Builder Bot and earn free MRK coins!") }]],
      },
    });
  }

  /* coin history (inline, under Claim Free Coins) */
  if (group === "hist") return send(id, historyText(u));

  /* account */
  if (group === "acc") {
    if (a === "cur") u.currency = u.currency === "INR" ? "USD" : "INR";
    return edit(accountText(u), accountKb(u));
  }

  /* create bot */
  if (group === "new") {
    if (a === "request") {
      state[id] = { step: "request" };
      return send(id, "📝 <b>Request New Bot</b>\n\nSend all details required to own and create your bot (features, flow, budget). /cancel to abort.");
    }
    if (a === "back") {
      bot.deleteMessage(id, mid).catch(() => {});
      return ACTIONS["➕ Create New Bot"](q.message, u);
    }
    if (a === "go") {
      if (!TYPES[b]) return;
      if (u.coins < BOT_COST) return alert("You need " + BOT_COST + " MRK. Claim free coins or buy MRK.");
      state[id] = { step: "token", type: b };
      return send(id,
        "🤖 <b>NEW " + TYPES[b].label.replace(/^\S+\s/, "").toUpperCase() + " SETUP</b>\n──────────────────\n" +
        "1️⃣ Open @BotFather\n2️⃣ Send /newbot\n3️⃣ Set name &amp; username\n4️⃣ Copy the <b>API Token</b> and paste it here\n\n" +
        "🔴 Send /cancel to abort.");
    }
    // a bot type was tapped: show its setup screen (photo + caption)
    if (!SETUP[a]) return;
    bot.deleteMessage(id, mid).catch(() => {});
    return sendSetup(id, a);
  }

  /* manage bots */
  if (group === "mb") {
    if (a === "list") return edit(manageText(u.id), manageKb(u.id));
    const bt = bots[b];
    if (!bt || (bt.ownerId !== u.id && !isAdmin(u.id))) return alert("Bot not found");
    if (a === "view") return edit(botCard(bt), botKb(bt));
    if (a === "toggle") {
      if (running[bt.id]) { stopChild(bt.id); bt.active = false; } else { bt.active = true; startChild(bt); }
      return edit(botCard(bt), botKb(bt));
    }
    if (a === "del") {
      return edit("🗑 Delete <b>@" + esc(bt.username) + "</b>? This cannot be undone.", {
        inline_keyboard: [[{ text: "✅ Yes, delete", callback_data: "mb:yes:" + bt.id }, { text: "↩️ No", callback_data: "mb:view:" + bt.id }]],
      });
    }
    if (a === "yes") {
      stopChild(bt.id);
      deletedBots[bt.id] = { ...bt, deletedAt: Date.now() }; // archived in database.json
      delete bots[bt.id];
      logAudit(u.id, "delete bot", "@" + bt.username);
      return edit(manageText(u.id), manageKb(u.id));
    }
    return;
  }

  /* deposit buttons under the QR */
  if (group === "dep") {
    if (a === "cancel") {
      delete state[id];
      bot.editMessageCaption("❌ Deposit cancelled.", { chat_id: id, message_id: mid }).catch(() => {});
      return send(id, "✅ Cancelled.", MENU);
    }
    if (a === "paid") {
      const st = state[id];
      if (!st || !st.pack) return alert("Session expired. Open 💳 Buy MRK again.");
      state[id] = { step: "shot", pack: st.pack };
      return send(id, "📸 Now upload the <b>payment screenshot</b> of ₹" + st.pack.inr + ".\n/cancel to abort.");
    }
    return;
  }

  /* hosting: a=action b=type c=plan */
  if (group === "host") {
    // 2 plan buttons side by side, the 3rd on its own line
    const planBtn = (k) => ({ text: PLANS[k].icon + " " + PLANS[k].name + " — ₹" + PLANS[k].inr, callback_data: "host:ask:" + b + ":" + k });
    const plansKb = { inline_keyboard: [[planBtn("d"), planBtn("m")], [planBtn("p")]] };
    if (a === "plans") {
      return edit(
        "🖥 <b>HOST YOUR " + HOST[b].replace(/^\S+\s/, "").toUpperCase() + "</b>\n──────────────────\n" +
        "Pick the plan that fits you 👇\n\n" +
        Object.keys(PLANS).map((k) => PLANS[k].icon + " <b>" + PLANS[k].name + "</b> — ₹" + PLANS[k].inr + " (" + mrk(PLANS[k].inr) + " MRK)").join("\n") +
        "\n\n💼 Your balance: <b>" + u.coins.toFixed(2) + " MRK</b>\n<i>Need more MRK? Use 💳 Buy MRK.</i>", plansKb);
    }
    const plan = PLANS[c];
    if (!plan) return;
    const cost = mrk(plan.inr);
    if (a === "ask") {
      return edit(
        "🧾 <b>CONFIRM HOSTING ORDER</b>\n──────────────────\n" +
        "📦 <b>Service:</b> " + HOST[b] + "\n" +
        "⏳ <b>Plan:</b> " + plan.icon + " " + plan.name + "\n" +
        "💰 <b>Price:</b> ₹" + plan.inr + " = <b>" + cost + " MRK</b>\n" +
        "💼 <b>Your balance:</b> " + u.coins.toFixed(2) + " MRK\n──────────────────\n" +
        "📨 After paying, you send your files &amp; details and our team sets everything up for you.", {
        inline_keyboard: [[{ text: "✅ Pay with MRK", callback_data: "host:buy:" + b + ":" + c }, { text: "↩️ Back", callback_data: "host:plans:" + b }]],
      });
    }
    if (a === "buy") {
      if (u.coins < cost) return alert("Not enough MRK. You need " + cost + ". Use 💳 Buy MRK.");
      addCoins(u, -cost, "Hosting " + HOST[b] + " " + plan.name);
      const o = { id: Date.now().toString(36), type: "host", userId: u.id, host: b, plan: c, inr: plan.inr, status: "paid", createdAt: Date.now(), handledAt: 0 };
      orders[o.id] = o;
      state[id] = { step: "hostinfo", orderId: o.id, n: 0 };
      edit("✅ <b>Payment successful!</b>\n──────────────────\n📦 " + HOST[b] + " hosting — " + plan.icon + " " + plan.name + "\n💸 Paid: <b>" + cost + " MRK</b>\n🧾 Order: <code>#" + o.id + "</code>");
      return send(id,
        "📨 <b>Send your details now</b>\n──────────────────\n" +
        "Please send everything we need to set up your hosting:\n" +
        "┣ 🌐 Domain name (if any)\n┣ 📁 Code / project files\n┣ 🔗 Repo link\n┣ 🔑 Bot token (for bots)\n┗ 🧰 Language / framework\n\n" +
        "You can send <b>multiple files one by one</b>. Tap <b>✅ Done</b> when you have sent everything.\n\n" +
        "<i>/cancel to skip and send later via support.</i>", HOST_KB);
    }
    return;
  }

  /* admin: approve / reject coin orders */
  if (group === "ord") {
    const o = orders[b];
    if (!o || o.status !== "pending") return alert("Already handled");
    const t = users[o.userId];
    if (a === "ok") {
      o.status = "approved";
      addCoins(t, o.coins, "Purchased ₹" + o.inr);
      send(t.id, "✅ Payment approved! <b>" + o.coins + " MRK</b> added.\nBalance: <b>" + t.coins.toFixed(2) + " MRK</b>").catch(() => {});
    } else {
      o.status = "rejected";
      send(t.id, "❌ Your payment #" + o.id + " was rejected. Contact " + SUPPORT + " if this is a mistake.").catch(() => {});
    }
    o.handledAt = Date.now();
    o.handledBy = u.id;
    logAudit(u.id, "order " + o.status, o.id);
    edit("Order #" + o.id + ": <b>" + o.status.toUpperCase() + "</b>");
    return;
  }
}

/* ====================================================================
   CHILD BOTS  (refer & earn bots created by users, with owner admin panel)
   ==================================================================== */
const credit = (u, a) => { u.bal = Math.round((u.bal + a) * 100) / 100; };
const money = (r, n) => (r.type === "crypto" ? n.toFixed(2) + " USDT" : "₹" + n.toFixed(2));
const mask = (s) => (s && s.length > 6 ? s.slice(0, 3) + "****" + s.slice(-3) : "****");
const pick = (r, t) => {
  const q = String(t || "").trim().replace("@", "").toLowerCase();
  return Object.values(r.users).find((x) => String(x.id) === q || (x.username || "").toLowerCase() === q);
};
const nums = (t) => (String(t).match(/-?\d+(\.\d+)?/g) || []).map(Number);

function newChildUser(from) {
  const now = Date.now();
  return {
    id: from.id, name: from.first_name || "User", username: from.username || "", bal: 0, refBy: 0, refPaid: false,
    refs: 0, joined: now, firstSeen: now, lastSeen: now, lastClaim: 0, link: "", banned: false, wBan: false, verified: false, verifiedAt: 0, paid: 0, st: null,
  };
}

/* ---- /builder command text (your details, shown in every child bot) ---- */
function builderText() {
  return (
    "🛠 <b>Builder Details</b>\n──────────────────\n" +
    "✨ This bot was created with <b>MARK Builder Bot</b>\n" +
    "👤 Builder: <b>" + esc(BUILDER_NAME) + "</b>\n" +
    (makerName ? "🤖 Builder Bot: " + esc(makerName) + "\n" : "") +
    "💬 Support: " + esc(SUPPORT) + "\n" +
    "📢 Community: " + esc(channelUrl()) + "\n\n" +
    "➕ Want your own bot? Open the builder bot and create one — no coding needed."
  );
}
function builderKb() {
  const rows = [];
  if (makerName) rows.push([{ text: "🤖 Create Your Own Bot", url: "https://t.me/" + makerName.replace("@", "") }]);
  rows.push([{ text: "💬 Contact Support", url: "https://t.me/" + SUPPORT.replace("@", "") }]);
  if (CHANNEL) rows.push([{ text: "📢 Join Community", url: channelUrl() }]);
  return { inline_keyboard: rows };
}
const isBuilderCmd = (t) => /^\/builder(@\w+)?$/i.test(t);

/* ---- owner admin panel (reply keyboard, mirrors the reference screenshots) ---- */
const PB = {
  bot: (r) => "🤖 Bot: " + (r.cfg.botOn ? "🟢 Active" : "🔴 Off"),
  wd: (r) => "💸 Withdraw: " + (r.cfg.wdOn ? "🟢 Allowed" : "🔴 Closed"),
  verify: () => "🛡 Verification Mode",
  chan: () => "📢 Force Channels",
  payout: () => "🧾 Payout Channel",
  country: (r) => "🌍 Country: " + (r.cfg.country ? "+" + r.cfg.country : "ALL"),
  refer: () => "💰 Refer Bonus",
  limits: () => "💳 W/D Limits",
  bonus: () => "🎁 Bonus Setup",
  tax: () => "📉 W/D Tax",
  minrefs: () => "👥 Min Refers Need For Payout",
  ban: () => "⛔ Ban User",
  unban: () => "✅ Unban User",
  wban: () => "💼 Ban Wallet",
  unwban: () => "🔓 Unban Wallet",
  funds: () => "💵 Add Funds",
  bc: () => "📡 Broadcast",
  dm: () => "✉️ Direct Msg",
  reset: () => "💳 Reset All Balances",
  offtext: () => "📝 Bot Off Text",
  wdoff: () => "📝 W/D Off Text",
  stats: () => "📈 Bot Statistics",
  details: () => "🔍 User Details",
  gift: () => "🎁 Gift Codes",
  home: () => "🏠 User Menu",
};
const PANEL_ROWS = [
  ["bot", "wd"], ["verify"], ["chan", "payout"], ["country"], ["refer", "limits"], ["bonus", "tax"], ["minrefs"],
  ["ban", "unban"], ["wban", "unwban"], ["funds"], ["bc", "dm"], ["reset"], ["offtext", "wdoff"], ["stats", "details"], ["gift"], ["home"],
];
const panelKb = (r) => ({ keyboard: PANEL_ROWS.map((row) => row.map((k) => ({ text: PB[k](r) }))), resize_keyboard: true });

function panelText(r, from) {
  const c = r.cfg;
  const dot = (b) => (b ? "🟢" : "🔴");
  return (
    "🆓 <b>BASIC PANEL</b>\n\n👋 Hello, " + esc(from.first_name) + "!\nWelcome to your Live Bot Dashboard.\n\n" +
    "⚙️ <b>SYSTEM STATUS</b>\n🤖 Bot Mode: " + dot(c.botOn) + (c.botOn ? " Active" : " Off") +
    "\n💸 Withdrawals: " + dot(c.wdOn) + (c.wdOn ? " Allowed" : " Closed") +
    "\n🛡 Verification: <code>" + (c.verify ? "Contact Check" : "Off") + "</code>" +
    "\n🌍 Country Lock: <code>" + (c.country ? "+" + c.country : "None") + "</code>\n\n" +
    "💰 <b>ECONOMY &amp; REWARDS</b>\n👥 Refer Bonus: <code>" + c.referMin + " - " + c.referMax + "</code>" +
    "\n🎁 Daily Bonus: <code>" + c.daily + "</code>\n📉 Withdraw Tax: " + c.wdTax + "%\n\n" +
    "💳 <b>WITHDRAWAL SETTINGS</b>\n🏦 Limits (Min-Max): <code>" + c.wdMin + " - " + c.wdMax + "</code> <i>(max 0 = no limit)</i>" +
    "\n📈 Min Refers Needed: " + c.minRefs + "\n📢 Payouts: " + (c.payoutChat ? esc(c.payoutChat) : "Not Set") + "\n\n" +
    "🔌 GATEWAY: <code>Manual Payment</code>\n\n🛠 Maker: " + esc(makerName || "@" + SUPPORT.replace("@", ""))
  );
}

function childStats(r) {
  const list = Object.values(r.users);
  const pend = Object.values(r.wds).filter((w) => w.status === "pending").length;
  return "📈 <b>Bot Statistics</b>\n\n👥 Users: <b>" + list.length + "</b>\n✅ Verified: <b>" + list.filter((x) => x.verified).length +
    "</b>\n🚫 Banned: <b>" + list.filter((x) => x.banned).length + "</b>\n💰 Total balances: <b>" + money(r, list.reduce((s, x) => s + x.bal, 0)) +
    "</b>\n💸 Total paid: <b>" + money(r, list.reduce((s, x) => s + x.paid, 0)) + "</b>\n⏳ Pending withdrawals: <b>" + pend + "</b>";
}

function childCard(r, t) {
  return "👤 <b>" + esc(t.name) + "</b> " + (t.username ? "(@" + esc(t.username) + ")" : "") + "\n🆔 <code>" + t.id + "</code>\n💰 " + money(r, t.bal) +
    "\n👥 Refers: " + t.refs + "\n💸 Paid: " + money(r, t.paid) + "\n🔗 Linked: " + (t.link ? "<code>" + esc(t.link) + "</code>" : "No") +
    "\n🚫 Banned: " + (t.banned ? "Yes" : "No") + "  |  💼 Wallet ban: " + (t.wBan ? "Yes" : "No") +
    "\n🕒 Joined: " + new Date(t.joined).toISOString().replace("T", " ").slice(0, 16) + " UTC\n👀 Last seen: " + ago(t.lastSeen || t.joined);
}

const flag = (key, val, label) => (r, t) => {
  const x = pick(r, t);
  if (!x) return "❌ User not found.";
  x[key] = val;
  return "✅ " + label + ": " + esc(x.name) + " (<code>" + x.id + "</code>)";
};

// toggles / instant actions (return text to show, or nothing to re-show the panel)
const PA = {
  bot: (r) => { r.cfg.botOn = !r.cfg.botOn; },
  wd: (r) => { r.cfg.wdOn = !r.cfg.wdOn; },
  verify: (r) => { r.cfg.verify = !r.cfg.verify; },
  stats: (r) => childStats(r),
};

// actions that ask the owner for input: [prompt, handler(rec, text, msg, cb) -> reply text]
const ASKS = {
  chan: ["📢 <b>Add channel(s)</b>\nSend <code>@channel</code> usernames or <code>-100…</code> chat ids (several allowed).\nFor a private channel send the id and then its invite link, e.g. <code>-1001234567890 https://t.me/+AbCd</code>\n\n<i>Add this bot as <b>admin</b> there (with “Invite users” right). Members AND users who sent a join request are accepted.</i>", async (r, t, m, cb) => {
    const toks = t.split(/[\s,]+/).filter(Boolean);
    const added = [], bad = [], warn = [], nolink = [];
    if (!r.chMeta) r.chMeta = {};
    let last = null;
    for (const raw of toks) {
      if (/^https?:\/\/t\.me\/(\+|joinchat\/)/i.test(raw)) { // invite link belongs to the channel id before it
        if (last) r.chMeta[last] = { ...(r.chMeta[last] || {}), url: raw };
        continue;
      }
      const x = raw.replace(/^https?:\/\/t\.me\//i, "").replace(/\/+$/, "");
      const ch = /^-100\d+$/.test(x) ? x : "@" + x.replace(/^@/, "");
      if (!/^(@\w{4,}|-100\d+)$/.test(ch)) { bad.push(raw); last = null; continue; }
      last = ch;
      if (r.cfg.channels.some((z) => z.toLowerCase() === ch.toLowerCase())) continue;
      if (r.cfg.channels.length >= 10) { bad.push(raw + " (max 10)"); continue; }
      r.cfg.channels.push(ch);
      added.push(ch);
    }
    for (const ch of added) {
      try {
        const mm = await cb.getChatMember(ch, Number(r.id));
        if (!(mm.status === "administrator" || mm.status === "creator")) warn.push(ch);
      } catch (e) { warn.push(ch); }
      const info = await chanLink(r, cb, ch);
      if (!info.url) nolink.push(ch);
    }
    let out = added.length ? "✅ Added: " + added.map(esc).join(", ") : "ℹ️ No new channel added.";
    if (warn.length) out += "\n⚠️ Make this bot <b>admin</b> in: " + warn.map(esc).join(", ");
    if (nolink.length) out += "\nℹ️ No join link found for: " + nolink.map(esc).join(", ") + " — send the id followed by its invite link.";
    if (bad.length) out += "\n❌ Invalid: " + bad.map(esc).join(", ");
    return out;
  }],
  payout: ["🧾 Send the payout log channel (<code>@channel</code> or chat id; bot must be admin), or <code>none</code>.", (r, t) => {
    r.cfg.payoutChat = /^none$/i.test(t) ? "" : t;
    return "✅ Payout channel: " + (r.cfg.payoutChat ? esc(r.cfg.payoutChat) : "Not set");
  }],
  country: ["🌍 Send the allowed country dial code (e.g. <code>91</code> or <code>1</code>), or <code>all</code>.\n<i>Enforced when 🛡 Verification Mode is ON.</i>", (r, t) => {
    if (/^(all|none)$/i.test(t)) { r.cfg.country = ""; return "✅ Country lock removed."; }
    const d = t.replace(/\D/g, "");
    if (!d) return "❌ Send digits like 91.";
    r.cfg.country = d;
    return "✅ Country lock: +" + d + (r.cfg.verify ? "" : "\n⚠️ Turn on 🛡 Verification Mode to enforce it.");
  }],
  refer: ["💰 Send refer bonus as <code>MIN MAX</code> (e.g. <code>1 3</code>) or one number.", (r, t) => {
    const n = nums(t);
    if (!n.length || n[0] < 0) return "❌ Invalid.";
    let lo = n[0], hi = n.length > 1 ? n[1] : n[0];
    if (hi < lo) [lo, hi] = [hi, lo];
    r.cfg.referMin = lo; r.cfg.referMax = hi;
    return "✅ Refer bonus: " + lo + " - " + hi;
  }],
  limits: ["💳 Send withdraw limits as <code>MIN MAX</code> (MAX 0 = no limit).", (r, t) => {
    const n = nums(t);
    if (n.length < 2 || n[0] < 0 || n[1] < 0) return "❌ Format: MIN MAX";
    r.cfg.wdMin = n[0]; r.cfg.wdMax = n[1];
    return "✅ Limits: " + n[0] + " - " + n[1];
  }],
  bonus: ["🎁 Send the <b>daily bonus</b> amount (claimable every 24h).", (r, t) => {
    const n = nums(t)[0];
    if (!(n >= 0)) return "❌ Invalid.";
    r.cfg.daily = n;
    return "✅ Daily bonus: " + n;
  }],
  tax: ["📉 Send withdraw tax percent (0-100).", (r, t) => {
    const n = nums(t)[0];
    if (!(n >= 0 && n <= 100)) return "❌ Send a number from 0 to 100.";
    r.cfg.wdTax = n;
    return "✅ Withdraw tax: " + n + "%";
  }],
  minrefs: ["👥 Send the minimum referrals needed to withdraw.", (r, t) => {
    const n = Math.floor(nums(t)[0]);
    if (!(n >= 0)) return "❌ Invalid.";
    r.cfg.minRefs = n;
    return "✅ Min refers: " + n;
  }],
  ban: ["⛔ Send the user ID or @username to <b>ban</b>:", flag("banned", true, "Banned")],
  unban: ["✅ Send the user ID or @username to <b>unban</b>:", flag("banned", false, "Unbanned")],
  wban: ["💼 Send the user ID or @username to <b>block withdrawals</b>:", flag("wBan", true, "Wallet banned")],
  unwban: ["🔓 Send the user ID or @username to <b>allow withdrawals</b>:", flag("wBan", false, "Wallet unbanned")],
  funds: ["💵 Send <code>USERID AMOUNT</code> (negative amount deducts):", (r, t, m, cb) => {
    const p = t.split(/\s+/);
    const x = pick(r, p[0]);
    const a = parseFloat(p[1]);
    if (!x || isNaN(a)) return "❌ Format: USERID AMOUNT";
    credit(x, a);
    if (x.bal < 0) x.bal = 0;
    cb.sendMessage(x.id, (a >= 0 ? "🟢 +" : "🔴 ") + money(r, a) + " " + (a >= 0 ? "added to" : "deducted from") + " your balance by admin.").catch(() => {});
    return "✅ Done. New balance of " + esc(x.name) + ": " + money(r, x.bal);
  }],
  bc: ["📡 Send the message to broadcast (text, photo, anything).", async (r, t, m, cb) => {
    let ok = 0;
    for (const x of Object.values(r.users)) {
      if (x.banned) continue;
      try { await cb.copyMessage(x.id, m.chat.id, m.message_id); ok++; } catch (e) {}
      await sleep(50);
    }
    return "✅ Broadcast delivered to " + ok + " users.";
  }],
  dm: ["✉️ Send <code>USERID your message</code>:", (r, t, m, cb) => {
    const i = t.indexOf(" ");
    const x = i > 0 ? pick(r, t.slice(0, i)) : null;
    if (!x) return "❌ Format: USERID message";
    cb.sendMessage(x.id, "📩 <b>Message from admin</b>\n\n" + esc(t.slice(i + 1)), HTML).catch(() => {});
    return "✅ Sent to " + esc(x.name);
  }],
  reset: ["💳 This sets <b>every</b> user's balance to 0. Send <code>YES</code> to confirm.", (r, t) => {
    if (t.toUpperCase() !== "YES") return "↩️ Cancelled.";
    Object.values(r.users).forEach((x) => { x.bal = 0; });
    return "✅ All balances reset.";
  }],
  offtext: ["📝 Send the text users see when the bot is OFF.", (r, t) => { if (!t) return "❌ Send text."; r.cfg.offText = t; return "✅ Saved."; }],
  wdoff: ["📝 Send the text users see when withdrawals are CLOSED.", (r, t) => { if (!t) return "❌ Send text."; r.cfg.wdOffText = t; return "✅ Saved."; }],
  details: ["🔍 Send the user ID or @username:", (r, t) => { const x = pick(r, t); return x ? childCard(r, x) : "❌ User not found."; }],
  gift: [null, (r, t) => {
    const p = t.split(/\s+/);
    const code = (p[0] || "").toUpperCase();
    const amt = parseFloat(p[1]);
    const max = p[2] ? Math.floor(Number(p[2])) : 1;
    if (!/^[A-Z0-9]{3,20}$/.test(code) || !(amt > 0) || !(max > 0)) return "❌ Format: CODE AMOUNT USES (e.g. WIN50 5 10)";
    r.codes[code] = { amount: amt, max: max, by: [], log: [], createdAt: Date.now() };
    return "✅ Code <code>" + code + "</code> = " + money(r, amt) + " × " + max + " uses.";
  }],
};

function askPrompt(r, k) {
  if (k !== "gift") return ASKS[k][0];
  const list = Object.keys(r.codes).slice(0, 10).map((c) => "• <code>" + c + "</code> " + money(r, r.codes[c].amount) + " (" + r.codes[c].by.length + "/" + r.codes[c].max + ")").join("\n");
  return "🎁 Send <code>CODE AMOUNT USES</code> to create a gift code (e.g. <code>WIN50 5 10</code>).\n\n" + (list || "No codes yet.");
}

// join link + title of a force-join channel (cached). Public channels use t.me/username, private ones use their invite link.
async function chanLink(rec, cb, ch) {
  if (!rec.chMeta) rec.chMeta = {};
  const info = rec.chMeta[ch] || (rec.chMeta[ch] = {});
  if (ch.startsWith("@")) { info.url = info.url || "https://t.me/" + ch.slice(1); info.title = ch; return info; }
  if (info.url && info.title) return info;
  try {
    const chat = await cb.getChat(ch);
    info.title = chat.title || info.title || "Channel";
    if (!info.url) {
      if (chat.username) info.url = "https://t.me/" + chat.username;
      else if (chat.invite_link) info.url = chat.invite_link;
    }
  } catch (e) {}
  if (!info.url) {
    try { const l = await cb.createChatInviteLink(ch, { name: "Force join" }); info.url = l.invite_link; } catch (e) {}
  }
  return info;
}
const chanName = (r, ch) => (ch.startsWith("@") ? ch : (r.chMeta && r.chMeta[ch] && r.chMeta[ch].title) || "Channel");

function chanPanelText(r) {
  const list = r.cfg.channels;
  return "📢 <b>Force Join Channels</b>\n──────────────────\n" +
    (list.length ? list.map((ch, i) => (i + 1) + ". " + esc(chanName(r, ch)) + (ch.startsWith("@") ? "" : " <code>" + esc(ch) + "</code>")).join("\n") : "No channels added yet.") +
    "\n\n<i>Tap 🗑 to remove a channel or ➕ to add one. Members AND users who sent a join request are accepted.</i>";
}
function chanPanelKb(r) {
  const rm = r.cfg.channels.map((ch) => ({ text: "🗑 " + chanName(r, ch).slice(0, 20), callback_data: "fc:rm:" + ch }));
  const rows = [];
  for (let i = 0; i < rm.length; i += 2) rows.push(rm.slice(i, i + 2));
  rows.push([{ text: "➕ Add Channel", callback_data: "fc:add" }]);
  return { inline_keyboard: rows };
}

async function ownerHandle(rec, cb, m, text) {
  const uid = rec.ownerId;
  const say = (t, extra) => cb.sendMessage(uid, t, { ...HTML, ...extra });
  const kb = { reply_markup: panelKb(rec) };

  if (text.startsWith("/start")) { delete rec.st[uid]; return false; }
  if (text === "/cancel") { delete rec.st[uid]; await say("✅ Cancelled.", kb); return true; }
  if (text === "/admin" || text === "/adminhelp" || text === "👑 Admin Panel") {
    delete rec.st[uid];
    await say(panelText(rec, m.from), kb);
    return true;
  }

  const key = Object.keys(PB).find((k) => PB[k](rec) === text);
  if (key) {
    delete rec.st[uid];
    if (key === "home") { await childHome(rec, cb, rec.users[uid]); return true; }
    if (key === "chan") { await say(chanPanelText(rec), { reply_markup: chanPanelKb(rec) }); return true; }
    if (PA[key]) { const out = PA[key](rec); await say(out || panelText(rec, m.from), kb); return true; }
    if (ASKS[key]) {
      rec.st[uid] = { step: key };
      await say(askPrompt(rec, key) + "\n\n/cancel to abort.", kb);
      return true;
    }
  }

  const st = rec.st[uid];
  if (st && ASKS[st.step]) {
    delete rec.st[uid];
    const out = await ASKS[st.step][1](rec, text, m, cb);
    await say(out, kb);
    if (st.step === "chan") await say(chanPanelText(rec), { reply_markup: chanPanelKb(rec) });
    return true;
  }
  return false;
}

/* ---- user side of a child bot ---- */
// user buttons are a REPLY KEYBOARD; only the force-join / community buttons stay inline
const KB = {
  upi: [
    [["💰 Balance", "bal"], ["🎀 Refer & Earn", "ref"]],
    [["🎁 Daily Bonus", "daily"], ["🎟 Gift Code", "gift"]],
    [["🚀 Withdraw", "wd"], ["🔗 Link UPI", "link"]],
  ],
  crypto: [ // like crypto.jpg (3rd item = button colour)
    [["💰 Balance", "bal", "primary"]],
    [["🎁 Referral", "ref", "success"], ["🎟 Gift Code", "gift", "primary"]],
    [["🏛 Withdraw", "wd", "danger"]],
  ],
  redeem: [ // like redeem.jpg
    [["👤 Account", "bal"]],
    [["🔗 Invite Link", "ref"], ["💸 Extra Cash", "daily"]],
    [["🎟 Redeem", "gift"]],
  ],
};
// labels of older keyboards (users who have not pressed /start since the update) keep working
const LEGACY = { "💰 Balance": "bal", "🎀 Refer & Earn": "ref", "🎁 Daily Bonus": "daily", "🎟 Gift Code": "gift", "🚀 Withdraw": "wd", "🔗 Link UPI": "link", "🔗 Link Wallet": "link" };

function childHomeKb(rec, isOwner) {
  const rows = (KB[rec.type] || KB.upi).map((row) => row.map((b) => (BTN_COLORS && b[2] ? { text: b[0], style: b[2] } : { text: b[0] })));
  if (isOwner) rows.push([{ text: "👑 Admin Panel" }]);
  return { keyboard: rows, resize_keyboard: true };
}

function childBtnAction(rec, text) {
  for (const row of KB[rec.type] || []) for (const b of row) if (b[0] === text) return b[1];
  return LEGACY[text] || null;
}

async function childHome(rec, cb, u) {
  const c = rec.cfg;
  const isOwner = u.id === rec.ownerId;
  if (isOwner && !rec.panelShown) {
    // first time the owner opens the bot: show the admin panel
    rec.panelShown = true;
    return cb.sendMessage(u.id, panelText(rec, { first_name: u.name }), { ...HTML, reply_markup: panelKb(rec) });
  }
  // referral reward is paid once the new user has passed verification + force-join
  if (!isOwner && u.refBy && !u.refPaid) {
    u.refPaid = true;
    const r = rec.users[u.refBy];
    if (r && !r.banned) {
      const amt = rand2(c.referMin, c.referMax);
      credit(r, amt);
      r.refs++;
      cb.sendMessage(r.id, "🎉 New referral! <b>+" + money(rec, amt) + "</b>", HTML).catch(() => {});
    }
  }
  // no stats / extras: just a short greeting with the menu keyboard
  const text = c.welcome ? esc(c.welcome) + "\n\n👇 Choose an option" : "👋 <b>Welcome, " + esc(u.name) + "!</b>\n👇 Choose an option below.";
  return cb.sendMessage(u.id, text, { ...HTML, reply_markup: childHomeKb(rec, isOwner) });
}

// member OR join-request counts as joined. If the bot can't check a channel, users are blocked and the owner is warned.
async function childJoined(rec, cb, uid) {
  if (!rec.warned) rec.warned = {};
  for (const ch of rec.cfg.channels) {
    let inside = false;
    try {
      const mm = await cb.getChatMember(ch, uid);
      inside = isInside(mm);
      delete rec.warned[ch];
    } catch (e) {
      if (!rec.warned[ch]) {
        rec.warned[ch] = true;
        cb.sendMessage(rec.ownerId, "⚠️ <b>Force-join problem</b>\nI can't check <code>" + esc(ch) + "</code>. Add this bot as <b>admin</b> there (with “Invite users” right if the channel uses join requests). Until then users are blocked.", HTML).catch(() => {});
      }
    }
    if (!inside && !hasRequest(rec.joinReq, ch, uid)) return false;
  }
  return true;
}

// returns the user if allowed through, otherwise null (and tells the user why)
async function childGate(rec, cb, from, m) {
  const uid = from.id, c = rec.cfg, isOwner = uid === rec.ownerId;
  const u = rec.users[uid] || (rec.users[uid] = newChildUser(from));
  const say = (t, x) => cb.sendMessage(uid, t, { ...HTML, ...x });
  if (u.banned) { await say("🚫 You are banned."); return null; }
  if (isOwner) return u;
  if (!c.botOn) { await say(esc(c.offText)); return null; }
  if (c.verify && !u.verified) {
    if (m && m.contact && m.contact.user_id === uid) {
      const ph = String(m.contact.phone_number).replace(/\D/g, "");
      if (c.country && !ph.startsWith(c.country)) { await say("❌ This bot is only available for <b>+" + c.country + "</b> numbers."); return null; }
      u.verified = true;
      u.verifiedAt = Date.now();
      await say("✅ Verified!", { reply_markup: { remove_keyboard: true } });
    } else {
      await say("🛡 <b>Verification required</b>\nTap the button below to share your contact.", {
        reply_markup: { keyboard: [[{ text: "📱 Share Contact", request_contact: true }]], resize_keyboard: true, one_time_keyboard: true },
      });
      return null;
    }
  }
  if (!(await childJoined(rec, cb, uid))) {
    const btns = [];
    for (const ch of c.channels) {
      const info = await chanLink(rec, cb, ch);
      const url = info.url || (c.channels.length === 1 ? c.community : "");
      if (url) btns.push({ text: "📢 " + (ch.startsWith("@") ? ch : info.title || "Channel").slice(0, 20), url: url });
    }
    const rows = [];
    for (let i = 0; i < btns.length; i += 2) rows.push(btns.slice(i, i + 2)); // 2 channels per row
    rows.push([{ text: "✅ I’ve Joined", callback_data: "u:joined" }]);
    await say("🔒 <b>Join our channels to continue</b>\n<i>Join (or send a join request), then tap “I’ve Joined”.</i>", { reply_markup: { inline_keyboard: rows } });
    return null;
  }
  return u;
}

async function childState(rec, cb, u, m, text) {
  const st = u.st, c = rec.cfg, T = TYPES[rec.type];
  const say = (t, x) => cb.sendMessage(u.id, t, { ...HTML, ...x });
  if (!text) return say("Please send text, or /start to go back.");

  if (st.step === "gift") {
    u.st = null;
    const g = rec.codes[text.toUpperCase()];
    if (!g) return say("❌ Invalid code.");
    if (g.by.includes(u.id)) return say("⚠️ You already used this code.");
    if (g.by.length >= g.max) return say("⚠️ This code is fully redeemed.");
    g.by.push(u.id);
    if (!g.log) g.log = [];
    g.log.push({ uid: u.id, time: Date.now() });
    credit(u, g.amount);
    return say("🎉 <b>Code redeemed!</b> +" + money(rec, g.amount) + "\nBalance: <b>" + money(rec, u.bal) + "</b>");
  }

  if (st.step === "link") {
    u.st = null;
    if (!T.linkOk(text)) return say("❌ That doesn’t look valid. Tap the link button and try again.");
    u.link = text;
    return say("✅ Saved: <code>" + esc(text) + "</code>");
  }

  if (st.step === "wdamt") {
    u.st = null;
    const amt = parseFloat(text);
    if (!(amt > 0)) return say("❌ Invalid amount.");
    if (amt > u.bal) return say("❌ Insufficient balance.");
    if (c.wdMin && amt < c.wdMin) return say("❌ Minimum withdrawal is " + money(rec, c.wdMin) + ".");
    if (c.wdMax && amt > c.wdMax) return say("❌ Maximum withdrawal is " + money(rec, c.wdMax) + ".");
    const fee = Math.round(amt * c.wdTax) / 100;
    const net = Math.round((amt - fee) * 100) / 100;
    const wid = Date.now().toString(36) + Math.floor(Math.random() * 100);
    credit(u, -amt);
    rec.wds[wid] = { id: wid, uid: u.id, amount: amt, fee: fee, net: net, dest: u.link, status: "pending", time: Date.now(), handledAt: 0 };
    try {
      await cb.sendMessage(rec.ownerId,
        "💸 <b>Withdrawal #" + wid + "</b>\n👤 " + esc(u.name) + " (<code>" + u.id + "</code>)\nAmount: " + money(rec, amt) + "  |  Tax: " + money(rec, fee) +
        "\n<b>Pay: " + money(rec, net) + "</b>\nTo: <code>" + esc(u.link) + "</code>", {
          ...HTML,
          reply_markup: { inline_keyboard: [[{ text: "✅ Paid", callback_data: "w:ok:" + wid }, { text: "❌ Reject", callback_data: "w:no:" + wid }]] },
        });
    } catch (e) {
      credit(u, amt);
      delete rec.wds[wid];
      return say("⚠️ The owner is currently unreachable. Try again later.");
    }
    return say("✅ Withdrawal of <b>" + money(rec, amt) + "</b> requested (you receive " + money(rec, net) + "). You’ll be notified once it’s processed.");
  }
}

function startChild(rec) {
  if (running[rec.id]) return;
  if (!rec.joinReq) rec.joinReq = {};
  const cb = new TelegramBot(rec.token, pollOpts(true));
  running[rec.id] = cb;

  // /start and /builder are available in every child bot by default
  cb.setMyCommands([
    { command: "start", description: "Start the bot" },
    { command: "builder", description: "About the builder of this bot" },
  ]).catch(() => {});

  cb.on("polling_error", (e) => {
    if (/401|409/.test(e.message)) {
      console.log("Stopping @" + rec.username + ": " + e.message);
      stopChild(rec.id);
      rec.active = false;
    }
  });

  // users who send a join request to the force-join channel count as joined
  cb.on("chat_join_request", (req) => {
    try {
      noteRequest(rec.joinReq, req.chat, req.from.id);
      cb.sendMessage(req.user_chat_id || req.from.id, "✅ <b>Join request received!</b>\nTap below (or send /start) to continue.", {
        ...HTML,
        reply_markup: { inline_keyboard: [[{ text: "✅ I’ve Joined", callback_data: "u:joined" }]] },
      }).catch(() => {});
    } catch (e) {
      console.log("Child join request error:", e.message);
    }
  });

  cb.on("message", async (m) => {
    try {
      if (m.chat.type !== "private" || !m.from) return;
      const uid = m.from.id;
      const text = (m.text || "").trim();

      let u = rec.users[uid];
      if (!u) {
        u = rec.users[uid] = newChildUser(m.from);
        const mm = text.match(/^\/start\s+(\d+)$/);
        if (mm && Number(mm[1]) !== uid && rec.users[mm[1]]) u.refBy = Number(mm[1]);
      }
      u.name = m.from.first_name || "User";
      u.username = m.from.username || "";
      u.lastSeen = Date.now();

      // /builder for the owner works instantly (even in the middle of an admin input)
      if (uid === rec.ownerId && isBuilderCmd(text)) {
        delete rec.st[uid];
        return cb.sendMessage(uid, builderText(), { ...HTML, reply_markup: builderKb() });
      }

      if (uid === rec.ownerId && (await ownerHandle(rec, cb, m, text))) return;

      u = await childGate(rec, cb, m.from, m);
      if (!u) return;

      if (isBuilderCmd(text)) { u.st = null; return cb.sendMessage(uid, builderText(), { ...HTML, reply_markup: builderKb() }); }
      if (text.startsWith("/start") || m.contact) { u.st = null; return childHome(rec, cb, u); }
      const act = childBtnAction(rec, text);
      if (act) { u.st = null; return childAction(rec, cb, u, act); }
      if (u.st) return childState(rec, cb, u, m, text);
      return childHome(rec, cb, u);
    } catch (e) {
      console.log("Child error @" + rec.username + ":", e.message);
    }
  });

  cb.on("callback_query", async (q) => {
    try {
      const uid = q.from.id;
      const parts = (q.data || "").split(":");

      /* owner: approve / reject withdrawals */
      if (parts[0] === "w") {
        if (uid !== rec.ownerId) return cb.answerCallbackQuery(q.id, { text: "Owner only", show_alert: true });
        const wd = rec.wds[parts[2]];
        if (!wd || wd.status !== "pending") return cb.answerCallbackQuery(q.id, { text: "Already handled", show_alert: true });
        await cb.answerCallbackQuery(q.id);
        const t = rec.users[wd.uid];
        if (parts[1] === "ok") {
          wd.status = "paid";
          t.paid = Math.round((t.paid + wd.net) * 100) / 100;
          cb.sendMessage(t.id, "✅ <b>Withdrawal paid!</b> " + money(rec, wd.net) + " sent to <code>" + esc(wd.dest) + "</code>", HTML).catch(() => {});
          if (rec.cfg.payoutChat) {
            cb.sendMessage(rec.cfg.payoutChat, "✅ <b>Withdrawal Paid</b>\n👤 " + esc(t.name) + "\n💸 " + money(rec, wd.net) + "\n🏦 <code>" + esc(mask(wd.dest)) + "</code>", HTML).catch(() => {});
          }
        } else {
          wd.status = "rejected";
          credit(t, wd.amount);
          cb.sendMessage(t.id, "❌ Your withdrawal #" + wd.id + " was rejected. " + money(rec, wd.amount) + " returned to your balance.", HTML).catch(() => {});
        }
        wd.handledAt = Date.now();
        return cb.editMessageText("Withdrawal #" + wd.id + ": <b>" + wd.status.toUpperCase() + "</b>", {
          chat_id: q.message.chat.id, message_id: q.message.message_id, ...HTML,
        }).catch(() => {});
      }

      /* owner: force-join channel panel buttons */
      if (parts[0] === "fc") {
        if (uid !== rec.ownerId) return cb.answerCallbackQuery(q.id, { text: "Owner only", show_alert: true });
        await cb.answerCallbackQuery(q.id).catch(() => {});
        if (parts[1] === "add") {
          rec.st[uid] = { step: "chan" };
          return cb.sendMessage(uid, ASKS.chan[0] + "\n\n/cancel to abort.", HTML);
        }
        if (parts[1] === "rm") {
          const i = rec.cfg.channels.indexOf(parts.slice(2).join(":"));
          if (i >= 0) rec.cfg.channels.splice(i, 1);
          return cb.editMessageText(chanPanelText(rec), { chat_id: q.message.chat.id, message_id: q.message.message_id, ...HTML, reply_markup: chanPanelKb(rec) }).catch(() => {});
        }
        return;
      }

      await cb.answerCallbackQuery(q.id).catch(() => {});
      const u = await childGate(rec, cb, q.from, null);
      if (!u) return;
      u.lastSeen = Date.now();
      if (parts[1] === "joined") return childHome(rec, cb, u);
      return childAction(rec, cb, u, parts[1]); // old inline buttons keep working
    } catch (e) {
      console.log("Child callback error:", e.message);
    }
  });
}

/* user actions (triggered by the reply-keyboard buttons) */
async function childAction(rec, cb, u, act) {
  const uid = u.id, c = rec.cfg, T = TYPES[rec.type];
  const say = (t, x) => cb.sendMessage(uid, t, { ...HTML, ...x });
  try {
    switch (act) {
      case "bal":
        return say("<b>" + T.balTitle + "</b>\n──────────────────\n" +
          "🙋 <b>Name:</b> " + esc(u.name) + "\n🆔 <b>ID:</b> <code>" + uid + "</code>\n──────────────────\n" +
          "💵 <b>Balance:</b> " + money(rec, u.bal) + "\n👥 <b>Referrals:</b> " + u.refs + "\n💸 <b>Withdrawn:</b> " + money(rec, u.paid) + "\n" +
          "🔗 <b>" + T.linkName + ":</b> " + (u.link ? "<code>" + esc(u.link) + "</code>" : "Not set"),
          { reply_markup: { inline_keyboard: [[{ text: "🚀 Withdraw", callback_data: "u:wd" }, { text: T.linkBtn, callback_data: "u:link" }]] } });
      case "ref": {
        const link = "https://t.me/" + rec.username + "?start=" + uid;
        const bonus = c.referMin === c.referMax ? money(rec, c.referMin) : money(rec, c.referMin) + " - " + money(rec, c.referMax);
        return say("<b>" + T.refTitle + "</b>\n──────────────────\nEarn <b>" + bonus + "</b> for every friend who joins!\n\n🔗 Your link:\n<code>" + link + "</code>\n\n👥 Total referrals: <b>" + u.refs + "</b>",
          { reply_markup: { inline_keyboard: [[{ text: "📤 Share Link", url: "https://t.me/share/url?url=" + encodeURIComponent(link) + "&text=" + encodeURIComponent("Join and earn rewards! 🎁") }]] } });
      }
      case "daily": {
        const left = u.lastClaim + 86400000 - Date.now();
        if (left > 0) return say("⏳ Already claimed. Come back in <b>" + Math.floor(left / 3600000) + "h " + Math.floor((left % 3600000) / 60000) + "m</b>.");
        u.lastClaim = Date.now();
        credit(u, c.daily);
        return say("🎁 <b>" + T.bonusName + "</b> +" + money(rec, c.daily) + "\nBalance: <b>" + money(rec, u.bal) + "</b>");
      }
      case "gift":
        u.st = { step: "gift" };
        return say("🎟 <b>" + T.giftName + "</b>\nSend your gift code:");
      case "link":
        u.st = { step: "link" };
        return say(T.linkAsk);
      case "wd": {
        if (!c.wdOn) return say(esc(c.wdOffText));
        if (u.wBan) return say("🚫 Withdrawals are blocked for your account.");
        if (!u.link) return say("⚠️ Add your payout details first.", { reply_markup: { inline_keyboard: [[{ text: T.linkBtn, callback_data: "u:link" }]] } });
        if (u.refs < c.minRefs) return say("⚠️ You need at least <b>" + c.minRefs + "</b> referrals to withdraw (you have " + u.refs + ").");
        if (c.wdMin && u.bal < c.wdMin) return say("⚠️ Minimum withdrawal is <b>" + money(rec, c.wdMin) + "</b>. Your balance: " + money(rec, u.bal));
        if (!(u.bal > 0)) return say("⚠️ Your balance is empty.");
        u.st = { step: "wdamt" };
        return say("🚀 <b>Withdraw</b>\nBalance: <b>" + money(rec, u.bal) + "</b>" + (c.wdMin ? "\nMin: " + money(rec, c.wdMin) : "") + (c.wdMax ? "  |  Max: " + money(rec, c.wdMax) : "") +
          (c.wdTax ? "\nTax: " + c.wdTax + "%" : "") + "\nTo: <code>" + esc(u.link) + "</code>\n\nSend the <b>amount</b> to withdraw:");
      }
    }
  } catch (e) {
    console.log("Child action error:", e.message);
  }
}

function stopChild(id) {
  if (running[id]) {
    running[id].stopPolling().catch(() => {});
    delete running[id];
  }
}

/* ====================================================================
   BOOT: load saved data -> start child bots -> start main bot -> auto save
   ==================================================================== */
process.on("unhandledRejection", (e) => console.log("Unhandled:", e && e.message ? e.message : e));
process.on("uncaughtException", (e) => console.log("Uncaught:", e && e.message ? e.message : e));
const shutdown = () => { flush(); process.exit(0); };
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.on("exit", flush);

async function boot() {
  let loaded = false;
  if (fs.existsSync(DATA_FILE)) {
    try {
      await applyData(JSON.parse(fs.readFileSync(DATA_FILE, "utf8")));
      loaded = true;
      console.log("💾 Loaded " + Object.keys(users).length + " users, " + Object.keys(bots).length + " bots from " + DATA_FILE);
    } catch (e) {
      console.log("❌ Could not read " + DATA_FILE + ": " + e.message);
      try { fs.copyFileSync(DATA_FILE, DATA_FILE + ".corrupt-" + Date.now()); } catch (x) {}
    }
  } else {
    console.log("ℹ️ No saved data found — starting fresh");
  }

  setInterval(flush, 5000); // auto-save to disk (only writes when something changed)

  const me = await bot.getMe();
  makerName = "@" + me.username;
  bot.setMyCommands([{ command: "start", description: "Start the bot" }]).catch(() => {});
  bot.startPolling();
  console.log("🤖 MARK Builder Bot started as @" + me.username);

  if (!CHECK_CHAT) console.log("⚠️ Force-join is NOT enforced: set COMMUNITY_CHAT_ID (add the bot as admin in your channel to get the id)");
  if (!fs.existsSync(QR_FILE)) console.log("⚠️ PaymentQR.png not found at " + QR_FILE + " — Buy MRK will show the UPI ID only");

  const notes = [];
  if (!loaded) notes.push("⚠️ Bot started with an <b>EMPTY database</b>. If this is not the first run, upload your latest backup: Admin → 📤 Restore Data.");
  if (!CHECK_CHAT) notes.push("⚠️ Force-join is <b>OFF</b>. Add this bot as admin in your community channel and set <code>COMMUNITY_CHAT_ID</code>.");
  if (notes.length) notifyAdmins(notes.join("\n\n"));
}

boot().catch((e) => console.log("Start error:", e.message));
