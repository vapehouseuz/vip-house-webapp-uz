
const express = require("express");
const TelegramBot = require("node-telegram-bot-api");
const { Pool } = require("pg");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const TOKEN = process.env.BOT_TOKEN;
const ADMIN_ID = process.env.ADMIN_ID;
const DATABASE_URL = process.env.DATABASE_URL;

if (!TOKEN || !ADMIN_ID || !DATABASE_URL) {
  throw new Error("Missing BOT_TOKEN, ADMIN_ID or DATABASE_URL");
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

const bot = new TelegramBot(TOKEN, { polling: true });
const states = {};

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
}

const keyboard = {
  reply_markup: {
    keyboard: [
      ["➕ Добавить товар", "📦 Все товары"],
      ["✏️ Изменить товар", "🗑 Удалить товар"]
    ],
    resize_keyboard: true
  }
};

function isAdmin(msg) {
  return String(msg.from.id) === String(ADMIN_ID);
}

bot.onText(/\/start/, (msg) => {
  if (!isAdmin(msg)) return;
  bot.sendMessage(
    msg.chat.id,
    "🖤💛 VIP HOUSE ADMIN\nПанель управления магазином",
    keyboard
  );
});

bot.on("message", async (msg) => {
  if (!isAdmin(msg)) return;

  const id = msg.chat.id;
  const state = states[id];

  if (msg.text === "/start") return;

  if (msg.text === "➕ Добавить товар") {
    states[id] = { step: "category", product: {} };
    return bot.sendMessage(id,
      "Выбери категорию:\nСмартфоны, Наушники, Часы или Ноутбуки");
  }

  if (msg.text === "📦 Все товары") {
    const result = await pool.query(
      "SELECT * FROM products ORDER BY id DESC"
    );
    if (!result.rows.length)
      return bot.sendMessage(id, "Каталог пока пуст.");

    for (const p of result.rows) {
      await bot.sendMessage(id,
        `#${p.id} ${p.name}\n${p.category}\nЦена: ${p.price} сум`
      );
    }
    return;
  }

  if (msg.text === "✏️ Изменить товар") {
    states[id] = { step: "edit_id" };
    return bot.sendMessage(id, "Введи номер товара для изменения.");
  }

  if (msg.text === "🗑 Удалить товар") {
    states[id] = { step: "delete_id" };
    return bot.sendMessage(id, "Введи номер товара для удаления.");
  }

  if (!state) return;

  if (state.step === "category") {
    const categories = ["Смартфоны", "Наушники", "Часы", "Ноутбуки"];
    if (!categories.includes(msg.text))
      return bot.sendMessage(id, "Выбери одну из четырёх категорий.");
    state.product.category = msg.text;
    state.step = "name";
    return bot.sendMessage(id, "Введи название товара.");
  }

  if (state.step === "name") {
    state.product.name = msg.text;
    state.step = "price";
    return bot.sendMessage(id, "Введи цену в сумах.");
  }

  if (state.step === "price") {
    const price = Number(msg.text);
    if (!Number.isFinite(price) || price <= 0)
      return bot.sendMessage(id, "Введи правильную цену числом.");
    state.product.price = price;
    state.step = "description";
    return bot.sendMessage(id, "Введи описание товара.");
  }

  if (state.step === "description") {
    state.product.description = msg.text;
    state.step = "photo";
    return bot.sendMessage(id,
      "Отправь фотографию товара или напиши /skip.");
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
    const result = await pool.query(
      "SELECT * FROM products WHERE id = $1", [Number(msg.text)]
    );
    if (!result.rows.length)
      return bot.sendMessage(id, "Товар не найден.");
    states[id] = { step: "edit_field", productId: Number(msg.text) };
    return bot.sendMessage(id,
      "Что изменить? Напиши: name, price или description.");
  }

  if (state.step === "edit_field") {
    if (!["name", "price", "description"].includes(msg.text))
      return bot.sendMessage(id, "Напиши name, price или description.");
    state.field = msg.text;
    state.step = "edit_value";
    return bot.sendMessage(id, "Введи новое значение.");
  }

  if (state.step === "edit_value") {
    if (state.field === "price" &&
        (!Number.isFinite(Number(msg.text)) || Number(msg.text) <= 0))
      return bot.sendMessage(id, "Нужна правильная цена.");
    await pool.query(
      `UPDATE products SET ${state.field} = $1 WHERE id = $2`,
      [msg.text, state.productId]
    );
    delete states[id];
    return bot.sendMessage(id, "✅ Товар обновлён.", keyboard);
  }

  if (state.step === "delete_id") {
    const result = await pool.query(
      "DELETE FROM products WHERE id = $1 RETURNING id",
      [Number(msg.text)]
    );
    delete states[id];
    return bot.sendMessage(id,
      result.rowCount ? "✅ Товар удалён." : "Товар не найден.", keyboard
    );
  }
});

async function saveProduct(id, state) {
  const p = state.product;
  await pool.query(
    `INSERT INTO products
    (category, name, price, description, photo)
    VALUES ($1, $2, $3, $4, $5)`,
    [p.category, p.name, p.price, p.description, p.photo]
  );
  delete states[id];
  bot.sendMessage(id, "✅ Товар добавлен в VIP HOUSE!", keyboard);
}

const path = require("path");

app.use(express.static(__dirname));

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.get("/api/products", async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT * FROM products ORDER BY id DESC"
    );
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: "Database error" });
  }
});

init().then(() => {
  app.listen(PORT, () => {
    console.log("VIP HOUSE server started on " + PORT);
  });
}).catch(error => {
  console.error(error);
  process.exit(1);
});
