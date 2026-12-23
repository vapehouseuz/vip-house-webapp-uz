require("dotenv").config();
const express = require("express");
const helmet = require("helmet");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");
const { Telegraf, Markup } = require("telegraf");

const app = express();
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "1mb" }));

const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.BOT_TOKEN || "";
const ADMIN_IDS = new Set((process.env.ADMIN_IDS || "").split(",").map(x => x.trim()).filter(Boolean));
const DEV_AUTH = process.env.ALLOW_DEV_AUTH === "true";
const SECRET = process.env.SESSION_SECRET || "";
if (!DEV_AUTH && (!BOT_TOKEN || SECRET.length < 32)) {
  console.warn("Set BOT_TOKEN and a SESSION_SECRET of at least 32 characters before production.");
}

const dbFile = path.resolve(process.env.DB_FILE || "./data/vip-house.sqlite");
fs.mkdirSync(path.dirname(dbFile), { recursive: true });
const db = new Database(dbFile);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  telegram_id TEXT PRIMARY KEY, username TEXT, first_name TEXT,
  language TEXT NOT NULL DEFAULT 'ru', balance INTEGER NOT NULL DEFAULT 0,
  reserved INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'Электроника', price INTEGER NOT NULL CHECK(price >= 0),
  image TEXT NOT NULL DEFAULT '', stock INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT, telegram_id TEXT NOT NULL REFERENCES users(telegram_id),
  items_json TEXT NOT NULL, total INTEGER NOT NULL, delivery_address TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS topups (
  id INTEGER PRIMARY KEY AUTOINCREMENT, telegram_id TEXT NOT NULL REFERENCES users(telegram_id),
  amount INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
  requisites TEXT, receipt TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at TEXT
);
CREATE TABLE IF NOT EXISTS withdrawals (
  id INTEGER PRIMARY KEY AUTOINCREMENT, telegram_id TEXT NOT NULL REFERENCES users(telegram_id),
  amount INTEGER NOT NULL, card_number TEXT NOT NULL, card_holder TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at TEXT
);
CREATE TABLE IF NOT EXISTS wallet_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, telegram_id TEXT NOT NULL REFERENCES users(telegram_id),
  kind TEXT NOT NULL, amount INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`);

const seed = db.prepare("SELECT COUNT(*) n FROM products").get().n;
if (!seed) {
  const add = db.prepare("INSERT INTO products(title,description,category,price,image,stock) VALUES(?,?,?,?,?,?)");
  [
    ["Смартфон", "Современный смартфон. Характеристики уточняются у продавца.", "Смартфоны", 2500000, "", 5],
    ["Наушники Bluetooth", "Беспроводные наушники.", "Аудио", 350000, "", 12],
    ["Умные часы", "Умные часы с базовыми функциями.", "Гаджеты", 600000, "", 7],
    ["Портативная колонка", "Портативная Bluetooth-колонка.", "Аудио", 450000, "", 8]
  ].forEach(p => add.run(...p));
}

function verifyTelegram(initData) {
  if (DEV_AUTH && !initData) return { id: "dev-user", username: "dev", first_name: "Test" };
  if (!BOT_TOKEN || !initData) throw new Error("Откройте магазин через Telegram.");
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) throw new Error("Некорректные данные Telegram.");
  params.delete("hash");
  const dataCheck = [...params.entries()].sort(([a],[b]) => a.localeCompare(b)).map(([k,v]) => `${k}=${v}`).join("\n");
  const secretKey = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const expected = crypto.createHmac("sha256", secretKey).update(dataCheck).digest("hex");
  if (!crypto.timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(expected, "hex"))) throw new Error("Проверка Telegram не пройдена.");
  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Math.abs(Date.now()/1000 - authDate) > 86400) throw new Error("Сессия Telegram устарела. Откройте магазин заново.");
  return JSON.parse(params.get("user") || "{}");
}
function auth(req,res,next) {
  try {
    const user = verifyTelegram(req.get("x-telegram-init-data") || req.body?.initData || "");
    if (!user.id) throw new Error("Не удалось определить Telegram ID.");
    req.tg = user;
    db.prepare(`INSERT INTO users(telegram_id,username,first_name) VALUES(?,?,?)
      ON CONFLICT(telegram_id) DO UPDATE SET username=excluded.username, first_name=excluded.first_name`)
      .run(String(user.id), user.username || "", user.first_name || "");
    next();
  } catch(e) { res.status(401).json({ error: e.message }); }
}
const isAdmin = id => ADMIN_IDS.has(String(id));
async function notifyAdmins(text, extra) {
  if (!bot) return;
  for (const id of ADMIN_IDS) {
    try { await bot.telegram.sendMessage(id, text, extra || {}); } catch(e) { console.error("Admin notification failed", e.message); }
  }
}
let bot = null;
if (BOT_TOKEN) {
  bot = new Telegraf(BOT_TOKEN);
  bot.start(ctx => ctx.reply("VIP HOUSE — магазин электроники. Откройте Web App через кнопку меню."));
  bot.command("id", ctx => ctx.reply(`Ваш Telegram ID: ${ctx.from.id}`));
  bot.command("orders", ctx => {
    if (!isAdmin(ctx.from.id)) return ctx.reply("Нет доступа.");
    const rows = db.prepare("SELECT id,telegram_id,total,status,created_at FROM orders ORDER BY id DESC LIMIT 15").all();
    return ctx.reply(rows.map(x => `#${x.id} | ${x.total.toLocaleString("ru-RU")} сум | ${x.status} | ${x.telegram_id}`).join("\n") || "Заказов пока нет.");
  });
  bot.action(/^topup_(approve|reject)_(\d+)$/, async ctx => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("Нет доступа.");
    const [, action, rawId] = ctx.match;
    const id = Number(rawId);
    const tx = db.transaction(() => {
      const t = db.prepare("SELECT * FROM topups WHERE id=?").get(id);
      if (!t || t.status !== "pending") return null;
      if (action === "approve") {
        db.prepare("UPDATE topups SET status='approved',reviewed_at=CURRENT_TIMESTAMP WHERE id=?").run(id);
        db.prepare("UPDATE users SET balance=balance+? WHERE telegram_id=?").run(t.amount,t.telegram_id);
        db.prepare("INSERT INTO wallet_transactions(telegram_id,kind,amount,note) VALUES(?,?,?,?)").run(t.telegram_id,"topup",t.amount,`Пополнение #${id}`);
      } else db.prepare("UPDATE topups SET status='rejected',reviewed_at=CURRENT_TIMESTAMP WHERE id=?").run(id);
      return t;
    });
    const t = tx();
    if (!t) return ctx.answerCbQuery("Заявка уже обработана.");
    await ctx.answerCbQuery("Готово");
    await ctx.editMessageReplyMarkup(undefined);
    try { await bot.telegram.sendMessage(t.telegram_id, action === "approve" ? `Пополнение #${id} подтверждено.` : `Пополнение #${id} отклонено.`); } catch {}
  });
  bot.action(/^withdraw_(approve|reject)_(\d+)$/, async ctx => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("Нет доступа.");
    const [, action, rawId] = ctx.match;
    const id = Number(rawId);
    const tx = db.transaction(() => {
      const w = db.prepare("SELECT * FROM withdrawals WHERE id=?").get(id);
      if (!w || w.status !== "pending") return null;
      if (action === "approve") {
        db.prepare("UPDATE withdrawals SET status='approved',reviewed_at=CURRENT_TIMESTAMP WHERE id=?").run(id);
        db.prepare("UPDATE users SET reserved=reserved-? WHERE telegram_id=?").run(w.amount,w.telegram_id);
        db.prepare("INSERT INTO wallet_transactions(telegram_id,kind,amount,note) VALUES(?,?,?,?)").run(w.telegram_id,"withdrawal",-w.amount,`Вывод #${id}`);
      } else {
        db.prepare("UPDATE withdrawals SET status='rejected',reviewed_at=CURRENT_TIMESTAMP WHERE id=?").run(id);
        db.prepare("UPDATE users SET balance=balance+?,reserved=reserved-? WHERE telegram_id=?").run(w.amount,w.amount,w.telegram_id);
        db.prepare("INSERT INTO wallet_transactions(telegram_id,kind,amount,note) VALUES(?,?,?,?)").run(w.telegram_id,"release",w.amount,`Возврат резерва по заявке #${id}`);
      }
      return w;
    });
    const w = tx();
    if (!w) return ctx.answerCbQuery("Заявка уже обработана.");
    await ctx.answerCbQuery("Готово");
    await ctx.editMessageReplyMarkup(undefined);
    try { await bot.telegram.sendMessage(w.telegram_id, action === "approve" ? `Вывод #${id} одобрен. Администратор выполнит перевод на карту.` : `Вывод #${id} отклонён. Сумма возвращена на баланс.`); } catch {}
  });
  bot.catch(err => console.error("Telegram bot error", err));
  bot.launch().catch(e => console.error("Bot launch failed", e.message));
  process.once("SIGINT", () => bot.stop("SIGINT"));
  process.once("SIGTERM", () => bot.stop("SIGTERM"));
}

