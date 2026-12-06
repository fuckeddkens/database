import crypto from 'node:crypto';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export const randomHex = (bytes) => crypto.randomBytes(bytes).toString('hex');
export const seedHash = (seed) => crypto.createHash('sha256').update(seed).digest('hex');

/** Проверка подписи Telegram initData. Возвращает данные пользователя. */
export function checkInitData(initData, botToken, maxAge = 86400) {
  const p = new URLSearchParams(initData || '');
  const hash = p.get('hash');
  if (!hash) throw new Error('no hash');
  p.delete('hash');
  const check = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const calc = crypto.createHmac('sha256', secret).update(check).digest('hex');
  const a = Buffer.from(calc), b = Buffer.from(hash);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new Error('bad hash');
  if (Date.now() / 1000 - Number(p.get('auth_date') || 0) > maxAge) throw new Error('expired');
  return JSON.parse(p.get('user'));
}

/** Provably fair: HMAC-SHA256(server_seed, client_seed:nonce) -> число [0,1) -> взвешенный выбор. */
export function roll(items, serverSeed, clientSeed, nonce) {
  const h = crypto.createHmac('sha256', serverSeed).update(`${clientSeed}:${nonce}`).digest('hex');
  let r = (parseInt(h.slice(0, 13), 16) / 16 ** 13) * items.reduce((a, i) => a + i.weight, 0);
  for (const it of items) { r -= it.weight; if (r < 0) return it; }
  return items[items.length - 1];
}

export function cleanCase(b) {
  const str = (v, max) => { if (typeof v !== 'string' || !v.trim() || v.length > max) throw new HttpError(400, 'Проверьте название и иконки'); return v.trim(); };
  const int = (v, min, max) => { if (!Number.isInteger(v) || v < min || v > max) throw new HttpError(400, 'Цены и веса должны быть целыми числами'); return v; };
  if (!b || !Array.isArray(b.items) || !b.items.length || b.items.length > 60) throw new HttpError(400, 'В кейсе должно быть от 1 до 60 NFT');
  return {
    name: str(b.name, 80), emoji: str(b.emoji, 16), price: int(b.price, 1, 1e7), on: !!b.on,
    items: b.items.map((i) => ({ n: str(i.n, 80), e: str(i.e, 16), v: int(i.v, 0, 1e7), w: int(i.w, 1, 1e6) })),
  };
}
