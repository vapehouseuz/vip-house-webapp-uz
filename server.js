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
    CREATE TABLE IF NOT EXISTS categories (
      id SERIAL PRIMARY KEY,
      name_ru TEXT NOT NULL UNIQUE,
      name_uz TEXT NOT NULL,
      name_uzc TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);
  await pool.query(`
    INSERT INTO categories(name_ru,name_uz,name_uzc) VALUES
      ('Смартфоны','Smartfonlar','Смартфонлар'),
      ('Наушники','Quloqchinlar','Қулоқчинлар'),
      ('Часы','Soatlar','Соатлар'),
      ('Ноутбуки','Noutbuklar','Ноутбуклар')
    ON CONFLICT(name_ru) DO NOTHING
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

  await pool.query(`
    ALTER TABLE products
      ADD COLUMN IF NOT EXISTS name_uz TEXT DEFAULT '',
      ADD COLUMN IF NOT EXISTS name_uzc TEXT DEFAULT '',
      ADD COLUMN IF NOT EXISTS description_uz TEXT DEFAULT '',
      ADD COLUMN IF NOT EXISTS description_uzc TEXT DEFAULT ''
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS billboards (
      id SERIAL PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'Акция',
      title_ru TEXT NOT NULL,
      title_uz TEXT NOT NULL DEFAULT '',
      title_uzc TEXT NOT NULL DEFAULT '',
      description_ru TEXT NOT NULL DEFAULT '',
      description_uz TEXT NOT NULL DEFAULT '',
      description_uzc TEXT NOT NULL DEFAULT '',
      photo TEXT NOT NULL DEFAULT '',
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_details TEXT");
  await pool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'manual'");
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
    CREATE TABLE IF NOT EXISTS wallet_accounts (
      customer_id TEXT PRIMARY KEY,
      balance NUMERIC NOT NULL DEFAULT 0 CHECK (balance >= 0),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS wallet_topups (
      id BIGSERIAL PRIMARY KEY, customer_id TEXT NOT NULL, customer_name TEXT DEFAULT '',
      amount NUMERIC NOT NULL CHECK (amount > 0), status TEXT NOT NULL DEFAULT 'receipt_sent',
      receipt BYTEA, receipt_type TEXT, created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      processed_at TIMESTAMP
    )
  `);
  await pool.query(`
    ALTER TABLE wallet_topups ADD COLUMN IF NOT EXISTS payment_details TEXT;
    ALTER TABLE wallet_topups ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP;
    ALTER TABLE wallet_topups ADD COLUMN IF NOT EXISTS timer_minutes INTEGER DEFAULT 7;
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS wallet_transactions (
      id BIGSERIAL PRIMARY KEY, customer_id TEXT NOT NULL, type TEXT NOT NULL,
      amount NUMERIC NOT NULL, related_id BIGINT, created_at TIMESTAMP NOT NULL DEFAULT NOW()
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
      ["📊 Сводка заказов"],
      ["🟢 Приём ВКЛ", "🔴 Приём ВЫКЛ"],
      ["⚙️ Лимит оплат", "⏱ Таймер оплаты"],
      ["➕ Добавить товар", "📦 Все товары"],
      ["✏️ Изменить товар", "🗑 Удалить товар"],
      ["🗂 Категории каталога", "🎯 Биллборды / акции"],
      ["🏠 Дизайн главной страницы"]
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
  if (callbackData.startsWith("topup_send_")) {
    const topupId = Number(callbackData.slice("topup_send_".length));
    const r = await pool.query("SELECT id,status FROM wallet_topups WHERE id=$1", [topupId]);
    if (!r.rows.length || r.rows[0].status !== "awaiting_receipt") return bot.answerCallbackQuery(query.id, {text:"Заявка уже недоступна"});
    states[callbackChatId] = {step:"wallet_topup_details", topupId};
    await bot.answerCallbackQuery(query.id);
    return bot.sendMessage(callbackChatId, `Отправьте одним сообщением реквизиты для пополнения #${topupId}.`);
  }
  if (callbackData.startsWith("topup_amount_")) {
    const topupId = Number(callbackData.slice("topup_amount_".length));
    states[callbackChatId] = {step:"wallet_topup_amount", topupId};
    await bot.answerCallbackQuery(query.id);
    return bot.sendMessage(callbackChatId, `Введите новую сумму для пополнения #${topupId} (10 000–100 000 000 сум).`);
  }
  if (callbackData.startsWith("topup_timer_")) {
    const parts = callbackData.split("_");
    const topupId = Number(parts[2]), minutes = Number(parts[3]);
    const state = states[callbackChatId];
    if (!state || state.step !== "wallet_topup_timer" || state.topupId !== topupId || ![5,7,10].includes(minutes)) return bot.answerCallbackQuery(query.id,{text:"Сессия выбора времени истекла. Нажмите «Отправить реквизиты» снова."});
    const updated = await pool.query("UPDATE wallet_topups SET payment_details=$1,timer_minutes=$2,expires_at=NOW()+($2 * INTERVAL '1 minute') WHERE id=$3 AND status='awaiting_receipt' RETURNING *", [state.details, minutes, topupId]);
    delete states[callbackChatId];
    if (!updated.rows.length) return bot.answerCallbackQuery(query.id,{text:"Заявка уже обработана"});
    const t = updated.rows[0];
    await bot.sendMessage(t.customer_id, `💳 Реквизиты для пополнения VIP HOUSE #${t.id}
Сумма: ${money(t.amount)}

${t.payment_details}

⏳ Время на оплату: ${minutes} минут. Отправьте фото чека в Mini App до окончания таймера. Баланс будет пополнен только после ручной проверки администратором.`);
    await bot.answerCallbackQuery(query.id,{text:`Реквизиты отправлены клиенту на ${minutes} минут`});
    return bot.sendMessage(callbackChatId, `✅ Реквизиты по заявке #${t.id} отправлены клиенту. Таймер: ${minutes} минут.`);
  }
  if (callbackData.startsWith("topup_reject_")) {
    const topupId = Number(callbackData.slice("topup_reject_".length));
    const r = await pool.query("UPDATE wallet_topups SET status='rejected',processed_at=NOW() WHERE id=$1 AND status='awaiting_receipt' RETURNING *",[topupId]);
    if (!r.rows.length) return bot.answerCallbackQuery(query.id,{text:"Заявка уже обработана"});
    await bot.sendMessage(r.rows[0].customer_id,`❌ Заявка на пополнение #${topupId} отклонена. Поддержка: @viphouse_admin`);
    await bot.answerCallbackQuery(query.id,{text:"Заявка отклонена"});
    return bot.editMessageText(`❌ ЗАЯВКА ОТКЛОНЕНА #${topupId}`,{chat_id:callbackChatId,message_id:query.message.message_id});
  }

  if (callbackData.startsWith("topup_ok_") || callbackData.startsWith("topup_no_")) {
    const approve = callbackData.startsWith("topup_ok_");
    const topupId = Number(callbackData.slice(9));
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const locked = await client.query("SELECT * FROM wallet_topups WHERE id=$1 FOR UPDATE", [topupId]);
      if (!locked.rows.length || locked.rows[0].status !== "receipt_sent") {
        await client.query("ROLLBACK");
        await bot.answerCallbackQuery(query.id, { text: "Заявка уже обработана или не найдена." });
        return;
      }
      const topup = locked.rows[0];
      if (approve) {
        await client.query(`INSERT INTO wallet_accounts(customer_id,balance) VALUES($1,$2)
          ON CONFLICT(customer_id) DO UPDATE SET balance=wallet_accounts.balance+EXCLUDED.balance,updated_at=NOW()`, [topup.customer_id, topup.amount]);
        await client.query("INSERT INTO wallet_transactions(customer_id,type,amount,related_id) VALUES($1,'topup',$2,$3)", [topup.customer_id, topup.amount, topup.id]);
      }
      await client.query("UPDATE wallet_topups SET status=$1,processed_at=NOW() WHERE id=$2", [approve ? "paid" : "rejected", topup.id]);
      await client.query("COMMIT");
      await bot.sendMessage(topup.customer_id, approve
        ? `✅ Пополнение #${topup.id} подтверждено. На кошелёк зачислено ${money(topup.amount)}.`
        : `❌ Пополнение #${topup.id} отклонено. Свяжитесь с поддержкой @viphouse_admin.`);
      await bot.answerCallbackQuery(query.id, { text: approve ? "Баланс пополнен" : "Заявка отклонена" });
      return bot.editMessageCaption(`${approve ? "✅ ПОДТВЕРЖДЕНО" : "❌ ОТКЛОНЕНО"}
Пополнение #${topup.id}
Клиент: ${topup.customer_name}
Сумма: ${money(topup.amount)}`, { chat_id: callbackChatId, message_id: query.message.message_id });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("Wallet top-up decision error:", error);
      return bot.answerCallbackQuery(query.id, { text: "Ошибка обработки. Попробуйте ещё раз." });
    } finally { client.release(); }
  }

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

  if (callbackData === "bill_add" || callbackData.startsWith("bill_edit_")) {
    let existing = null;
    if (callbackData.startsWith("bill_edit_")) {
      const billId = Number(callbackData.slice("bill_edit_".length));
      const r = await pool.query("SELECT * FROM billboards WHERE id=$1", [billId]);
      if (!r.rows.length) return bot.answerCallbackQuery(query.id, { text: "Баннер не найден" });
      existing = r.rows[0];
    }
    states[callbackChatId] = {
      step: existing ? "bill_kind" : "bill_kind",
      billboard: existing ? { ...existing, editingId: existing.id } : {}
    };
    await bot.answerCallbackQuery(query.id);
    return bot.sendMessage(callbackChatId, "Тип баннера? Напишите: Новинки, Скидки или Акции.");
  }
  if (callbackData.startsWith("bill_del_")) {
    const billId = Number(callbackData.slice("bill_del_".length));
    const r = await pool.query("DELETE FROM billboards WHERE id=$1 RETURNING title_ru", [billId]);
    await bot.answerCallbackQuery(query.id, { text: r.rows.length ? "Баннер удалён" : "Баннер не найден" });
    if (r.rows.length) return bot.sendMessage(callbackChatId, `🗑 Баннер «${r.rows[0].title_ru}» удалён.`, adminKeyboard);
    return;
  }

  if (callbackData === "home_design") {
    const fields = [
      ["header_subtitle", "Подзаголовок шапки"],
      ["hero_eyebrow", "Маленькая надпись над приветствием"],
      ["hero_title", "Главный заголовок"],
      ["hero_description", "Описание приветственного блока"],
      ["hero_button", "Текст кнопки обновления каталога"],
      ["footer_brand", "Надпись внизу сайта"],
      ["footer_tagline", "Подзаголовок внизу сайта"],
      ["footer_promise", "Нижняя строка / слоган"]
    ];
    const rows = fields.map(([key,label]) => ([{
      text: label, callback_data: `home_edit_${key}`
    }]));
    rows.push([{text:"Готово",callback_data:"home_done"}]);
    await bot.answerCallbackQuery(query.id);
    return bot.sendMessage(callbackChatId,
      "🏠 Дизайн главной страницы VIP HOUSE\n\nВыберите элемент для изменения. Для каждого элемента бот запросит русский, узбекский латиницей и узбекский кириллицей.",
      {reply_markup:{inline_keyboard:rows}});
  }
  if (callbackData.startsWith("home_edit_")) {
    const key = callbackData.slice("home_edit_".length);
    const allowed = new Set(["header_subtitle","hero_eyebrow","hero_title","hero_description","hero_button","footer_brand","footer_tagline","footer_promise"]);
    if (!allowed.has(key)) return bot.answerCallbackQuery(query.id,{text:"Неизвестный элемент"});
    states[callbackChatId] = {step:"home_ru",homeKey:key,homeValues:{}};
    await bot.answerCallbackQuery(query.id);
    return bot.sendMessage(callbackChatId,"Введите новый текст на русском языке:");
  }
  if (callbackData === "home_done") {
    await bot.answerCallbackQuery(query.id);
    return bot.sendMessage(callbackChatId,"Настройки главной страницы сохранены.",adminKeyboard);
  }

  if (callbackData === "cat_add") {
    states[callbackChatId] = { step: "category_add_ru", category: {} };
    await bot.answerCallbackQuery(query.id);
    return bot.sendMessage(callbackChatId, "Введите название новой категории на русском языке:");
  }
  if (callbackData.startsWith("cat_edit_")) {
    const catId = Number(callbackData.slice("cat_edit_".length));
    const r = await pool.query("SELECT * FROM categories WHERE id=$1", [catId]);
    if (!r.rows.length) return bot.answerCallbackQuery(query.id, { text: "Категория не найдена" });
    states[callbackChatId] = { step: "category_edit_ru", categoryId: catId, category: {} };
    await bot.answerCallbackQuery(query.id);
    return bot.sendMessage(callbackChatId, `Новое название на русском для «${r.rows[0].name_ru}»:`);
  }
  if (callbackData.startsWith("cat_del_")) {
    const catId = Number(callbackData.slice("cat_del_".length));
    const r = await pool.query("SELECT * FROM categories WHERE id=$1", [catId]);
    if (!r.rows.length) return bot.answerCallbackQuery(query.id, { text: "Категория не найдена" });
    const used = await pool.query("SELECT COUNT(*) FROM products WHERE category=$1", [r.rows[0].name_ru]);
    if (Number(used.rows[0].count) > 0) {
      await bot.answerCallbackQuery(query.id, { text: "Сначала переместите товары из этой категории", show_alert: true });
      return bot.sendMessage(callbackChatId, `Нельзя удалить «${r.rows[0].name_ru}»: в ней ${used.rows[0].count} товар(ов). Сначала измените категорию этих товаров.`);
    }
    await pool.query("DELETE FROM categories WHERE id=$1", [catId]);
    await bot.answerCallbackQuery(query.id, { text: "Категория удалена" });
    return bot.editMessageText(`🗑 Категория «${r.rows[0].name_ru}» удалена.`, { chat_id: callbackChatId, message_id: query.message.message_id });
  }
  if (callbackData.startsWith("pick_category_")) {
    const catId = Number(callbackData.slice("pick_category_".length));
    const r = await pool.query("SELECT name_ru FROM categories WHERE id=$1", [catId]);
    if (!r.rows.length) return bot.answerCallbackQuery(query.id, { text: "Категория не найдена" });
    states[callbackChatId] = { step: "name_ru", product: { category: r.rows[0].name_ru } };
    await bot.answerCallbackQuery(query.id, { text: r.rows[0].name_ru });
    return bot.sendMessage(callbackChatId, "Название товара на русском языке:");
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
  { command: "language", description: "Выбрать язык / Tilni tanlash" },
  { command: "orders", description: "Сводка заказов VIP HOUSE" }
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

  if (textMessage === "/orders" || textMessage === "📊 Сводка заказов") {
    const counts = await pool.query(`SELECT status,COUNT(*)::int AS count FROM orders GROUP BY status`);
    const totals = Object.fromEntries(counts.rows.map(r => [r.status, r.count]));
    const recent = await pool.query(`SELECT id,customer_name,total,status,created_at FROM orders WHERE status IN ('paid','queued','waiting_payment','receipt_sent') ORDER BY created_at DESC LIMIT 12`);
    const lines = recent.rows.map(o => `#${o.id} · ${o.customer_name || 'Клиент'} · ${money(o.total)} · ${o.status}`);
    return bot.sendMessage(chatId, `📊 СВОДКА VIP HOUSE\n\nОплачены, ожидают отправки: ${totals.paid || 0}\nВ очереди: ${totals.queued || 0}\nОжидают оплаты: ${totals.waiting_payment || 0}\nЧеки на проверке: ${totals.receipt_sent || 0}\nОтменены: ${totals.cancelled || 0}\nИстекли: ${totals.expired || 0}\n\nПоследние заказы:\n${lines.join('\n') || 'Нет заказов.'}`, adminKeyboard);
  }

  const state = states[chatId];

  if (state?.step === "wallet_topup_amount") {
    const amount = Number(textMessage.replace(/[\s,]/g,""));
    if (!Number.isSafeInteger(amount) || amount < 10000 || amount > 100000000) return bot.sendMessage(chatId,"Введите целое число от 10 000 до 100 000 000.");
    const r = await pool.query("UPDATE wallet_topups SET amount=$1 WHERE id=$2 AND status='awaiting_receipt' RETURNING id",[amount,state.topupId]);
    delete states[chatId];
    if (!r.rows.length) return bot.sendMessage(chatId,"Заявка уже обработана или не найдена.");
    await bot.sendMessage(chatId,`✅ Сумма заявки #${state.topupId} изменена на ${money(amount)}. Теперь нажмите «Отправить реквизиты» в исходном сообщении.`);
    return;
  }
  if (state?.step === "wallet_topup_details") {
    if (!textMessage || textMessage.length > 3000) return bot.sendMessage(chatId,"Отправьте текст реквизитов (до 3000 символов).");
    states[chatId] = {step:"wallet_topup_timer",topupId:state.topupId,details:textMessage};
    return bot.sendMessage(chatId,`Выберите время оплаты для заявки #${state.topupId}:`,{reply_markup:{inline_keyboard:[[{text:"5 минут",callback_data:`topup_timer_${state.topupId}_5`},{text:"7 минут",callback_data:`topup_timer_${state.topupId}_7`},{text:"10 минут",callback_data:`topup_timer_${state.topupId}_10`}]]}});
  }

  if (textMessage === "🏠 Дизайн главной страницы") {
    const fields = [
      ["header_subtitle", "Шапка: подзаголовок"],
      ["hero_eyebrow", "Приветствие: маленькая надпись"],
      ["hero_title", "Приветствие: главный заголовок"],
      ["hero_description", "Приветствие: описание"],
      ["hero_button", "Приветствие: текст кнопки"],
      ["footer_brand", "Низ сайта: VIP HOUSE"],
      ["footer_tagline", "Низ сайта: подзаголовок"],
      ["footer_promise", "Низ сайта: нижняя строка"]
    ];
    const keyboard = fields.map(([key,label]) => ([{
      text: label, callback_data: `home_edit_${key}`
    }]));
    keyboard.push([{text:"↩️ Назад в меню",callback_data:"home_done"}]);
    return bot.sendMessage(chatId,
      "🏠 ДИЗАЙН ГЛАВНОЙ СТРАНИЦЫ\n\nВыберите элемент. Бот запросит текст на русском, узбекском латиницей и узбекском кириллицей.",
      {reply_markup:{inline_keyboard:keyboard}});
  }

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
  const client = await pool.connect();
  try {
    const user = verifyTelegram(req.body.initData);
    if (!user?.id) return res.status(401).json({ error: "Telegram authorization failed" });
    const { name, phone, address, language, items } = req.body;
    const paymentMethod = req.body.paymentMethod === "wallet" ? "wallet" : "manual";
    if (!phone || !Array.isArray(items) || !items.length) return res.status(400).json({ error: "Заполните данные заказа" });
    const cleanItems = []; let total = 0;
    for (const item of items) {
      const product = await client.query("SELECT id,name,price FROM products WHERE id=$1", [Number(item.id)]);
      if (!product.rows.length) return res.status(400).json({ error: "Товар не найден" });
      const qty = Number(item.qty);
      if (!Number.isInteger(qty) || qty < 1 || qty > 50) return res.status(400).json({ error: "Неверное количество товара" });
      const p = product.rows[0]; total += Number(p.price) * qty;
      cleanItems.push({ id:p.id, name:p.name, price:Number(p.price), qty });
    }
    const selectedLanguage = ["ru","uz","uzc"].includes(language) ? language : "ru";
    await client.query("BEGIN");
    let status = "queued";
    if (paymentMethod === "wallet") {
      const wallet = await client.query("SELECT balance FROM wallet_accounts WHERE customer_id=$1 FOR UPDATE", [String(user.id)]);
      const balance = Number(wallet.rows[0]?.balance || 0);
      if (balance < total) { await client.query("ROLLBACK"); return res.status(400).json({ error: "Недостаточно средств в кошельке. Пополните баланс или выберите оплату по реквизитам." }); }
      await client.query("UPDATE wallet_accounts SET balance=balance-$1,updated_at=NOW() WHERE customer_id=$2", [total,String(user.id)]);
      status = "paid";
    }
    await client.query(`INSERT INTO customer_settings(customer_id,language) VALUES($1,$2) ON CONFLICT(customer_id) DO UPDATE SET language=EXCLUDED.language`, [String(user.id),selectedLanguage]);
    const created = await client.query(`INSERT INTO orders(customer_id,customer_name,phone,address,language,items,total,status,payment_method) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`, [String(user.id),name || user.first_name || "",phone,address || "",selectedLanguage,JSON.stringify(cleanItems),total,status,paymentMethod]);
    const id = created.rows[0].id;
    if (paymentMethod === "wallet") await client.query("INSERT INTO wallet_transactions(customer_id,type,amount,related_id) VALUES($1,'order_debit',$2,$3)",[String(user.id),-total,id]);
    await client.query("COMMIT");
    if (paymentMethod === "wallet") {
      await bot.sendMessage(ADMIN_ID, `💛 ОПЛАЧЕН ЗАКАЗ #${id} — ОЖИДАЕТ ОТПРАВКИ\nКлиент: ${name || user.first_name || ''}\nTelegram ID: ${user.id}\nТелефон: ${phone}\nАдрес: ${address}\n\n${cleanItems.map(x=>`${x.name} × ${x.qty}`).join('\n')}\n\nСумма: ${money(total)}\nОплата: кошелёк`, await orderKeyboard(id));
      await bot.sendMessage(user.id, languageText(selectedLanguage,`Заказ #${id} оплачен с кошелька. Спасибо!`,`#${id} buyurtma hamyondan to‘landi. Rahmat!`,`#${id} буюртма ҳамёндан тўланди. Раҳмат!`));
    } else {
      await bot.sendMessage(ADMIN_ID, `🛍 НОВЫЙ ЗАКАЗ #${id}\n\nКлиент: ${name || user.first_name || ""}\nTelegram ID: ${user.id}\nТелефон: ${phone}\nАдрес: ${address}\n\n${cleanItems.map(x => `${x.name} × ${x.qty}`).join("\n")}\n\nСумма заказа: ${money(total)}\nСтатус: очередь`, await orderKeyboard(id));
      await bot.sendMessage(user.id, languageText(selectedLanguage,`Заказ #${id} принят. Мы сообщим, когда появится возможность оплатить.`,`#${id} buyurtmangiz qabul qilindi. To‘lov imkoniyati paydo bo‘lganda xabar beramiz.`,`#${id} буюртмангиз қабул қилинди. Тўлов имконияти пайдо бўлганда хабар берамиз.`));
    }
    res.json({ ok:true, orderId:id, status });
  } catch (e) {
    await client.query("ROLLBACK").catch(()=>{});
    console.error("Order creation error:",e); res.status(500).json({error:"Order creation failed"});
  } finally { client.release(); }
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

// Профиль клиента: история заказов и подтверждённый баланс кошелька.
app.get("/api/profile", async (req, res) => {
  try {
    const user = verifyTelegram(req.get("X-Telegram-Init-Data"));
    if (!user?.id) return res.status(401).json({ error: "Telegram authorization failed" });
    const customerId = String(user.id);
    await pool.query("UPDATE wallet_topups SET status='expired' WHERE customer_id=$1 AND status='awaiting_receipt' AND expires_at IS NOT NULL AND expires_at <= NOW()", [customerId]);
    const [wallet, orders, topups] = await Promise.all([
      pool.query("SELECT balance FROM wallet_accounts WHERE customer_id=$1", [customerId]),
      pool.query("SELECT id,items,total,status,created_at FROM orders WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 30", [customerId]),
      pool.query("SELECT id,amount,status,created_at,payment_details,expires_at,timer_minutes FROM wallet_topups WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 20", [customerId])
    ]);
    res.json({ user: { id: customerId, name: [user.first_name,user.last_name].filter(Boolean).join(" ") || user.username || "Клиент" }, balance: Number(wallet.rows[0]?.balance || 0), orders: orders.rows, topups: topups.rows });
  } catch (error) { console.error("Profile error:", error); res.status(500).json({ error: "Не удалось загрузить профиль" }); }
});

// Создание заявки на пополнение. Реквизиты администратор передаёт клиенту вручную.
app.post("/api/wallet/topups", async (req, res) => {
  try {
    const user = verifyTelegram(req.body.initData);
    if (!user?.id) return res.status(401).json({ error: "Telegram authorization failed" });
    const amount = Number(req.body.amount);
    if (!Number.isSafeInteger(amount) || amount < 10000 || amount > 100000000) return res.status(400).json({ error: "Сумма должна быть от 10 000 до 100 000 000 сум" });
    const name = [user.first_name,user.last_name].filter(Boolean).join(" ") || user.username || "Клиент";
    // Serialize top-up creation per Telegram user and reject an identical active request.
    const client = await pool.connect();
    let created;
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [String(user.id)]);
      const duplicate = await client.query(
        "SELECT id FROM wallet_topups WHERE customer_id=$1 AND amount=$2 AND status IN ('awaiting_receipt','receipt_sent') ORDER BY created_at DESC LIMIT 1",
        [String(user.id), amount]
      );
      if (duplicate.rows.length) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: `У вас уже есть активная заявка на ${money(amount)} (#${duplicate.rows[0].id}). Проверьте сообщения от администратора.` });
      }
      created = await client.query("INSERT INTO wallet_topups(customer_id,customer_name,amount,status) VALUES($1,$2,$3,'awaiting_receipt') RETURNING id", [String(user.id), name, amount]);
      await client.query("COMMIT");
    } catch (dbError) {
      await client.query("ROLLBACK");
      throw dbError;
    } finally { client.release(); }
    const id = created.rows[0].id;
    await bot.sendMessage(ADMIN_ID, `💳 ЗАПРОС НА ПОПОЛНЕНИЕ КОШЕЛЬКА #${id}
Клиент: ${name}
Telegram ID: ${user.id}
Сумма: ${money(amount)}

Выберите действие:`, {reply_markup:{inline_keyboard:[[{text:"💳 Отправить реквизиты",callback_data:`topup_send_${id}`}],[{text:"💰 Изменить сумму",callback_data:`topup_amount_${id}`},{text:"❌ Отклонить",callback_data:`topup_reject_${id}`}]]}});
    await bot.sendMessage(user.id, `Заявка на пополнение #${id} создана на сумму ${money(amount)}. Ожидайте реквизиты от администратора. После их получения оплатите в указанный срок и отправьте фото чека в Mini App.`);
    res.json({ ok: true, topupId: id });
  } catch (error) { console.error("Top-up create error:", error); res.status(500).json({ error: "Не удалось создать заявку" }); }
});

