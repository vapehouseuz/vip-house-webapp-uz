const express = require("express");
const TelegramBot = require("node-telegram-bot-api");
const { Pool } = require("pg");
const crypto = require("crypto");
const path = require("path");

const app = express();
app.use(express.json({ limit: "10mb" }));
app.use(express.static(__dirname));

const PORT = process.env.PORT || 3000;
const TOKEN = process.env.BOT_TOKEN;
const ADMIN_ID = String(process.env.ADMIN_ID || "");
const DATABASE_URL = process.env.DATABASE_URL;

if (!TOKEN || !ADMIN_ID || !DATABASE_URL) {
  throw new Error("Missing BOT_TOKEN, ADMIN_ID or DATABASE_URL");
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

const bot = new TelegramBot(TOKEN, { polling: true });
// Диагностика Telegram polling: /start не запускает бота — polling стартует вместе с сервером.
bot.on("polling_error", (error) => {
  console.error("[VIP HOUSE] Telegram polling error:", error.code || "", error.message || error);
});
bot.on("error", (error) => {
  console.error("[VIP HOUSE] Telegram bot error:", error.message || error);
});
const states = {};
const timers = new Map();

function isAdmin(id) {
  return String(id) === ADMIN_ID;
}

function money(value) {
  return Number(value).toLocaleString("ru-RU") + " сум";
}

function verifyTelegram(initData) {
  if (!initData) return null;

  try {
    const params = new URLSearchParams(initData);
    const hash = params.get("hash");
    if (!hash) return null;

    params.delete("hash");

    const dataCheck = [...params.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `${key}=${value}`)
      .join("\n");

    const secret = crypto
      .createHmac("sha256", "WebAppData")
      .update(TOKEN)
      .digest();

    const calculated = crypto
      .createHmac("sha256", secret)
      .update(dataCheck)
      .digest("hex");

    if (!crypto.timingSafeEqual(
      Buffer.from(hash, "hex"),
      Buffer.from(calculated, "hex")
    )) return null;

    const authDate = Number(params.get("auth_date"));
    if (!authDate || Date.now() / 1000 - authDate > 86400) {
      return null;
    }

    return JSON.parse(params.get("user") || "null");
  } catch {
    return null;
  }
}

async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS products (
      id SERIAL PRIMARY KEY,
      category TEXT NOT NULL,
      name TEXT NOT NULL,
      price NUMERIC NOT NULL,
      description TEXT DEFAULT '',
      photo TEXT DEFAULT '',
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id BIGSERIAL PRIMARY KEY,
      customer_id TEXT NOT NULL,
      customer_name TEXT DEFAULT '',
      phone TEXT NOT NULL,
      address TEXT NOT NULL,
      language TEXT DEFAULT 'ru',
      items JSONB NOT NULL,
      total NUMERIC NOT NULL,
      payment_amount NUMERIC,
      status TEXT DEFAULT 'queued',
      receipt BYTEA,
      receipt_type TEXT,
      payment_message_id BIGINT,
      payment_chat_id TEXT,
      payment_details TEXT,
      timer_minutes INTEGER DEFAULT 7,
      created_at TIMESTAMP DEFAULT NOW(),
      expires_at TIMESTAMP
    )
  `);

  await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_details TEXT");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS shop_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS customer_settings (
      customer_id TEXT PRIMARY KEY,
      language TEXT NOT NULL DEFAULT 'ru'
    )
  `);

  await pool.query(`
    INSERT INTO shop_settings(key,value)
    VALUES ('accepting','false'), ('max_active','3'), ('timer_minutes','7')
    ON CONFLICT (key) DO NOTHING
  `);
}

async function setting(key) {
  const r = await pool.query(
    "SELECT value FROM shop_settings WHERE key=$1",
    [key]
  );
  return r.rows[0]?.value;
}

