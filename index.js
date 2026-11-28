const express = require("express");
const TelegramBot = require("node-telegram-bot-api");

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
const token = process.env.BOT_TOKEN || "9105772349:AAHe4vs6y73FiRNF96B5NYoa4BunR_CX5IU";
const ADMINS = (process.env.ADMIN_IDS || "8521844327").split(",").map(Number).filter(Boolean);
const CHANNEL = process.env.COMMUNITY_CHANNEL || "https://t.me/+pNRg_oJqSaFlZWE1"; // e.g. @mychannel (bot must be admin there)
const SUPPORT = process.env.SUPPORT_USERNAME || "@mark41_001";
const UPI = process.env.ADMIN_UPI_ID || "7900603854@fam";

const WELCOME_COINS = 7.5; // given on first /start
const DAILY_COINS = 5;     // claim every 24h
const BOT_COST = 5;        // MRK to create one bot

// 1 INR = 2 MRK
const PACKS = [
  { inr: 10, coins: 20 },
  { inr: 50, coins: 105 },
  { inr: 100, coins: 220 },
  { inr: 500, coins: 1150 },
];
const PLANS = {
  d: { name: "1 Day", inr: 19 },
  m: { name: "1 Month", inr: 89 },
  p: { name: "Permanent", inr: 199 },
};
const HOST = { site: "🌐 Website", tg: "🤖 Telegram Bot" };

if (!token) {
  console.log("❌ BOT_TOKEN is missing");
  process.exit(1);
}

const bot = new TelegramBot(token, { polling: true });
bot.on("polling_error", (e) => console.log("Polling error:", e.message));

/* MEMORY DATABASE (resets on restart) */
const users = {};
const bots = {};
const orders = {};
const state = {};
const running = {};
const startTime = Date.now();

/* HELPERS */
const HTML = { parse_mode: "HTML", disable_web_page_preview: true };
const isAdmin = (id) => ADMINS.includes(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const send = (id, text, extra) => bot.sendMessage(id, text, { ...HTML, ...extra });
const myBots = (uid) => Object.values(bots).filter((b) => b.ownerId === uid);

function ago(t) {
  const s = Math.floor((Date.now() - t) / 1000);
  if (s < 60) return "Just now";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return Math.floor(s / 86400) + "d ago";
}

function addCoins(u, amount, why) {
  u.coins = Math.round((u.coins + amount) * 100) / 100;
  u.history.unshift({ time: Date.now(), amount, why });
  u.history = u.history.slice(0, 50);
}

function getUser(from) {
  if (!users[from.id]) {
    users[from.id] = { id: from.id, coins: 0, currency: "INR", joined: Date.now(), lastClaim: 0, banned: false, history: [] };
    addCoins(users[from.id], WELCOME_COINS, "Welcome bonus");
  }
  users[from.id].name = from.first_name || "User";
  users[from.id].username = from.username || "";
  return users[from.id];
}

async function hasJoined(id) {
  if (!CHANNEL || isAdmin(id)) return true;
  try {
    const m = await bot.getChatMember(CHANNEL, id);
    return m.status !== "left" && m.status !== "kicked";
  } catch (e) {
    return true; // channel not set up correctly -> don't block users
  }
}

/* TEXTS & KEYBOARDS */
const MENU = {
  reply_markup: {
    keyboard: [
      ["👤 Account", "🪙 Claim Free Coins"],
      ["➕ Create New Bot", "⚙️ Manage Bots"],
      ["💳 Buy MRK", "📜 Coin History"],
      ["🖥 Hosting", "🆘 Help / Support"],
    ],
    resize_keyboard: true,
  },
};

const WELCOME =
  "✨ <b>Welcome to MARK Builder Bot</b>\n──────────────────\n" +
  "🟢 Launched Officially By <b>MARK</b>!\n\n" +
  "⚡ The <b>Ultimate</b> All-in-One Solution for creating <b>UPI Pay, Crypto Pay &amp; Redeem Code Bots</b> — with zero coding!\n\n" +
  "🖥 Host your <b>website</b> or <b>Telegram bot</b> with us.\n" +
  "💱 Pay with <b>MRK Coins</b> (1₹ = 2 MRK).";

const TYPES = {
  upi: {
    label: "💳 UPI Bot",
    ask: [
      ["upi", "💳 Send <b>your UPI ID</b> (users will pay to it):"],
      ["delivery", "📦 Send the <b>message/link users get after you approve their payment</b>:"],
    ],
  },
  crypto: {
    label: "₿ Crypto Pay Bot",
    ask: [
      ["wallet", "₿ Send <b>your wallet address</b> (with network, e.g. USDT TRC20):"],
      ["delivery", "📦 Send the <b>message/link users get after you approve their payment</b>:"],
    ],
  },
  redeem: {
    label: "🎟 Redeem Code Bot",
    ask: [["welcome", "👋 Send the <b>welcome message</b> for your bot:"]],
  },
};

function accountText(u) {
  const mine = myBots(u.id);
  const active = mine.filter((b) => running[b.id]).length;
  const last = mine.length ? ago(Math.max(...mine.map((b) => b.created))) : "Never";
  const value = u.currency === "USD" ? "$" + (u.coins / 2 / 85).toFixed(2) : "₹" + (u.coins / 2).toFixed(2);
  return (
    "👤 <b>USER ACCOUNT &amp; ASSETS</b>\n──────────────────\n" +
    "🙋 <b>Name:</b> " + esc(u.name) + "  |  🆔 <b>User ID:</b> <code>" + u.id + "</code>\n──────────────────\n" +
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
    { text: "💱 Currency: " + u.currency, callback_data: "acc:cur" },
    { text: "♻️ Refresh Profile", callback_data: "acc:refresh" },
  ]],
});