app.post("/api/wallet/topups/:id/receipt", async (req, res) => {
  try {
    const user = verifyTelegram(req.body.initData);
    if (!user?.id) return res.status(401).json({ error: "Unauthorized" });
    const { image, mimeType } = req.body;
    if (!image || !["image/jpeg","image/png","image/webp"].includes(mimeType)) return res.status(400).json({ error: "Нужна фотография чека" });
    const buffer = Buffer.from(image,"base64");
    if (!buffer.length || buffer.length > 5*1024*1024) return res.status(400).json({ error: "Размер чека должен быть до 5 МБ" });
    const updated = await pool.query("UPDATE wallet_topups SET receipt=$1,receipt_type=$2,status='receipt_sent' WHERE id=$3 AND customer_id=$4 AND status='awaiting_receipt' AND payment_details IS NOT NULL AND (expires_at IS NULL OR expires_at > NOW()) RETURNING *", [buffer,mimeType,req.params.id,String(user.id)]);
    if (!updated.rows.length) return res.status(400).json({ error: "Реквизиты ещё не отправлены, срок оплаты истёк или чек уже отправлен" });
    const topup=updated.rows[0];
    await bot.sendPhoto(ADMIN_ID,buffer,{caption:`🧾 ЧЕК ПОПОЛНЕНИЯ КОШЕЛЬКА #${topup.id}
Клиент: ${topup.customer_name}
Сумма: ${money(topup.amount)}

Проверьте поступление денег вручную.` ,reply_markup:{inline_keyboard:[[{text:"✅ Подтвердить и зачислить",callback_data:`topup_ok_${topup.id}`},{text:"❌ Отклонить",callback_data:`topup_no_${topup.id}`}]]}});
    res.json({ok:true});
  } catch(error) { console.error("Top-up receipt error:",error); res.status(500).json({error:"Не удалось отправить чек"}); }
});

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