async function setSetting(key, value) {
  await pool.query(
    `INSERT INTO shop_settings(key,value) VALUES($1,$2)
     ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,
    [key, String(value)]
  );
}

const adminKeyboard = {
  reply_markup: {
    keyboard: [
      ["📦 Заказы", "⏳ Очередь"],
      ["🟢 Приём ВКЛ", "🔴 Приём ВЫКЛ"],
      ["⚙️ Лимит оплат", "⏱ Таймер оплаты"],
      ["➕ Добавить товар", "📦 Все товары"],
      ["✏️ Изменить товар", "🗑 Удалить товар"]
    ],
    resize_keyboard: true
  }
};

async function adminMenu(chatId) {
  const accepting = await setting("accepting");
  const max = await setting("max_active");
  const minutes = await setting("timer_minutes");

  bot.sendMessage(
    chatId,
    `🖤💛 VIP HOUSE ADMIN\n\nПриём заказов: ${accepting === "true" ? "ВКЛ" : "ВЫКЛ"}\nЛимит активных оплат: ${max}\nТаймер: ${minutes} минут`,
    adminKeyboard
  );
}


// Кнопка Mini App настраивается один раз через BotFather.
// Не меняем её через setChatMenuButton для каждого пользователя.

function languageText(lang, ru, uz, uzc) {
  if (lang === "uz") return uz;
  if (lang === "uzc") return uzc;
  return ru;
}

async function notifyQueue() {
  if (await setting("accepting") !== "true") return;

  const max = Number(await setting("max_active") || 3);
  const active = await pool.query(
    "SELECT COUNT(*) FROM orders WHERE status='waiting_payment'"
  );

  if (Number(active.rows[0].count) >= max) return;

  const waiting = await pool.query(
    "SELECT id,customer_id,language FROM orders WHERE status='queued' ORDER BY created_at"
  );

  for (const order of waiting.rows) {
    try {
      await bot.sendMessage(
        order.customer_id,
        languageText(
          order.language,
          `По заказу #${order.id} появилась возможность принять оплату. Откройте VIP HOUSE Mini App и ожидайте реквизиты.`,
          `#${order.id} buyurtmangiz uchun to‘lov imkoniyati paydo bo‘ldi. VIP HOUSE Mini App'ni oching.`,
          `#${order.id} буюртмангиз учун тўлов имконияти пайдо бўлди. VIP HOUSE Mini App'ни очинг.`
        )
      );
    } catch (e) {
      console.error("Queue notification error:", e.message);
    }
  }
}

async function finishPaymentTimer(orderId) {
  const result = await pool.query(
    "SELECT * FROM orders WHERE id=$1 AND status='waiting_payment'",
    [orderId]
  );

  if (!result.rows.length) return;

  const order = result.rows[0];

  if (order.payment_message_id && order.payment_chat_id) {
    try {
      await bot.deleteMessage(
        order.payment_chat_id,
        order.payment_message_id
      );
    } catch (e) {
      console.log("Payment message could not be deleted:", e.message);
    }
  }

  await pool.query(
    "UPDATE orders SET status='expired', payment_details=NULL WHERE id=$1",
    [orderId]
  );

  await bot.sendMessage(
    order.customer_id,
    languageText(
      order.language,
      `Время оплаты заказа #${order.id} истекло. Свяжитесь с магазином для продолжения.`,
      `#${order.id} buyurtmangiz uchun to‘lov vaqti tugadi.`,
      `#${order.id} буюртмангиз учун тўлов вақти тугади.`
    )
  );

  await bot.sendMessage(
    ADMIN_ID,
    `⏰ Время оплаты заказа #${order.id} истекло.`
  );

  await notifyQueue();
}

function startTimer(order) {
  if (timers.has(String(order.id))) {
    clearTimeout(timers.get(String(order.id)));
  }

  const delay = Math.max(
    0,
    new Date(order.expires_at).getTime() - Date.now()
  );

  const timer = setTimeout(
    () => finishPaymentTimer(order.id).catch(console.error),
    delay
  );

  timers.set(String(order.id), timer);
}

async function orderKeyboard(orderId) {
  return {
    reply_markup: {
      inline_keyboard: [
        [
          { text: "💳 Отправить реквизиты", callback_data: `send_${orderId}` }
        ],
        [
          { text: "💰 Изменить сумму", callback_data: `amount_${orderId}` },
          { text: "👁 Просмотреть", callback_data: `view_${orderId}` }
        ],
        [
          { text: "❌ Отменить заказ", callback_data: `cancel_${orderId}` }
        ]
      ]
    }
  };
}