app.get("/api/health", (_,res) => res.json({ ok:true, app:"VIP HOUSE" }));
app.get("/api/products", (_,res) => res.json(db.prepare("SELECT id,title,description,category,price,image,stock FROM products WHERE active=1 ORDER BY id DESC").all()));
app.get("/api/profile", auth, (req,res) => {
  const id = String(req.tg.id);
  const u = db.prepare("SELECT balance,reserved FROM users WHERE telegram_id=?").get(id);
  const orders = db.prepare("SELECT * FROM orders WHERE telegram_id=? ORDER BY id DESC LIMIT 30").all(id);
  const topups = db.prepare("SELECT * FROM topups WHERE telegram_id=? ORDER BY id DESC LIMIT 30").all(id);
  const withdrawals = db.prepare("SELECT id,amount,card_number,card_holder,status,created_at FROM withdrawals WHERE telegram_id=? ORDER BY id DESC LIMIT 30").all(id);
  res.json({ user:req.tg, balance:u.balance, reserved:u.reserved, available:u.balance-u.reserved, orders, topups, withdrawals });
});
app.post("/api/orders", auth, async (req,res) => {
  const { items, address } = req.body || {};
  if (!Array.isArray(items) || !items.length || typeof address !== "string" || address.trim().length < 5) return res.status(400).json({error:"Проверьте корзину и адрес доставки."});
  try {
    const rows = items.map(x => {
      const p = db.prepare("SELECT id,title,price,stock FROM products WHERE id=? AND active=1").get(Number(x.id));
      const qty = Number(x.qty);
      if (!p || !Number.isInteger(qty) || qty < 1 || qty > 20 || p.stock < qty) throw new Error("Товар недоступен или закончился.");
      return { id:p.id,title:p.title,price:p.price,qty };
    });
    const total = rows.reduce((s,x)=>s+x.price*x.qty,0);
    const info = db.prepare("INSERT INTO orders(telegram_id,items_json,total,delivery_address) VALUES(?,?,?,?)").run(String(req.tg.id),JSON.stringify(rows),total,address.trim());
    await notifyAdmins(`🛒 Новый заказ #${info.lastInsertRowid}\nПокупатель: ${req.tg.first_name || req.tg.id}\nСумма: ${total.toLocaleString("ru-RU")} сум\nАдрес: ${address.trim()}`);
    res.json({ok:true,orderId:info.lastInsertRowid,total});
  } catch(e) { res.status(400).json({error:e.message}); }
});
app.post("/api/wallet/topups", auth, async (req,res) => {
  const amount = Number(req.body?.amount);
  if (!Number.isSafeInteger(amount) || amount < 1000 || amount > 1000000000) return res.status(400).json({error:"Введите корректную сумму."});
  const info = db.prepare("INSERT INTO topups(telegram_id,amount) VALUES(?,?)").run(String(req.tg.id),amount);
  await notifyAdmins(`💳 Заявка на пополнение #${info.lastInsertRowid}\nID: ${req.tg.id}\nСумма: ${amount.toLocaleString("ru-RU")} сум\nОтправьте реквизиты клиенту вручную.`);
  res.json({ok:true,id:info.lastInsertRowid,message:"Заявка отправлена. Реквизиты администратор предоставит вручную."});
});
app.post("/api/wallet/withdrawals", auth, async (req,res) => {
  const amount = Number(req.body?.amount);
  const cardNumber = String(req.body?.cardNumber || "").replace(/\s/g,"");
  const cardHolder = String(req.body?.cardHolder || "").trim();
  if (!Number.isSafeInteger(amount) || amount < 1000 || amount > 1000000000) return res.status(400).json({error:"Введите корректную сумму."});
  if (!/^\d{16,19}$/.test(cardNumber) || cardHolder.length < 3 || cardHolder.length > 80) return res.status(400).json({error:"Проверьте номер карты и имя владельца."});
  const reserve = db.transaction(() => {
    const u = db.prepare("SELECT balance,reserved FROM users WHERE telegram_id=?").get(String(req.tg.id));
    if (!u || u.balance-u.reserved < amount) throw new Error("Недостаточно доступных средств.");
    db.prepare("UPDATE users SET reserved=reserved+? WHERE telegram_id=?").run(amount,String(req.tg.id));
    const info = db.prepare("INSERT INTO withdrawals(telegram_id,amount,card_number,card_holder) VALUES(?,?,?,?)").run(String(req.tg.id),amount,cardNumber,cardHolder);
    return info.lastInsertRowid;
  });
  try {
    const id = reserve();
    await notifyAdmins(`🏦 Заявка на вывод #${id}\nID: ${req.tg.id}\nСумма: ${amount.toLocaleString("ru-RU")} сум\nКарта: ${cardNumber}\nВладелец: ${cardHolder}\nПосле одобрения переведите деньги вручную.`, Markup.inlineKeyboard([
      [Markup.button.callback("Подтвердить",`withdraw_approve_${id}`),Markup.button.callback("Отклонить",`withdraw_reject_${id}`)]
    ]));
    res.json({ok:true,id,message:"Заявка отправлена администратору. Сумма временно зарезервирована."});
  } catch(e) { res.status(400).json({error:e.message}); }
});
app.post("/api/admin/products", auth, (req,res) => {
  if (!isAdmin(req.tg.id)) return res.status(403).json({error:"Нет доступа."});
  const {title,description="",category="Электроника",price,image="",stock=0} = req.body || {};
  if (!title || !Number.isSafeInteger(Number(price)) || Number(price)<0 || !Number.isInteger(Number(stock)) || Number(stock)<0) return res.status(400).json({error:"Проверьте поля товара."});
  const r = db.prepare("INSERT INTO products(title,description,category,price,image,stock) VALUES(?,?,?,?,?,?)").run(String(title).slice(0,120),String(description).slice(0,1000),String(category).slice(0,80),Number(price),String(image),Number(stock));
  res.json({ok:true,id:r.lastInsertRowid});
});
app.use(express.static(path.join(__dirname,"public")));
app.get("*", (_,res) => res.sendFile(path.join(__dirname,"public","index.html")));

app.listen(PORT, () => console.log(`VIP HOUSE listening on ${PORT}`));