app.get("/api/homepage-settings", async (req,res) => {
  try {
    const r = await pool.query("SELECT key,value FROM shop_settings WHERE key LIKE 'home_%'");
    const settings = {};
    for (const row of r.rows) {
      try { settings[row.key] = JSON.parse(row.value); }
      catch { settings[row.key] = row.value; }
    }
    res.json(settings);
  } catch (e) {
    console.error("[VIP HOUSE] homepage settings read failed:",e);
    res.status(500).json({error:"Could not load homepage settings"});
  }
});

app.get("/api/products", async (req, res) => {
  try {
    // Count units only from orders with payment confirmed by the administrator.
    const result = await pool.query(`
      SELECT p.*,
             COALESCE(s.sold_count, 0)::int AS sold_count
      FROM products p
      LEFT JOIN (
        SELECT (item->>'id')::int AS product_id,
               SUM((item->>'qty')::int)::int AS sold_count
        FROM orders o
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(o.items) = 'array'
               THEN o.items ELSE '[]'::jsonb END
        ) AS item
        WHERE o.status = 'paid'
          AND item ? 'id'
          AND item ? 'qty'
          AND (item->>'id') ~ '^[0-9]+$'
          AND (item->>'qty') ~ '^[0-9]+$'
        GROUP BY (item->>'id')::int
      ) s ON s.product_id = p.id
      ORDER BY p.id DESC
    `);
    const rows = result.rows.map(p => ({
      ...p,
      photo: p.photo && !/^https?:\/\//i.test(p.photo) && !/^data:image\//i.test(p.photo)
        ? `/api/telegram-photo/${encodeURIComponent(p.photo)}`
        : p.photo
    }));
    res.json(rows);
  } catch (e) {
    console.error("[VIP HOUSE] Products query failed:", e);
    res.status(500).json({ error: "Database error" });
  }
});