bot.on("callback_query", async (query) => {
  if (String(query.data || "").startsWith("lang_")) {
    const language = query.data.slice(5);
    if (["ru", "uz", "uzc"].includes(language)) {
      await pool.query(
        `INSERT INTO customer_settings(customer_id,language) VALUES($1,$2)
         ON CONFLICT(customer_id) DO UPDATE SET language=EXCLUDED.language`,
        [String(query.from.id), language]
      );
      const confirmation = languageText(language, "Язык изменён на русский.", "Til o‘zbekcha (lotin) ga o‘zgartirildi.", "Тил ўзбекча (кирилл) га ўзгартирилди.");
      await bot.answerCallbackQuery(query.id, { text: confirmation });
      await bot.sendMessage(query.message.chat.id, confirmation);
    }
    return;
  }

  if (!isAdmin(query.from.id)) {
    return bot.answerCallbackQuery(query.id, {
      text: "Нет доступа"
    });
  }

  const callbackData = String(query.data || "");
  const callbackChatId = query.message?.chat?.id;

  // Удаление товара без ручного ввода ID: выбор по названию и подтверждение.
  if (callbackData.startsWith("delete_product_")) {
    const productId = Number(callbackData.slice("delete_product_".length));
    if (!Number.isInteger(productId) || productId < 1) {
      return bot.answerCallbackQuery(query.id, { text: "Неверный товар" });
    }
    const productResult = await pool.query("SELECT id,name,category,price FROM products WHERE id=$1", [productId]);
    if (!productResult.rows.length) {
      return bot.answerCallbackQuery(query.id, { text: "Товар уже удалён" });
    }
    const product = productResult.rows[0];
    await bot.sendMessage(
      callbackChatId,
      `Подтвердить удаление товара?\n\n${product.name}\n${product.category}\nЦена: ${money(product.price)}`,
      { reply_markup: { inline_keyboard: [[
        { text: "🗑 Да, удалить", callback_data: `confirm_delete_product_${product.id}` },
        { text: "Отмена", callback_data: `cancel_delete_product_${product.id}` }
      ]] } }
    );
    return bot.answerCallbackQuery(query.id);
  }

  if (callbackData.startsWith("confirm_delete_product_")) {
    const productId = Number(callbackData.slice("confirm_delete_product_".length));
    const deleted = await pool.query("DELETE FROM products WHERE id=$1 RETURNING name", [productId]);
    if (!deleted.rows.length) {
      await bot.answerCallbackQuery(query.id, { text: "Товар уже удалён" });
      return;
    }
    await bot.answerCallbackQuery(query.id, { text: "Товар удалён" });
    return bot.editMessageText(
      `✅ Товар «${deleted.rows[0].name}» удалён из каталога VIP HOUSE.`,
      { chat_id: callbackChatId, message_id: query.message.message_id }
    );
  }

  if (callbackData.startsWith("cancel_delete_product_")) {
    await bot.answerCallbackQuery(query.id, { text: "Удаление отменено" });
    return bot.editMessageText("Удаление товара отменено.", {
      chat_id: callbackChatId, message_id: query.message.message_id
    });
  }

  const [action, idText] = callbackData.split("_");
  const orderId = Number(idText);

  const result = await pool.query(
    "SELECT * FROM orders WHERE id=$1",
    [orderId]
  );

  if (!result.rows.length) {
    return bot.answerCallbackQuery(query.id, {
      text: "Заказ не найден"
    });
  }

  const order = result.rows[0];
  const chatId = query.message.chat.id;

  if (action === "view") {
    await bot.sendMessage(
      chatId,
      `Заказ #${order.id}\nКлиент: ${order.customer_name}\nТелефон: ${order.phone}\nАдрес: ${order.address}\nСумма заказа: ${money(order.total)}\nСумма оплаты: ${money(order.payment_amount || order.total)}\nСтатус: ${order.status}\n\nТовары:\n${order.items.map(x => `${x.name} × ${x.qty}`).join("\n")}`
    );
  }

  if (action === "amount") {
    states[chatId] = { step: "amount", orderId };
    await bot.sendMessage(
      chatId,
      "Введи окончательную сумму оплаты в сумах, например 100006."
    );
  }

  if (action === "send") {
    states[chatId] = { step: "payment", orderId };
    await bot.sendMessage(
      chatId,
      "Отправь реквизиты текстовым сообщением. Клиент увидит их в VIP HOUSE Mini App."
    );
  }

  if (action === "cancel") {
    await pool.query(
      "UPDATE orders SET status='cancelled', payment_details=NULL WHERE id=$1",
      [orderId]
    );
    if (timers.has(String(orderId))) {
      clearTimeout(timers.get(String(orderId)));
      timers.delete(String(orderId));
    }
    await bot.sendMessage(
      order.customer_id,
      languageText(
        order.language,
        `Заказ #${order.id} отменён.`,
        `#${order.id} buyurtmasi bekor qilindi.`,
        `#${order.id} буюртмаси бекор қилинди.`
      )
    );
    await bot.sendMessage(chatId, `Заказ #${order.id} отменён.`);
    await notifyQueue();
  }

  if (action === "paid") {
    if (order.status !== "receipt_sent") {
      await bot.answerCallbackQuery(query.id, { text: "Чек ещё не отправлен или заказ уже обработан." });
      return;
    }
    await pool.query(
      "UPDATE orders SET status='paid', payment_details=NULL WHERE id=$1",
      [orderId]
    );
    if (timers.has(String(orderId))) {
      clearTimeout(timers.get(String(orderId)));
      timers.delete(String(orderId));
    }
    await bot.sendMessage(
      order.customer_id,
      languageText(
        order.language,
        `Оплата заказа #${order.id} подтверждена. Спасибо за покупку!`,
        `#${order.id} buyurtmangiz to‘lovi tasdiqlandi. Xaridingiz uchun rahmat!`,
        `#${order.id} буюртмангиз тўлови тасдиқланди. Харидингиз учун раҳмат!`
      )
    );
    await bot.sendMessage(chatId, `✅ Оплата заказа #${order.id} подтверждена.`);
    await notifyQueue();
  }

  await bot.answerCallbackQuery(query.id);
});