const createKb = {
  inline_keyboard: [
    [{ text: "💳 UPI Bot", callback_data: "new:upi" }, { text: "₿ Crypto Pay Bot", callback_data: "new:crypto" }],
    [{ text: "🎟 Redeem Code Bot", callback_data: "new:redeem" }],
    [{ text: "📝 Request New Bot", callback_data: "new:request" }],
  ],
};

const adminKb = {
  inline_keyboard: [
    [{ text: "📥 Fetch Data", callback_data: "adm:fetch" }, { text: "📢 Broadcast", callback_data: "adm:bc" }],
    [{ text: "🤖 Bot Status", callback_data: "adm:status" }, { text: "👥 User Data", callback_data: "adm:users" }],
  ],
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
    "\n🚫 Banned: " + (t.banned ? "Yes" : "No");
}
const userKb = (t) => ({
  inline_keyboard: [
    [{ text: "➕ Add coins", callback_data: "adm:add:" + t.id }, { text: "➖ Deduct coins", callback_data: "adm:cut:" + t.id }],
    [{ text: t.banned ? "✅ Unban" : "🚫 Ban", callback_data: "adm:" + (t.banned ? "unban" : "ban") + ":" + t.id }],
  ],
});

async function notifyAdmins(text, kb) {
  for (const a of ADMINS) await send(a, text, kb ? { reply_markup: kb } : {}).catch(() => {});
}