app.get("/api/categories", async (req, res) => {
  try {
    const result = await pool.query("SELECT id,name_ru,name_uz,name_uzc FROM categories ORDER BY id ASC");
    res.json(result.rows);
  } catch (e) {
    console.error("Categories load error:", e);
    res.status(500).json({ error: "Categories database error" });
  }
});

app.get("/api/billboards", async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT id,kind,title_ru,title_uz,title_uzc,description_ru,description_uz,description_uzc,photo FROM billboards WHERE active=TRUE ORDER BY id DESC"
    );
    res.json(result.rows);
  } catch (e) {
    console.error("Billboards load error:", e);
    res.status(500).json({ error: "Billboards database error" });
  }
});

// Telegram file_id is private to Bot API; resolve it server-side for Mini App images.
app.get("/api/telegram-photo/:fileId", async (req, res) => {
  try {
    const fileId = String(req.params.fileId || "");
    if (!fileId || fileId.length > 1024) return res.sendStatus(400);
    const url = await bot.getFileLink(fileId);
    res.set("Cache-Control", "public, max-age=3600");
    return res.redirect(302, url);
  } catch (e) {
    console.error("[VIP HOUSE] Telegram photo proxy failed:", e.message || e);
    return res.sendStatus(404);
  }
});

// Существующее управление товарами
bot.on("message", async (msg) => {
  if (!isAdmin(msg.from.id)) return;

  const id = msg.chat.id;
  const state = states[id];

  if (msg.text === "🗂 Категории каталога") {
    delete states[id];
    const cats = await pool.query("SELECT * FROM categories ORDER BY id ASC");
    const rows = cats.rows.map(c => ([
      { text: `✏️ ${c.name_ru}`.slice(0, 60), callback_data: `cat_edit_${c.id}` },
      { text: "🗑", callback_data: `cat_del_${c.id}` }
    ]));
    rows.push([{ text: "➕ Добавить категорию", callback_data: "cat_add" }]);
    return bot.sendMessage(id, "🗂 Управление категориями VIP HOUSE\n\nВыберите категорию для изменения или удаления:", { reply_markup: { inline_keyboard: rows } });
  }

  if (msg.text === "🎯 Биллборды / акции") {
    delete states[id];
    const r = await pool.query("SELECT id,kind,title_ru FROM billboards ORDER BY id DESC");
    const rows = r.rows.map(b => ([
      { text: `✏️ ${b.kind}: ${b.title_ru}`.slice(0, 60), callback_data: `bill_edit_${b.id}` },
      { text: "🗑", callback_data: `bill_del_${b.id}` }
    ]));
    rows.push([{ text: "➕ Добавить баннер / акцию", callback_data: "bill_add" }]);
    return bot.sendMessage(id, "🎯 Управление биллбордами VIP HOUSE\n\nДобавляйте новинки, скидки и акции. Каждый баннер будет нажимаемым в Mini App.", { reply_markup: { inline_keyboard: rows } });
  }

  if (msg.text === "➕ Добавить товар") {
    delete states[id];
    const cats = await pool.query("SELECT id,name_ru FROM categories ORDER BY id ASC");
    if (!cats.rows.length) return bot.sendMessage(id, "Сначала создайте категорию в разделе «Категории каталога».", adminKeyboard);
    return bot.sendMessage(id, "Выберите категорию товара:", { reply_markup: { inline_keyboard: cats.rows.map(c => ([{ text: c.name_ru, callback_data: `pick_category_${c.id}` }])) } });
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

  if (state && state.step && state.step.startsWith("category_")) {
    const value = String(msg.text || "").trim();
    if (!value || value.length > 40) return bot.sendMessage(id, "Введите название от 1 до 40 символов.");
    if (state.step === "category_add_ru" || state.step === "category_edit_ru") {
      state.category.name_ru = value;
      state.step = state.step === "category_add_ru" ? "category_add_uz" : "category_edit_uz";
      return bot.sendMessage(id, "Введите название на узбекском (латиница):");
    }
    if (state.step === "category_add_uz" || state.step === "category_edit_uz") {
      state.category.name_uz = value;
      state.step = state.step === "category_add_uz" ? "category_add_uzc" : "category_edit_uzc";
      return bot.sendMessage(id, "Введите название на узбекском (кириллица):");
    }
    if (state.step === "category_add_uzc" || state.step === "category_edit_uzc") {
      state.category.name_uzc = value;
      try {
        if (state.step === "category_add_uzc") {
          await pool.query("INSERT INTO categories(name_ru,name_uz,name_uzc) VALUES($1,$2,$3)", [state.category.name_ru,state.category.name_uz,state.category.name_uzc]);
          delete states[id];
          return bot.sendMessage(id, "✅ Категория добавлена на трёх языках.", adminKeyboard);
        }
        const old = await pool.query("SELECT name_ru FROM categories WHERE id=$1", [state.categoryId]);
        if (!old.rows.length) { delete states[id]; return bot.sendMessage(id, "Категория не найдена.", adminKeyboard); }
        await pool.query("UPDATE products SET category=$1 WHERE category=$2", [state.category.name_ru, old.rows[0].name_ru]);
        await pool.query("UPDATE categories SET name_ru=$1,name_uz=$2,name_uzc=$3 WHERE id=$4", [state.category.name_ru,state.category.name_uz,state.category.name_uzc,state.categoryId]);
        delete states[id];
        return bot.sendMessage(id, "✅ Названия категории обновлены на трёх языках.", adminKeyboard);
      } catch (e) {
        console.error("Category save error:", e);
        delete states[id];
        return bot.sendMessage(id, "Не удалось сохранить категорию. Возможно, категория с таким русским названием уже существует.", adminKeyboard);
      }
    }
  }

  if (state && state.step && state.step.startsWith("bill_")) {
    const value = String(msg.text || "").trim();
    const b = state.billboard;
    if (state.step === "bill_kind") {
      if (!["Новинки","Скидки","Акции","Yangiliklar","Chegirmalar","Aksiyalar","Янгиликлар","Чегирмалар","Акциялар"].includes(value)) {
        return bot.sendMessage(id, "Укажите тип: Новинки, Скидки или Акции.");
      }
      b.kind = value;
      state.step = "bill_title_ru";
      return bot.sendMessage(id, "Заголовок баннера на русском:");
    }
    const sequence = {
      bill_title_ru:["title_ru","bill_title_uz","Заголовок на узбекском (латиница):"],
      bill_title_uz:["title_uz","bill_title_uzc","Заголовок на узбекском (кириллица):"],
      bill_title_uzc:["title_uzc","bill_desc_ru","Описание баннера на русском:"],
      bill_desc_ru:["description_ru","bill_desc_uz","Описание на узбекском (латиница):"],
      bill_desc_uz:["description_uz","bill_desc_uzc","Описание на узбекском (кириллица):"],
      bill_desc_uzc:["description_uz","bill_photo","Отправьте фотографию баннера:"]
    };
    if (sequence[state.step]) {
      const [field,next,prompt] = sequence[state.step];
      b[field] = value;
      if (state.step === "bill_desc_uzc") b.description_uzc = value;
      state.step = next;
      return bot.sendMessage(id,prompt);
    }
    if (state.step === "bill_photo" && msg.photo) {
      b.photo = msg.photo[msg.photo.length-1].file_id;
      if (b.editingId) {
        await pool.query(
          `UPDATE billboards SET kind=$1,title_ru=$2,title_uz=$3,title_uzc=$4,
           description_ru=$5,description_uz=$6,description_uzc=$7,photo=$8 WHERE id=$9`,
          [b.kind,b.title_ru,b.title_uz,b.title_uzc,b.description_ru,b.description_uz,b.description_uzc,b.photo,b.editingId]
        );
      } else {
        await pool.query(
          `INSERT INTO billboards(kind,title_ru,title_uz,title_uzc,description_ru,description_uz,description_uzc,photo)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
          [b.kind,b.title_ru,b.title_uz,b.title_uzc,b.description_ru,b.description_uz,b.description_uzc,b.photo]
        );
      }
      delete states[id];
      return bot.sendMessage(id,"✅ Баннер сохранён. Он появится в Mini App.",adminKeyboard);
    }
    if (state.step === "bill_photo") return bot.sendMessage(id,"Пожалуйста, отправьте фотографию как фото Telegram.");
    return;
  }

  if (state && state.step && state.step.startsWith("home_")) {
    const value = String(msg.text || "").trim();
    if (!value || value.length > 180) return bot.sendMessage(id,"Введите текст от 1 до 180 символов.");
    if (state.step === "home_ru") {
      state.homeValues.ru = value; state.step = "home_uz";
      return bot.sendMessage(id,"Введите перевод на узбекском (латиница):");
    }
    if (state.step === "home_uz") {
      state.homeValues.uz = value; state.step = "home_uzc";
      return bot.sendMessage(id,"Введите перевод на узбекском (кириллица):");
    }
    if (state.step === "home_uzc") {
      state.homeValues.uzc = value;
      const key = state.homeKey;
      await setSetting("home_" + key, JSON.stringify(state.homeValues));
      delete states[id];
      return bot.sendMessage(id,"✅ Текст сохранён на трёх языках. Обновите Mini App, чтобы увидеть изменения.",adminKeyboard);
    }
  }

  if (!state || !state.product) return;

  if (state.step === "name_ru") {
    state.product.name = String(msg.text || "").trim();
    state.product.name_uz = "";
    state.step = "name_uz";
    return bot.sendMessage(id, "Название товара на узбекском (латиница):");
  }
  if (state.step === "name_uz") {
    state.product.name_uz = String(msg.text || "").trim();
    state.step = "name_uzc";
    return bot.sendMessage(id, "Название товара на узбекском (кириллица):");
  }
  if (state.step === "name_uzc") {
    state.product.name_uzc = String(msg.text || "").trim();
    state.step = "price";
    return bot.sendMessage(id, "Цена в сумах?");
  }
  if (state.step === "price") {
    const price = Number(msg.text);
    if (!Number.isFinite(price) || price <= 0) return bot.sendMessage(id, "Введи корректную цену.");
    state.product.price = price;
    state.step = "description_ru";
    return bot.sendMessage(id, "Описание товара на русском:");
  }
  if (state.step === "description_ru") {
    state.product.description = String(msg.text || "").trim();
    state.step = "description_uz";
    return bot.sendMessage(id, "Описание товара на узбекском (латиница):");
  }
  if (state.step === "description_uz") {
    state.product.description_uz = String(msg.text || "").trim();
    state.step = "description_uzc";
    return bot.sendMessage(id, "Описание товара на узбекском (кириллица):");
  }
  if (state.step === "description_uzc") {
    state.product.description_uzc = String(msg.text || "").trim();
    state.step = "photo";
    return bot.sendMessage(id, "Отправь фото товара или /skip.");
  }
  if (state.step === "photo" && msg.text === "/skip") {
    state.product.photo = "";
    return saveProduct(id,state);
  }
  if (state.step === "photo" && msg.photo) {
    state.product.photo = msg.photo[msg.photo.length-1].file_id;
    return saveProduct(id,state);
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
    `INSERT INTO products(category,name,price,description,photo,name_uz,name_uzc,description_uz,description_uzc)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [p.category, p.name, p.price, p.description, p.photo, p.name_uz || "", p.name_uzc || "", p.description_uz || "", p.description_uzc || ""]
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

  // Wallet top-up requests expire only while awaiting a receipt. A receipt submitted
  // before the deadline remains reviewable even after the payment window ends.
  setInterval(async () => {
    try {
      const expired = await pool.query(
        "UPDATE wallet_topups SET status='expired' WHERE status='awaiting_receipt' AND expires_at IS NOT NULL AND expires_at <= NOW() RETURNING id,customer_id",
      );
      for (const item of expired.rows) {
        bot.sendMessage(item.customer_id, `⏰ Срок оплаты пополнения #${item.id} истёк. Если вы не отправляли чек, создайте новую заявку.`).catch(() => {});
      }
    } catch (error) { console.error("Wallet top-up expiry sweep error:", error.message || error); }
  }, 10000);
}).catch(error => {
  console.error(error);
  process.exit(1);
});