bot.setMyCommands([
  { command: "start", description: "VIP HOUSE — открыть меню" },
  { command: "language", description: "Выбрать язык / Tilni tanlash" }
]).catch(error => console.error("Bot commands setup error:", error));

bot.on("message", async (msg) => {
  const chatId = msg.chat.id;
  const userId = String(msg.from.id);
  const textMessage = (msg.text || "").trim();

  // Единая обработка команд клиента. /start показывает приветствие,
  // /language открывает выбор языка. Кнопка Mini App остаётся в настройках BotFather.
  if (textMessage === "/start" || textMessage === "/language" || textMessage === "/lang") {
    const saved = await pool.query(
      "SELECT language FROM customer_settings WHERE customer_id=$1",
      [userId]
    );
    const current = saved.rows[0]?.language || "ru";

    if (textMessage === "/language" || textMessage === "/lang") {
      const prompt = languageText(
        current,
        "Выберите язык VIP HOUSE:",
        "VIP HOUSE tilini tanlang:",
        "VIP HOUSE тилини танланг:"
      );
      return bot.sendMessage(chatId, prompt, {
        reply_markup: { inline_keyboard: [
          [{ text: "🇷🇺 Русский", callback_data: "lang_ru" }],
          [{ text: "🇺🇿 O‘zbekcha", callback_data: "lang_uz" }],
          [{ text: "🇺🇿 Ўзбекча", callback_data: "lang_uzc" }]
        ] }
      });
    }

    if (isAdmin(msg.from.id)) return adminMenu(chatId);

    const welcome = languageText(
      current,
      "Добро пожаловать в VIP HOUSE! Откройте магазин кнопкой меню внизу. Для смены языка отправьте /language.",
      "VIP HOUSE ga xush kelibsiz! Do‘konni pastdagi menyu tugmasi orqali oching. Tilni almashtirish uchun /language yuboring.",
      "VIP HOUSE га хуш келибсиз! Дўконни пастдаги меню тугмаси орқали очинг. Тилни алмаштириш учун /language юборинг."
    );
    return bot.sendMessage(chatId, welcome);
  }

  if (!isAdmin(msg.from.id)) return;

  const state = states[chatId];

  if (msg.text === "🟢 Приём ВКЛ") {
    await setSetting("accepting", "true");
    await notifyQueue();
    return adminMenu(chatId);
  }

  if (msg.text === "🔴 Приём ВЫКЛ") {
    await setSetting("accepting", "false");
    return adminMenu(chatId);
  }

  if (msg.text === "⚙️ Лимит оплат") {
    states[chatId] = { step: "limit" };
    return bot.sendMessage(chatId, "Введи максимальное число активных оплат, например 3.");
  }

  if (msg.text === "⏱ Таймер оплаты") {
    states[chatId] = { step: "timer" };
    return bot.sendMessage(chatId, "Введи длительность оплаты в минутах, например 5 или 7.");
  }

  if (msg.text === "📦 Заказы" || msg.text === "⏳ Очередь") {
    const status = msg.text === "⏳ Очередь" ? "queued" : null;
    const result = status
      ? await pool.query("SELECT * FROM orders WHERE status=$1 ORDER BY created_at DESC LIMIT 20", [status])
      : await pool.query("SELECT * FROM orders ORDER BY created_at DESC LIMIT 20");

    if (!result.rows.length) {
      return bot.sendMessage(chatId, "Заказов пока нет.");
    }

    for (const order of result.rows) {
      await bot.sendMessage(
        chatId,
        `Заказ #${order.id}\n${order.customer_name}\n${order.phone}\nСумма: ${money(order.total)}\nСтатус: ${order.status}`,
        await orderKeyboard(order.id)
      );
    }
    return;
  }

  if (!state) return;

  if (state.step === "limit" || state.step === "timer") {
    const value = Number(msg.text);

    if (!Number.isInteger(value) || value < 1 || value > 1440) {
      return bot.sendMessage(chatId, "Введи целое число от 1 до 1440.");
    }

    await setSetting(
      state.step === "limit" ? "max_active" : "timer_minutes",
      value
    );

    delete states[chatId];
    await adminMenu(chatId);
    await notifyQueue();
    return;
  }

  if (state.step === "amount") {
    const amount = Number(msg.text);

    if (!Number.isFinite(amount) || amount <= 0) {
      return bot.sendMessage(chatId, "Введи корректную сумму.");
    }

    await pool.query(
      "UPDATE orders SET payment_amount=$1 WHERE id=$2",
      [amount, state.orderId]
    );

    delete states[chatId];
    return bot.sendMessage(
      chatId,
      `Сумма оплаты заказа #${state.orderId}: ${money(amount)}. Теперь нажми «Отправить реквизиты» в сообщении заказа.`
    );
  }

    if (state.step === "payment") {
    const orderId = state.orderId;

    if (!msg.text || !msg.text.trim()) {
      return bot.sendMessage(chatId, "Отправь реквизиты текстом.");
    }

    const result = await pool.query(
      "SELECT * FROM orders WHERE id=$1",
      [orderId]
    );

    if (!result.rows.length) {
      delete states[chatId];
      return bot.sendMessage(chatId, "Заказ не найден.");
    }

    const order = result.rows[0];
    const minutes = Number(await setting("timer_minutes") || 7);
    const expiresAt = new Date(Date.now() + minutes * 60000);

    await pool.query(
      `UPDATE orders SET status='waiting_payment',
       payment_details=$1, timer_minutes=$2, expires_at=$3,
       payment_message_id=NULL, payment_chat_id=NULL
       WHERE id=$4`,
      [msg.text.trim(), minutes, expiresAt, orderId]
    );

    delete states[chatId];
    startTimer({ ...order, expires_at: expiresAt });

    const notice = languageText(
      order.language,
      `Реквизиты для заказа #${orderId} доступны в VIP HOUSE Mini App.`,
      `#${orderId} buyurtma rekvizitlari VIP HOUSE Mini App ichida mavjud.`,
      `#${orderId} буюртма реквизитлари VIP HOUSE Mini App ичида мавжуд.`
    );

    await bot.sendMessage(order.customer_id, notice, {
      reply_markup: {
        inline_keyboard: [[{
          text: "Открыть VIP HOUSE",
          web_app: {
            url: "https://vip-house-webapp-uz.onrender.com"
          }
        }]]
      }
    });

    await bot.sendMessage(
      chatId,
      `Реквизиты сохранены для заказа #${orderId}. Таймер: ${minutes} минут.`
    );
  }
});