/* MENU BUTTONS */
const ACTIONS = {
  "👤 Account": (msg, u) => send(msg.chat.id, accountText(u), { reply_markup: accountKb(u) }),

  "🪙 Claim Free Coins": (msg, u) => {
    const left = u.lastClaim + 24 * 3600 * 1000 - Date.now();
    if (left > 0) {
      return send(msg.chat.id, "⏳ Already claimed. Come back in <b>" + Math.floor(left / 3600000) + "h " + Math.floor((left % 3600000) / 60000) + "m</b>.");
    }
    u.lastClaim = Date.now();
    addCoins(u, DAILY_COINS, "Daily free coins");
    return send(msg.chat.id, "🎉 You claimed <b>" + DAILY_COINS + " MRK</b>!\nBalance: <b>" + u.coins.toFixed(2) + " MRK</b>");
  },

  "➕ Create New Bot": (msg) =>
    send(msg.chat.id, "➕ <b>Create New Bot</b>\n\nChoose a bot type. Cost: <b>" + BOT_COST + " MRK</b>.\nNeed something custom? Tap <b>Request New Bot</b>.", { reply_markup: createKb }),

  "⚙️ Manage Bots": (msg, u) => send(msg.chat.id, manageText(u.id), { reply_markup: manageKb(u.id) }),

  "💳 Buy MRK": (msg) =>
    send(msg.chat.id, "💳 <b>Buy MRK Coins</b>\n<i>1₹ = 2 MRK (bigger packs include a bonus)</i>\n\nSelect a pack:", {
      reply_markup: { inline_keyboard: PACKS.map((p, i) => [{ text: "₹" + p.inr + " → " + p.coins + " MRK", callback_data: "buy:" + i }]) },
    }),

  "📜 Coin History": (msg, u) => {
    const rows = u.history.slice(0, 15).map((h) => (h.amount >= 0 ? "🟢 +" : "🔴 ") + h.amount + " MRK — " + esc(h.why) + " <i>(" + ago(h.time) + ")</i>");
    return send(msg.chat.id, "📜 <b>Coin History</b>\n\n" + (rows.join("\n") || "No transactions yet."));
  },

  "🖥 Hosting": (msg) =>
    send(msg.chat.id, "🖥 <b>Hosting</b>\n\nWhat do you want to host?", {
      reply_markup: { inline_keyboard: [[{ text: HOST.site, callback_data: "host:plans:site" }, { text: HOST.tg, callback_data: "host:plans:tg" }]] },
    }),

  "🆘 Help / Support": (msg) =>
    send(msg.chat.id,
      "🆘 <b>Help / Support</b>\n\n• <b>Create bot:</b> pick a type → send token from @BotFather → answer the questions.\n" +
      "• Open your new bot and press /start once.\n• <b>Buy MRK:</b> pay by UPI, send screenshot, admin approves.\n• <b>Hosting:</b> pay with MRK, then send your details.",
      { reply_markup: { inline_keyboard: [[{ text: "💬 Contact Support", url: "https://t.me/" + SUPPORT.replace("@", "") }]] } }),
};

