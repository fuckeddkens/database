import { neon } from '@neondatabase/serverless';
import crypto from 'node:crypto';
import { HttpError, checkInitData, cleanCase, randomHex, roll, seedHash } from '../lib/core.mjs';

/* ---------- БД ---------- */
let _sql;
const db = () => (_sql ||= neon(process.env.DATABASE_URL));
const sql = Object.assign((...a) => db()(...a), { transaction: (q) => db().transaction(q) });

const SEED_ITEMS = JSON.stringify([
  { n: 'Плюшевый мишка', e: '🧸', v: 20, w: 50 }, { n: 'Роза', e: '🌹', v: 40, w: 30 },
  { n: 'Торт', e: '🎂', v: 80, w: 15 }, { n: 'Кубок', e: '🏆', v: 400, w: 5 }]);

let ready;
function ensureSchema() {
  if (!ready) {
    ready = (async () => {
      await sql.transaction([
        sql`CREATE TABLE IF NOT EXISTS users (id BIGINT PRIMARY KEY, username TEXT, balance INTEGER NOT NULL DEFAULT 0, server_seed TEXT NOT NULL, client_seed TEXT NOT NULL, nonce INTEGER NOT NULL DEFAULT 0)`,
        sql`CREATE TABLE IF NOT EXISTS cases (id SERIAL PRIMARY KEY, name TEXT NOT NULL, emoji TEXT NOT NULL, price INTEGER NOT NULL, is_on BOOLEAN NOT NULL DEFAULT TRUE)`,
        sql`CREATE TABLE IF NOT EXISTS case_items (id SERIAL PRIMARY KEY, case_id INTEGER NOT NULL REFERENCES cases(id) ON DELETE CASCADE, name TEXT NOT NULL, emoji TEXT NOT NULL, value INTEGER NOT NULL, weight INTEGER NOT NULL)`,
        sql`CREATE TABLE IF NOT EXISTS inventory (id SERIAL PRIMARY KEY, user_id BIGINT NOT NULL, name TEXT NOT NULL, emoji TEXT NOT NULL, value INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'owned')`,
        sql`CREATE INDEX IF NOT EXISTS inventory_user ON inventory(user_id)`,
        sql`CREATE TABLE IF NOT EXISTS tx (id SERIAL PRIMARY KEY, user_id BIGINT NOT NULL, kind TEXT NOT NULL, amount INTEGER NOT NULL, ref TEXT UNIQUE, created TIMESTAMPTZ NOT NULL DEFAULT now())`,
      ]);
      const [{ n }] = await sql`SELECT count(*)::int AS n FROM cases`;
      if (!n) {
        await sql`WITH c AS (INSERT INTO cases(name, emoji, price) VALUES ('Старт', '📦', 50) RETURNING id)
                  INSERT INTO case_items(case_id, name, emoji, value, weight)
                  SELECT c.id, x.n, x.e, x.v, x.w FROM c, jsonb_to_recordset(${SEED_ITEMS}::jsonb) AS x(n text, e text, v int, w int)`;
      }
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

async function upsertUser(id, username = null) {
  await sql`INSERT INTO users(id, username, server_seed, client_seed) VALUES (${String(id)}, ${username}, ${randomHex(32)}, ${randomHex(8)})
            ON CONFLICT (id) DO UPDATE SET username = COALESCE(EXCLUDED.username, users.username)`;
}

/** Идемпотентное начисление: повторный ref не начислит второй раз. */
async function credit(uid, amount, kind, ref) {
  await upsertUser(uid);
  const r = await sql`WITH t AS (INSERT INTO tx(user_id, kind, amount, ref) VALUES (${String(uid)}, ${kind}, ${amount}, ${ref}) ON CONFLICT (ref) DO NOTHING RETURNING user_id, amount)
                      UPDATE users SET balance = users.balance + t.amount FROM t WHERE users.id = t.user_id RETURNING users.balance`;
  return r.length > 0;
}

/* ---------- Telegram ---------- */
const tgApi = async (method, payload) => {
  const r = await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
  });
  return r.json();
};
const starUsd = () => Number(process.env.STAR_PRICE_USD) || 0.02; // сколько $ стоит 1 ⭐ баланса
const admins = () => new Set((process.env.ADMIN_IDS || '').split(',').map((s) => s.trim()).filter(Boolean));
const notifyAdmins = async (text) => { for (const a of admins()) await tgApi('sendMessage', { chat_id: a, text }).catch(() => {}); };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

/* ---------- Маршруты Mini App ---------- */
const routes = {
  async '/me'(tg) {
    const uid = String(tg.id), isAdmin = admins().has(uid);
    const [u] = await sql`SELECT balance FROM users WHERE id = ${uid}`;
    const rows = await sql`SELECT c.id, c.name, c.emoji, c.price, c.is_on, i.name AS iname, i.emoji AS iemoji, i.value AS ivalue, i.weight AS iweight
                           FROM cases c LEFT JOIN case_items i ON i.case_id = c.id
                           WHERE (${isAdmin}::boolean OR c.is_on) ORDER BY c.price, c.id, i.id`;
    const cases = [], byId = new Map();
    for (const r of rows) {
      let c = byId.get(r.id);
      if (!c) { c = { id: r.id, name: r.name, emoji: r.emoji, price: r.price, on: r.is_on, items: [] }; byId.set(r.id, c); cases.push(c); }
      if (r.iname !== null) c.items.push({ n: r.iname, e: r.iemoji, v: r.ivalue, w: r.iweight });
    }
    const inv = await sql`SELECT id, name, emoji, value FROM inventory WHERE user_id = ${uid} AND status = 'owned' ORDER BY id DESC`;
    return { balance: u.balance, is_admin: isAdmin, star_usd: starUsd(), cases, inv: inv.map((i) => ({ id: i.id, n: i.name, e: i.emoji, v: i.value })) };
  },

  async '/case/open'(tg, b) {
    const uid = String(tg.id), id = Number(b.id);
    if (!Number.isInteger(id)) throw new HttpError(400, 'Некорректный кейс');
    const [c] = await sql`SELECT id, price, is_on FROM cases WHERE id = ${id}`;
    if (!c || !c.is_on) throw new HttpError(404, 'Кейс недоступен');
    const items = await sql`SELECT name, emoji, value, weight FROM case_items WHERE case_id = ${id} ORDER BY id`;
    if (!items.length) throw new HttpError(404, 'Кейс недоступен');
    // Атомарно: списываем цену и берём следующий nonce (параллельные запросы не получат один и тот же)
    const [s] = await sql`UPDATE users SET balance = balance - ${c.price}, nonce = nonce + 1
                          WHERE id = ${uid} AND balance >= ${c.price}
                          RETURNING server_seed, client_seed, nonce - 1 AS used_nonce, balance`;
    if (!s) throw new HttpError(402, 'Недостаточно средств');
    const win = roll(items, s.server_seed, s.client_seed, s.used_nonce);
    let inv;
    try {
      [inv] = await sql`INSERT INTO inventory(user_id, name, emoji, value) VALUES (${uid}, ${win.name}, ${win.emoji}, ${win.value}) RETURNING id`;
    } catch (e) {
      await sql`UPDATE users SET balance = balance + ${c.price} WHERE id = ${uid}`;
      throw e;
    }
    return { item: { n: win.name, e: win.emoji, v: win.value, w: win.weight }, inv_id: inv.id, balance: s.balance };
  },

  async '/sell'(tg, b) {
    const uid = String(tg.id), id = Number(b.id);
    if (!Number.isInteger(id)) throw new HttpError(400, 'Некорректный предмет');
    const [r] = await sql`WITH s AS (UPDATE inventory SET status = 'sold' WHERE id = ${id} AND user_id = ${uid} AND status = 'owned' RETURNING value)
                          UPDATE users SET balance = balance + (SELECT value FROM s) WHERE id = ${uid} AND EXISTS (SELECT 1 FROM s) RETURNING balance`;
    if (!r) throw new HttpError(404, 'Предмет не найден');
    return { balance: r.balance };
  },

  async '/withdraw'(tg, b) {
    const uid = String(tg.id), id = Number(b.id);
    if (!Number.isInteger(id)) throw new HttpError(400, 'Некорректный предмет');
    const [it] = await sql`UPDATE inventory SET status = 'withdraw_pending' WHERE id = ${id} AND user_id = ${uid} AND status = 'owned' RETURNING id, name, emoji, value`;
    if (!it) throw new HttpError(404, 'Предмет не найден');
    await notifyAdmins(`Заявка на вывод #${it.id}\nПользователь: ${uid} @${tg.username || '-'}\nNFT: ${it.emoji} ${it.name} (≈⭐${it.value})\nОтправьте подарок и выполните /done ${it.id}`);
    return { ok: true };
  },

  async '/invoice/stars'(tg, b) {
    const n = Number(b.amount);
    if (!Number.isInteger(n) || n < 1 || n > 10000) throw new HttpError(400, 'Некорректная сумма');
    const r = await tgApi('createInvoiceLink', {
      title: 'Пополнение баланса', description: `${n} ⭐ на баланс`, payload: `stars:${tg.id}`,
      currency: 'XTR', prices: [{ label: `${n} ⭐`, amount: n }],
    });
    if (!r.ok) throw new HttpError(502, 'Не удалось создать счёт');
    return { link: r.result };
  },

  async '/invoice/crypto'(tg, b) {
    if (!process.env.CRYPTOBOT_TOKEN) throw new HttpError(503, 'Оплата криптой не настроена');
    const coin = b.coin, usd = Number(b.amount_usd);
    if (!['TON', 'USDT'].includes(coin) || !(usd >= 1 && usd <= 10000)) throw new HttpError(400, 'Некорректная сумма (от $1)');
    const stars = Math.floor(usd / starUsd());
    if (stars < 1) throw new HttpError(400, 'Слишком маленькая сумма');
    const base = process.env.CRYPTOBOT_TESTNET === 'true' ? 'https://testnet-pay.crypt.bot' : 'https://pay.crypt.bot';
    const r = await fetch(`${base}/api/createInvoice`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Crypto-Pay-API-Token': process.env.CRYPTOBOT_TOKEN },
      body: JSON.stringify({ currency_type: 'fiat', fiat: 'USD', accepted_assets: coin, amount: usd.toFixed(2),
        description: `Пополнение на ${stars} ⭐`, payload: `${tg.id}:${stars}`, expires_in: 3600 }),
    });
    const d = await r.json().catch(() => ({}));
    if (!d.ok) { console.error('cryptobot', JSON.stringify(d)); throw new HttpError(502, 'Не удалось создать счёт'); }
    return { link: d.result.bot_invoice_url, stars };
  },

  async '/fair'(tg) {
    const [u] = await sql`SELECT server_seed, client_seed, nonce FROM users WHERE id = ${String(tg.id)}`;
    return { server_seed_hash: seedHash(u.server_seed), client_seed: u.client_seed, nonce: u.nonce };
  },

  async '/fair/rotate'(tg) {
    const uid = String(tg.id), ns = randomHex(32);
    const [r] = await sql`UPDATE users u SET server_seed = ${ns}, client_seed = ${randomHex(8)}, nonce = 0
                          FROM (SELECT server_seed, client_seed, nonce FROM users WHERE id = ${uid}) o
                          WHERE u.id = ${uid} RETURNING o.server_seed AS old_seed, o.client_seed AS old_client, o.nonce AS old_nonce`;
    return { revealed: { server_seed: r.old_seed, client_seed: r.old_client, nonce: r.old_nonce }, new_hash: seedHash(ns) };
  },

  async '/admin/case/save'(tg, b) {
    needAdmin(tg);
    const c = cleanCase(b);
    let id = Number.isInteger(b.id) && b.id > 0 && b.id <= 2147483647 ? b.id : null;
    let row = null;
    if (id) row = (await sql`UPDATE cases SET name = ${c.name}, emoji = ${c.emoji}, price = ${c.price}, is_on = ${c.on} WHERE id = ${id} RETURNING id`)[0];
    if (!row) row = (await sql`INSERT INTO cases(name, emoji, price, is_on) VALUES (${c.name}, ${c.emoji}, ${c.price}, ${c.on}) RETURNING id`)[0];
    id = row.id;
    await sql.transaction([
      sql`DELETE FROM case_items WHERE case_id = ${id}`,
      sql`INSERT INTO case_items(case_id, name, emoji, value, weight)
          SELECT ${id}::int, x.n, x.e, x.v, x.w FROM jsonb_to_recordset(${JSON.stringify(c.items)}::jsonb) AS x(n text, e text, v int, w int)`,
    ]);
    return { id, name: c.name, emoji: c.emoji, price: c.price, on: c.on, items: c.items };
  },

  async '/admin/case/delete'(tg, b) {
    needAdmin(tg);
    const id = Number(b.id);
    if (!Number.isInteger(id)) throw new HttpError(400, 'Некорректный кейс');
    await sql`DELETE FROM cases WHERE id = ${id}`;
    return { ok: true };
  },
};

function needAdmin(tg) { if (!admins().has(String(tg.id))) throw new HttpError(403, 'Нет доступа'); }

/* ---------- Вебхук Crypto Pay (CryptoBot) ---------- */
async function cryptoHook(req) {
  const token = process.env.CRYPTOBOT_TOKEN;
  if (!token) throw new HttpError(404, 'Not found');
  const raw = await req.text();
  const secret = crypto.createHash('sha256').update(token).digest();
  const calc = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  const a = Buffer.from(calc), b = Buffer.from(req.headers.get('crypto-pay-api-signature') || '');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new HttpError(403, 'forbidden');
  const d = JSON.parse(raw);
  if (d.update_type === 'invoice_paid') {
    const inv = d.payload || {};
    const [uid, stars] = String(inv.payload || '').split(':');
    if (/^\d+$/.test(uid || '') && /^\d+$/.test(stars || '') && await credit(uid, Number(stars), 'crypto', `crypto:${inv.invoice_id}`)) {
      await tgApi('sendMessage', { chat_id: uid, text: `Баланс пополнен на ⭐ ${stars}` }).catch(() => {});
    }
  }
  return json({ ok: true });
}

/* ---------- Вебхук бота ---------- */
async function onBot(req, origin) {
  if (req.headers.get('x-telegram-bot-api-secret-token') !== process.env.WEBHOOK_SECRET) return json({ detail: 'forbidden' }, 403);
  try {
    const u = await req.json();
    const appUrl = process.env.WEBAPP_URL || origin;
    if (u.pre_checkout_query) {
      await tgApi('answerPreCheckoutQuery', { pre_checkout_query_id: u.pre_checkout_query.id, ok: true });
      return json({ ok: true });
    }
    const m = u.message;
    if (!m) return json({ ok: true });
    const from = String(m.from?.id);
    const sp = m.successful_payment;
    if (sp) {
      if (sp.currency === 'XTR' && sp.invoice_payload === `stars:${from}`) {
        if (await credit(from, sp.total_amount, 'stars', `stars:${sp.telegram_payment_charge_id}`)) {
          await tgApi('sendMessage', { chat_id: m.chat.id, text: `Баланс пополнен на ⭐ ${sp.total_amount}` });
        }
      }
      return json({ ok: true });
    }
    const text = m.text || '';
    if (text.startsWith('/start')) {
      await tgApi('sendMessage', {
        chat_id: m.chat.id, text: 'Добро пожаловать! Открывайте кейсы с NFT.',
        reply_markup: { inline_keyboard: [[{ text: '🎁 Открыть кейсы', web_app: { url: appUrl } }]] },
      });
    } else if (text.startsWith('/give') && admins().has(from)) {
      const [, uid, amount] = text.split(/\s+/);
      if (/^\d+$/.test(uid || '') && /^-?\d+$/.test(amount || '')) {
        await credit(uid, Number(amount), 'admin', null);
        await tgApi('sendMessage', { chat_id: m.chat.id, text: 'Готово' });
      } else await tgApi('sendMessage', { chat_id: m.chat.id, text: 'Формат: /give <user_id> <сумма>' });
    } else if (text.startsWith('/done') && admins().has(from)) {
      const id = Number(text.split(/\s+/)[1]);
      const [it] = Number.isInteger(id) ? await sql`UPDATE inventory SET status = 'withdrawn' WHERE id = ${id} AND status = 'withdraw_pending' RETURNING user_id, name, emoji` : [];
      if (!it) await tgApi('sendMessage', { chat_id: m.chat.id, text: 'Заявка не найдена' });
      else {
        await tgApi('sendMessage', { chat_id: m.chat.id, text: 'Отмечено выполненным' });
        await tgApi('sendMessage', { chat_id: String(it.user_id), text: `Ваш выигрыш ${it.emoji} ${it.name} отправлен.` }).catch(() => {});
      }
    }
  } catch (e) {
    console.error('bot error', e);
  }
  return json({ ok: true }); // всегда 200, чтобы Telegram не повторял запросы
}

/* Одноразовая настройка: открыть в браузере /api/setup?key=<WEBHOOK_SECRET> */
async function setup(url) {
  if (!process.env.WEBHOOK_SECRET || url.searchParams.get('key') !== process.env.WEBHOOK_SECRET) throw new HttpError(403, 'Неверный ключ');
  const hook = await tgApi('setWebhook', {
    url: `${url.origin}/api/bot`, secret_token: process.env.WEBHOOK_SECRET,
    allowed_updates: ['message', 'pre_checkout_query'],
  });
  const menu = await tgApi('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Кейсы', web_app: { url: process.env.WEBAPP_URL || url.origin } } });
  return json({ webhook: hook, menu_button: menu });
}

/* ---------- Вход ---------- */
export default async (req) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api/, '') || '/';
  try {
    await ensureSchema();
    if (path === '/bot') return await onBot(req, url.origin);
    if (path === '/setup') return await setup(url);
    if (path === '/webhook/cryptobot') return await cryptoHook(req);
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
    let tg;
    try { tg = checkInitData(req.headers.get('x-telegram-init-data'), process.env.BOT_TOKEN); }
    catch { throw new HttpError(401, 'Откройте приложение из Telegram'); }
    const handler = routes[path];
    if (!handler) throw new HttpError(404, 'Not found');
    const body = await req.json().catch(() => ({}));
    await upsertUser(tg.id, tg.username || null);
    return json(await handler(tg, body));
  } catch (e) {
    if (e instanceof HttpError) return json({ detail: e.message }, e.status);
    console.error(e);
    return json({ detail: 'Ошибка сервера' }, 500);
  }
};

export const config = { path: '/api/*' };