// Сохранение языка пользователя из Telegram Mini App для сообщений бота
app.post("/api/user/language", async (req, res) => {
  try {
    const user = verifyTelegram(req.body.initData);
    const language = ["ru", "uz", "uzc"].includes(req.body.language) ? req.body.language : null;
    if (!user || !user.id) return res.status(401).json({ error: "Telegram authorization failed" });
    if (!language) return res.status(400).json({ error: "Unsupported language" });
    await pool.query(
      `INSERT INTO customer_settings(customer_id,language) VALUES($1,$2)
       ON CONFLICT(customer_id) DO UPDATE SET language=EXCLUDED.language`,
      [String(user.id), language]
    );
    return res.json({ ok: true, language });
  } catch (error) {
    console.error("Language save error:", error);
    return res.status(500).json({ error: "Could not save language" });
  }
});

// Synchronize language preference between Telegram bot and Mini App.


app.get("/api/user/language", async (req, res) => {
  try {
    const user = verifyTelegram(req.get("X-Telegram-Init-Data"));
    if (!user?.id) return res.status(401).json({ error: "Telegram authorization failed" });
    const result = await pool.query("SELECT language FROM customer_settings WHERE customer_id=$1", [String(user.id)]);
    return res.json({ language: result.rows[0]?.language || "ru" });
  } catch (error) {
    console.error("Language read error:", error);
    return res.status(500).json({ error: "Could not load language" });
  }
});