/* MESSAGES */
bot.on("message", async (msg) => {
  try {
    if (msg.chat.type !== "private" || !msg.from) return;
    const id = msg.chat.id;
    const u = getUser(msg.from);
    const text = (msg.text || "").trim();

    if (u.banned) return send(id, "🚫 You are banned.");

    if (text === "/cancel") {
      delete state[id];
      return send(id, "✅ Cancelled.", MENU);
    }
    if (text === "/admin") {
      delete state[id];
      if (!isAdmin(id)) return send(id, "⛔ Admins only.");
      return send(id, "🛠 <b>Admin Panel</b>\n\nChoose an action:", { reply_markup: adminKb });
    }

    if (!(await hasJoined(id))) {
      delete state[id];
      return send(id, "🔒 <b>Please join our community first.</b>\nThen tap “I’ve Joined” or send /start.", {
        reply_markup: {
          inline_keyboard: [
            [{ text: "📢 Join Community", url: "https://t.me/" + CHANNEL.replace("@", "") }],
            [{ text: "✅ I’ve Joined", callback_data: "join" }],
          ],
        },
      });
    }

    if (text.startsWith("/start")) {
      delete state[id];
      return send(id, WELCOME, MENU);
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

/* STEP-BY-STEP FLOWS */
async function handleState(msg, u) {
  const id = msg.chat.id;
  const st = state[id];
  const text = (msg.text || "").trim();

  /* user: create bot -> token */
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
    state[id] = { step: "info", type: st.type, token: text, me: me, answers: {}, i: 0 };
    return send(id, "✅ Token OK: <b>@" + esc(me.username) + "</b>\n\n" + TYPES[st.type].ask[0][1]);
  }

  /* user: create bot -> questions */
  if (st.step === "info") {
    if (!text) return send(id, "Please send text, or /cancel.");
    const T = TYPES[st.type];
    st.answers[T.ask[st.i][0]] = text;
    st.i++;
    if (st.i < T.ask.length) return send(id, T.ask[st.i][1]);

    delete state[id];
    if (u.coins < BOT_COST) return send(id, "❌ You need " + BOT_COST + " MRK. Claim free coins or buy MRK.");
    addCoins(u, -BOT_COST, "Created " + T.label + " @" + st.me.username);
    const rec = {
      id: String(st.me.id), ownerId: u.id, username: st.me.username, type: st.type, token: st.token,
      config: st.answers, active: true, created: Date.now(), users: {}, codes: {},
    };
    bots[rec.id] = rec;
    startChild(rec);
    return send(id,
      "🎉 <b>Your bot is live!</b>\n\n🤖 @" + esc(rec.username) + "\nType: " + T.label + "\nCost: " + BOT_COST + " MRK\n\n" +
      "⚠️ <b>Open your bot and press /start once</b> so it can send you notifications." +
      (st.type === "redeem" ? "\n\nAdd codes inside your bot:\n<code>/addcode CODE reward text</code>" : "") +
      "\n\nOwner commands in your bot: /stats, /broadcast &lt;text&gt;", MENU);
  }

  /* user: request new bot */
  if (st.step === "request") {
    delete state[id];
    await notifyAdmins("📝 <b>New bot request</b>\nFrom: " + esc(u.name) + " — <code>" + u.id + "</code>\n\n" + esc(text || "[non-text message]"));
    return send(id, "✅ Request sent! Our team will contact you soon.", MENU);
  }

  /* user: hosting details after payment */
  if (st.step === "hostinfo") {
    delete state[id];
    const o = orders[st.orderId];
    await notifyAdmins("🖥 <b>Hosting order #" + o.id + "</b>\n" + HOST[o.host] + " — " + PLANS[o.plan].name + " (₹" + o.inr + ")\nFrom: " +
      esc(u.name) + " — <code>" + u.id + "</code>\n\n<b>Details:</b>\n" + esc(text || "[non-text message]"));
    return send(id, "✅ Details sent to our team. We’ll set up your hosting shortly.", MENU);
  }

  /* user: payment screenshot for MRK */
  if (st.step === "shot") {
    if (!msg.photo && !msg.document) return send(id, "📸 Please send the payment screenshot, or /cancel.");
    delete state[id];
    const o = { id: Date.now().toString(36), type: "coins", userId: u.id, inr: st.pack.inr, coins: st.pack.coins, status: "pending" };
    orders[o.id] = o;
    for (const a of ADMINS) {
      await bot.copyMessage(a, id, msg.message_id).catch(() => {});
      await send(a, "💳 <b>Coin purchase #" + o.id + "</b>\nFrom: " + esc(u.name) + " — <code>" + u.id + "</code>\nPack: ₹" + o.inr + " → " + o.coins + " MRK", {
        reply_markup: { inline_keyboard: [[{ text: "✅ Approve", callback_data: "ord:ok:" + o.id }, { text: "❌ Reject", callback_data: "ord:no:" + o.id }]] },
      }).catch(() => {});
    }
    return send(id, "✅ Screenshot received. You’ll get your MRK once an admin verifies it.", MENU);
  }

  /* admin: broadcast */
  if (st.step === "broadcast") {
    delete state[id];
    const list = Object.values(users).filter((x) => !x.banned);
    await send(id, "📢 Sending to " + list.length + " users…");
    let ok = 0, fail = 0;
    for (const x of list) {
      try { await bot.copyMessage(x.id, id, msg.message_id); ok++; } catch (e) { fail++; }
      await sleep(50);
    }
    return send(id, "✅ Broadcast done.\nDelivered: <b>" + ok + "</b>\nFailed: <b>" + fail + "</b>");
  }

  /* admin: find user */
  if (st.step === "find") {
    delete state[id];
    const q = text.replace("@", "").toLowerCase();
    const t = Object.values(users).find((x) => String(x.id) === q || x.username.toLowerCase() === q);
    if (!t) return send(id, "❌ User not found.");
    return send(id, userCard(t), { reply_markup: userKb(t) });
  }

  /* admin: add / deduct coins */
  if (st.step === "amount") {
    delete state[id];
    const amt = parseFloat(text);
    const t = users[st.uid];
    if (!t || !(amt > 0)) return send(id, "❌ Invalid amount.");
    addCoins(t, st.sign * amt, st.sign > 0 ? "Added by admin" : "Deducted by admin");
    send(t.id, (st.sign > 0 ? "🟢 +" : "🔴 -") + amt + " MRK " + (st.sign > 0 ? "added to" : "deducted from") + " your account by admin.").catch(() => {});
    return send(id, "✅ Done.\n\n" + userCard(t), { reply_markup: userKb(t) });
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
  if ((group === "adm" || group === "ord") && !isAdmin(u.id)) return alert("Admins only");

  /* joined community */
  if (group === "join") {
    if (await hasJoined(u.id)) {
      bot.deleteMessage(id, mid).catch(() => {});
      return send(id, WELCOME, MENU);
    }
    return alert("You haven’t joined yet.");
  }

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
    if (u.coins < BOT_COST) return alert("You need " + BOT_COST + " MRK. Claim free coins or buy MRK.");
    state[id] = { step: "token", type: a };
    return send(id, TYPES[a].label + "\n\n1️⃣ Open @BotFather → /newbot → copy the <b>API token</b>.\n2️⃣ Send the token here.\n\n/cancel to abort.");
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
      delete bots[bt.id];
      return edit(manageText(u.id), manageKb(u.id));
    }
    return;
  }

  /* buy MRK */
  if (group === "buy") {
    const pack = PACKS[Number(a)];
    if (!pack) return;
    state[id] = { step: "shot", pack: pack };
    return send(id, "💳 <b>Pay ₹" + pack.inr + " → " + pack.coins + " MRK</b>\n\nUPI ID: <code>" + esc(UPI) + "</code>\n\nAfter paying, send the <b>payment screenshot</b> here. /cancel to abort.");
  }

  /* hosting: a=action b=type c=plan */
  if (group === "host") {
    const plansKb = {
      inline_keyboard: Object.keys(PLANS).map((k) => [{ text: PLANS[k].name + " — ₹" + PLANS[k].inr + " (" + PLANS[k].inr * 2 + " MRK)", callback_data: "host:ask:" + b + ":" + k }]),
    };
    if (a === "plans") return edit("🖥 <b>Host " + HOST[b] + "</b>\n\nChoose a plan:", plansKb);
    const plan = PLANS[c];
    if (!plan) return;
    const cost = plan.inr * 2;
    if (a === "ask") {
      return edit("Confirm <b>" + HOST[b] + "</b> hosting — <b>" + plan.name + "</b>\nPrice: ₹" + plan.inr + " = <b>" + cost + " MRK</b>\nYour balance: " + u.coins.toFixed(2) + " MRK", {
        inline_keyboard: [[{ text: "✅ Pay with MRK", callback_data: "host:buy:" + b + ":" + c }, { text: "↩️ Back", callback_data: "host:plans:" + b }]],
      });
    }
    if (a === "buy") {
      if (u.coins < cost) return alert("Not enough MRK. You need " + cost + ". Use 💳 Buy MRK.");
      addCoins(u, -cost, "Hosting " + HOST[b] + " " + plan.name);
      const o = { id: Date.now().toString(36), type: "host", userId: u.id, host: b, plan: c, inr: plan.inr, status: "paid" };
      orders[o.id] = o;
      state[id] = { step: "hostinfo", orderId: o.id };
      edit("✅ Paid <b>" + cost + " MRK</b> for " + HOST[b] + " hosting (" + plan.name + ").");
      return send(id, "📨 Now send all details needed (domain, files/repo link, bot token, language…). /cancel to skip and send later via support.");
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
    edit("Order #" + o.id + ": <b>" + o.status.toUpperCase() + "</b>");
    return;
  }

  /* admin panel */
  if (group === "adm") {
    if (a === "fetch") {
      const data = snapshot();
      return bot.sendDocument(id, Buffer.from(JSON.stringify(data, null, 2)),
        { caption: "📥 database.json — " + data.totals.users + " users, " + data.totals.bots + " bots" },
        { filename: "database.json", contentType: "application/json" });
    }
    if (a === "bc") {
      state[id] = { step: "broadcast" };
      return send(id, "📢 Send the message to broadcast (text, photo, anything). /cancel to abort.");
    }
    if (a === "users") {
      state[id] = { step: "find" };
      return send(id, "👥 Send a <b>user ID</b> or <b>@username</b>. /cancel to abort.");
    }
    if (a === "status") {
      const s = Math.floor((Date.now() - startTime) / 1000);
      const list = Object.values(bots).slice(0, 25).map((x) => (running[x.id] ? "🟢" : "🔴") + " @" + esc(x.username) + " — " + TYPES[x.type].label).join("\n");
      return send(id,
        "🤖 <b>Bot Status</b>\n\n⏱ Uptime: " + Math.floor(s / 3600) + "h " + Math.floor((s % 3600) / 60) + "m" +
        "\n💾 Memory: " + (process.memoryUsage().rss / 1048576).toFixed(0) + " MB" +
        "\n👥 Users: " + Object.keys(users).length +
        "\n🤖 Child bots: " + Object.keys(bots).length + " (running " + Object.keys(running).length + ")" +
        "\n🧾 Pending orders: " + Object.values(orders).filter((o) => o.status === "pending").length + "\n\n" + (list || "No child bots."));
    }
    if (a === "add" || a === "cut") {
      state[id] = { step: "amount", uid: b, sign: a === "add" ? 1 : -1 };
      return send(id, "Send the amount of MRK:");
    }
    if (a === "ban" || a === "unban") {
      const t = users[b];
      if (!t) return;
      t.banned = a === "ban";
      return edit(userCard(t), userKb(t));
    }
  }
}

/* database.json content (sent when admin taps Fetch Data) */
function snapshot() {
  const list = Object.values(users).map((u) => ({
    id: u.id, name: u.name, username: u.username, coins: u.coins, currency: u.currency, banned: u.banned,
    joined: new Date(u.joined).toISOString(), botsCreated: myBots(u.id).length,
    activeBots: myBots(u.id).filter((b) => running[b.id]).length, recentHistory: u.history.slice(0, 10),
  }));
  const botList = Object.values(bots).map((b) => ({
    id: b.id, username: b.username, type: b.type, ownerId: b.ownerId, running: !!running[b.id],
    users: Object.keys(b.users).length, created: new Date(b.created).toISOString(),
  }));
  return {
    generatedAt: new Date().toISOString(),
    totals: { users: list.length, bots: botList.length, runningBots: Object.keys(running).length },
    users: list, bots: botList, orders: Object.values(orders),
  };
}

/* CHILD BOTS (bots created by users) */
function startChild(rec) {
  if (running[rec.id]) return;
  const cb = new TelegramBot(rec.token, { polling: true });
  running[rec.id] = cb;

  cb.on("polling_error", (e) => {
    if (/401|409/.test(e.message)) {
      console.log("Stopping @" + rec.username + ": " + e.message);
      stopChild(rec.id);
      rec.active = false;
    }
  });

  cb.on("message", async (m) => {
    try {
      if (m.chat.type !== "private" || !m.from) return;
      const uid = m.from.id;
      const text = (m.text || "").trim();
      const reply = (t) => cb.sendMessage(uid, t, HTML);
      if (!rec.users[uid]) rec.users[uid] = Date.now();

      /* owner commands */
      if (uid === rec.ownerId) {
        if (text === "/stats") return reply("📊 Users: <b>" + Object.keys(rec.users).length + "</b>");
        if (text.startsWith("/broadcast ")) {
          let ok = 0;
          for (const x of Object.keys(rec.users)) {
            try { await cb.sendMessage(x, text.slice(11)); ok++; } catch (e) {}
            await sleep(50);
          }
          return reply("✅ Sent to " + ok + " users.");
        }
        if (rec.type === "redeem" && text.startsWith("/addcode")) {
          const parts = text.split(/\s+/);
          const code = (parts[1] || "").toUpperCase();
          const reward = parts.slice(2).join(" ");
          if (!code || !reward) return reply("Usage: <code>/addcode CODE reward text</code>");
          rec.codes[code] = { reward: reward, used: false };
          return reply("✅ Code <code>" + esc(code) + "</code> added.");
        }
      }

      if (text.startsWith("/start")) {
        if (rec.type === "upi") return reply("💳 <b>Pay via UPI</b>\n\nUPI ID: <code>" + esc(rec.config.upi) + "</code>\n\nAfter paying, send the <b>screenshot</b> here.");
        if (rec.type === "crypto") return reply("₿ <b>Pay with Crypto</b>\n\nWallet: <code>" + esc(rec.config.wallet) + "</code>\n\nAfter paying, send the <b>TXID or screenshot</b> here.");
        return reply(esc(rec.config.welcome) + "\n\n🎟 Send your redeem code to claim your reward.");
      }
      if (text.startsWith("/")) return;

      /* redeem bot */
      if (rec.type === "redeem") {
        const c = rec.codes[text.toUpperCase()];
        if (!c) return reply("❌ Invalid code.");
        if (c.used) return reply("⚠️ This code was already redeemed.");
        c.used = true;
        cb.sendMessage(rec.ownerId, "🎟 Code <code>" + esc(text.toUpperCase()) + "</code> redeemed by " + esc(m.from.first_name) + " (<code>" + uid + "</code>)", HTML).catch(() => {});
        return reply("🎉 <b>Code redeemed!</b>\n\n" + esc(c.reward));
      }

      /* upi / crypto: send proof to owner for approval */
      try {
        await cb.sendMessage(rec.ownerId, "🔔 <b>Payment proof</b> from " + esc(m.from.first_name) + " (<code>" + uid + "</code>)", {
          ...HTML,
          reply_markup: { inline_keyboard: [[{ text: "✅ Approve", callback_data: "c:ok:" + uid }, { text: "❌ Reject", callback_data: "c:no:" + uid }]] },
        });
        await cb.copyMessage(rec.ownerId, uid, m.message_id);
        return reply("✅ Proof received. You’ll be notified once it is verified.");
      } catch (e) {
        return reply("⚠️ The owner is currently unreachable. Try again later.");
      }
    } catch (e) {
      console.log("Child error @" + rec.username + ":", e.message);
    }
  });

  cb.on("callback_query", async (q) => {
    try {
      if (q.from.id !== rec.ownerId) return cb.answerCallbackQuery(q.id, { text: "Owner only", show_alert: true });
      const parts = q.data.split(":");
      await cb.answerCallbackQuery(q.id);
      await cb.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: q.message.chat.id, message_id: q.message.message_id }).catch(() => {});
      if (parts[1] === "ok") await cb.sendMessage(parts[2], "✅ <b>Payment approved!</b>\n\n" + esc(rec.config.delivery), HTML).catch(() => {});
      else await cb.sendMessage(parts[2], "❌ Your payment could not be verified.").catch(() => {});
      cb.sendMessage(q.message.chat.id, parts[1] === "ok" ? "✅ Approved & delivered." : "❌ Rejected.");
    } catch (e) {
      console.log("Child callback error:", e.message);
    }
  });
}

function stopChild(id) {
  if (running[id]) {
    running[id].stopPolling().catch(() => {});
    delete running[id];
  }
}

bot.getMe().then((me) => console.log("🤖 MARK Builder Bot started as @" + me.username)).catch((e) => console.log("Start error:", e.message));