// Создание заказа из Mini App
app.post("/api/orders", async (req, res) => {
  try {
    const user = verifyTelegram(req.body.initData);

    if (!user || !user.id) {
      return res.status(401).json({ error: "Telegram authorization failed" });
    }

    const { name, phone, address, language, items } = req.body;

    if (!phone || !Array.isArray(items) || !items.length) {
      return res.status(400).json({ error: "Заполните данные заказа" });
    }

    const cleanItems = [];
    let total = 0;

    for (const item of items) {
      const product = await pool.query(
        "SELECT id,name,price FROM products WHERE id=$1",
        [Number(item.id)]
      );

      if (!product.rows.length) {
        return res.status(400).json({ error: "Товар не найден" });
      }

      const qty = Number(item.qty);

      if (!Number.isInteger(qty) || qty < 1 || qty > 50) {
        return res.status(400).json({ error: "Неверное количество товара" });
      }

      const p = product.rows[0];
      total += Number(p.price) * qty;
      cleanItems.push({
        id: p.id,
        name: p.name,
        price: Number(p.price),
        qty
      });
    }

    const accepting = await setting("accepting");
    const max = Number(await setting("max_active") || 3);

    const active = await pool.query(
      "SELECT COUNT(*) FROM orders WHERE status='waiting_payment'"
    );

    const canAccept =
      accepting === "true" &&
      Number(active.rows[0].count) < max;

    const status = canAccept ? "queued" : "queued";

    const selectedLanguage = ["ru", "uz", "uzc"].includes(language) ? language : "ru";

    await pool.query(
      `INSERT INTO customer_settings(customer_id,language) VALUES($1,$2)
       ON CONFLICT(customer_id) DO UPDATE SET language=EXCLUDED.language`,
      [String(user.id), selectedLanguage]
    );

    const created = await pool.query(
      `INSERT INTO orders
       (customer_id,customer_name,phone,address,language,items,total,status)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING id`,
      [
        String(user.id),
        name || user.first_name || "",
        phone,
        address || "",
        selectedLanguage,
        JSON.stringify(cleanItems),
        total,
        status
      ]
    );

    const id = created.rows[0].id;

    await bot.sendMessage(
      ADMIN_ID,
      `🛍 НОВЫЙ ЗАКАЗ #${id}\n\nКлиент: ${name || user.first_name || ""}\nTelegram ID: ${user.id}\nТелефон: ${phone}\nАдрес: ${address}\n\n${cleanItems.map(x => `${x.name} × ${x.qty}`).join("\n")}\n\nСумма заказа: ${money(total)}\nСтатус: очередь`,
      await orderKeyboard(id)
    );

    await bot.sendMessage(
      user.id,
      languageText(
        language,
        `Заказ #${id} принят. Сейчас все реквизиты заняты или магазин временно не принимает оплаты. Мы сообщим вам, когда появится возможность оплатить.`,
        `#${id} buyurtmangiz qabul qilindi. Hozir to‘lov rekvizitlari band. Imkoniyat paydo bo‘lganda xabar beramiz.`,
        `#${id} буюртмангиз қабул қилинди. Ҳозир тўлов реквизитлари банд. Имконият пайдо бўлганда хабар берамиз.`
      )
    );

    res.json({ ok: true, orderId: id, status: "queued" });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Order creation failed" });
  }
});

// Получение статуса заказа и реквизитов для Mini App
app.post("/api/orders/:id/status", async (req, res) => {
  try {
    const user = verifyTelegram(req.body.initData);

    if (!user || !user.id) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const result = await pool.query(
      `SELECT id, customer_id, total, payment_amount,
              status, payment_details, expires_at, timer_minutes
       FROM orders
       WHERE id=$1 AND customer_id=$2`,
      [req.params.id, String(user.id)]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Заказ не найден" });
    }

    const order = result.rows[0];

    if (
      order.status === "waiting_payment" &&
      order.expires_at &&
      new Date(order.expires_at).getTime() <= Date.now()
    ) {
      await pool.query(
        "UPDATE orders SET status='expired', payment_details=NULL WHERE id=$1",
        [order.id]
      );

      order.status = "expired";
      order.payment_details = null;
    }

    res.json({
      ok: true,
      order: {
        id: order.id,
        status: order.status,
        total: Number(order.total),
        paymentAmount: Number(order.payment_amount || order.total),
        paymentDetails:
          order.status === "waiting_payment"
            ? order.payment_details
            : null,
        expiresAt:
          order.status === "waiting_payment"
            ? order.expires_at
            : null,
        timerMinutes: order.timer_minutes
      }
    });
  } catch (e) {
    console.error("Order status error:", e);
    res.status(500).json({
      error: "Не удалось загрузить заказ"
    });
  }
});
// Приём чека из Mini App (фото в base64)
app.post("/api/orders/:id/receipt", async (req, res) => {
  try {
    const user = verifyTelegram(req.body.initData);

    if (!user) return res.status(401).json({ error: "Unauthorized" });

    const { image, mimeType } = req.body;

    if (!image || !["image/jpeg", "image/png", "image/webp"].includes(mimeType)) {
      return res.status(400).json({ error: "Нужна фотография чека" });
    }

    const buffer = Buffer.from(image, "base64");

    if (!buffer.length || buffer.length > 5 * 1024 * 1024) {
      return res.status(400).json({ error: "Размер чека должен быть до 5 МБ" });
    }

    const result = await pool.query(
      "SELECT * FROM orders WHERE id=$1 AND customer_id=$2",
      [req.params.id, String(user.id)]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Заказ не найден" });
    }

    const order = result.rows[0];

    if (order.status !== "waiting_payment") {
      return res.status(400).json({ error: "Заказ не ожидает оплату" });
    }

    await pool.query(
      "UPDATE orders SET receipt=$1,receipt_type=$2,status='receipt_sent' WHERE id=$3",
      [buffer, mimeType, order.id]
    );

    await bot.sendPhoto(ADMIN_ID, buffer, {
      caption: `🧾 ЧЕК ПО ЗАКАЗУ #${order.id}\nКлиент: ${order.customer_name}\nТелефон: ${order.phone}\nСумма: ${money(order.payment_amount || order.total)}\n\nПроверь оплату вручную.`
    });

    await bot.sendMessage(
      ADMIN_ID,
      `Заказ #${order.id}: проверь чек и подтверди оплату кнопкой ниже.`,
      { reply_markup: { inline_keyboard: [[
        { text: "✅ Подтвердить оплату", callback_data: `paid_${order.id}` }
      ]] } }
    );

    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Receipt upload failed" });
  }
});

// Подтверждение оплаты выполняется только администратором в Telegram
// через кнопку «Подтвердить оплату» под уведомлением о чеке.
// Публичный endpoint с x-admin-id отключён, так как этот заголовок можно подделать.

app.get("/healthz", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.status(200).json({ ok: true, service: "vip-house", uptime: Math.floor(process.uptime()) });
  } catch (error) {
    console.error("[VIP HOUSE] Health check failed:", error.message);
    res.status(503).json({ ok: false });
  }
});

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.get("/api/products", async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT * FROM products ORDER BY id DESC"
    );
    res.json(result.rows);
  } catch (e) {
    res.status(500).json({ error: "Database error" });
  }
});

// Существующее управление товарами
bot.on("message", async (msg) => {
  if (!isAdmin(msg.from.id)) return;

  const id = msg.chat.id;
  const state = states[id];

  if (msg.text === "➕ Добавить товар") {
    states[id] = { step: "category", product: {} };
    return bot.sendMessage(id, "Выбери категорию: Смартфоны, Наушники, Часы или Ноутбуки");
  }

  if (msg.text === "📦 Все товары") {
    const r = await pool.query("SELECT * FROM products ORDER BY id DESC");
    if (!r.rows.length) return bot.sendMessage(id, "Каталог пуст.");
    for (const p of r.rows) {
      await bot.sendMessage(id, `#${p.id} ${p.name}\n${p.category}\nЦена: ${money(p.price)}`);
    }
    return;
  }

  if (msg.text === "✏️ Изменить товар") {
    states[id] = { step: "edit_id" };
    return bot.sendMessage(id, "Введи ID товара.");
  }

  if (msg.text === "🗑 Удалить товар") {
    delete states[id];
    const products = await pool.query("SELECT id,name,category,price FROM products ORDER BY id DESC");
    if (!products.rows.length) return bot.sendMessage(id, "Каталог пуст — удалять нечего.", adminKeyboard);
    await bot.sendMessage(id, "🗑 Выбери товар, который нужно удалить:");
    for (const product of products.rows) {
      await bot.sendMessage(
        id,
        `📦 ${product.name}\n${product.category} · ${money(product.price)}`,
        { reply_markup: { inline_keyboard: [[
          { text: `🗑 Удалить: ${product.name}`.slice(0, 60), callback_data: `delete_product_${product.id}` }
        ]] } }
      );
    }
    return;
  }

  if (!state || !state.product) return;

  if (state.step === "category") {
    if (!["Смартфоны", "Наушники", "Часы", "Ноутбуки"].includes(msg.text)) {
      return bot.sendMessage(id, "Выбери одну из категорий.");
    }
    state.product.category = msg.text;
    state.step = "name";
    return bot.sendMessage(id, "Название товара?");
  }

  if (state.step === "name") {
    state.product.name = msg.text;
    state.step = "price";
    return bot.sendMessage(id, "Цена в сумах?");
  }

  if (state.step === "price") {
    const price = Number(msg.text);
    if (!Number.isFinite(price) || price <= 0) {
      return bot.sendMessage(id, "Введи корректную цену.");
    }
    state.product.price = price;
    state.step = "description";
    return bot.sendMessage(id, "Описание товара?");
  }

  if (state.step === "description") {
    state.product.description = msg.text || "";
    state.step = "photo";
    return bot.sendMessage(id, "Отправь фото товара или /skip.");
  }

  if (state.step === "photo" && msg.text === "/skip") {
    state.product.photo = "";
    return saveProduct(id, state);
  }

  if (state.step === "photo" && msg.photo) {
    state.product.photo = msg.photo[msg.photo.length - 1].file_id;
    return saveProduct(id, state);
  }

  if (state.step === "edit_id") {
    const r = await pool.query("SELECT id FROM products WHERE id=$1", [Number(msg.text)]);
    if (!r.rows.length) return bot.sendMessage(id, "Товар не найден.");
    states[id] = { step: "edit_field", productId: Number(msg.text) };
    return bot.sendMessage(id, "Что изменить? name, price или description");
  }

  if (state.step === "edit_field") {
    if (!["name", "price", "description"].includes(msg.text)) {
      return bot.sendMessage(id, "Напиши name, price или description.");
    }
    state.field = msg.text;
    state.step = "edit_value";
    return bot.sendMessage(id, "Введи новое значение.");
  }

  if (state.step === "edit_value") {
    if (state.field === "price" && (!Number.isFinite(Number(msg.text)) || Number(msg.text) <= 0)) {
      return bot.sendMessage(id, "Неверная цена.");
    }
    await pool.query(
      `UPDATE products SET ${state.field}=$1 WHERE id=$2`,
      [msg.text, state.productId]
    );
    delete states[id];
    return bot.sendMessage(id, "Товар обновлён.", adminKeyboard);
  }

});

async function saveProduct(id, state) {
  const p = state.product;
  await pool.query(
    `INSERT INTO products(category,name,price,description,photo)
     VALUES($1,$2,$3,$4,$5)`,
    [p.category, p.name, p.price, p.description, p.photo]
  );
  delete states[id];
  bot.sendMessage(id, "✅ Товар добавлен в VIP HOUSE!", adminKeyboard);
}

init().then(async () => {
  app.listen(PORT, () => {
    console.log("VIP HOUSE server started on " + PORT);
  });

  try {
    const me = await bot.getMe();
    console.log(`VIP HOUSE Telegram bot connected: @${me.username}`);
  } catch (error) {
    console.error("[VIP HOUSE] Telegram bot startup check failed:", error.message || error);
  }

  const pending = await pool.query(
    "SELECT * FROM orders WHERE status='waiting_payment' AND expires_at > NOW()"
  );

  for (const order of pending.rows) startTimer(order);
}).catch(error => {
  console.error(error);
  process.exit(1);
});
