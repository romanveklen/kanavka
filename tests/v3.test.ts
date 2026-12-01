// Версия 3.0: всё новое выключено, пока владелец не включит. Оплата по QR (Канавка и Стереодело — отдельно) с ручным
// подтверждением, доставка (курьер, Ozon), скидка за самовывоз от порога, сертификаты, письма, свои фото, кассеты,
// закреплённые карточки, жанр «Others», «Покупаем пластинки», файл для Авито.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { makeEnv, addUser, Client, newRecord, ROOT, type Env } from './helpers.js';
import { staticFiles } from '../src/server/http/static.js';
import { createShopApp } from '../src/server/http/shop.js';
import { resetShopCache } from '../src/server/domain/shop.js';
import { quote, deliveries } from '../src/shared/order.js';
import { noFeatures, normCert } from '../src/shared/codes.js';
import type { Mail } from '../src/server/domain/mail.js';

let env: Env, owner: Client, seller: Client, cashier: Client, shop: ReturnType<typeof createShopApp>;
const SHOP_DIR = path.join(ROOT, 'dist/function/shop');
const sent: string[] = [];
const mails: Mail[] = [];
const files = new Map<string, Uint8Array>();
async function call(method: string, url: string, body?: unknown) {
  const res = await shop.fetch(new Request('https://shop.test' + url, {
    method, headers: { 'content-type': 'text/plain;charset=UTF-8', origin: 'https://kanavka.store' }, body: body === undefined ? undefined : JSON.stringify(body),
  }), { ip: '10.9.' + Math.floor(Math.random() * 250) + '.' + Math.floor(Math.random() * 250) });
  const text = await res.text();
  let data: any = null;
  try { data = JSON.parse(text); } catch { /* не JSON */ }
  return { status: res.status, data, text, headers: res.headers };
}
let phoneN = 1000;
const form = (items: { id: string; qty?: number }[], extra: Record<string, unknown> = {}) => ({
  id: randomUUID(), items, name: 'Иван', phone: '+7 900 555-' + String(phoneN++).replace(/(\d\d)(\d\d)/, '$1-$2'), contact: 'phone', consent: true, ...extra,
});
const BASE = { telegram: 'kanavka_store', phone: '+7 900 123-45-67', address: 'Томск, ул. Гагарина, 39/2', hours: 'Среда-Воскресенье с 14.00 до 20.00', url: 'https://kanavka.store' };
const PAY = { pay_kn: 'https://qr.nspk.ru/KANAVKA', pay_sd: 'https://qr.nspk.ru/STEREODELO' };
/** сохранить настройки: on — какие функции включены */
async function settings(on: string[], extra: Record<string, unknown> = {}) {
  const r = await owner.post('/api/shop-settings', { ...BASE, ...extra, ...Object.fromEntries(on.map(k => ['on_' + k, '1'])) });
  resetShopCache();
  return r;
}
const catalog = async () => { resetShopCache(); return (await call('GET', '/api/shop/catalog')).data; };
const rec = (fields: Record<string, unknown>) => newRecord(owner, { qty: 1, ...fields });
// маленький настоящий JPEG-заголовок + наполнение: серверу важны подпись FF D8 и размер
const jpeg = (n: number, seed = 1) => 'data:image/jpeg;base64,' + Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, seed)]).toString('base64');

beforeAll(async () => {
  env = await makeEnv({ db: 'memory' });
  env.ctx.max = { enabled: () => true, send: async (text: string) => { sent.push(text); return true; }, me: async () => ({ username: 'bot', name: 'Канавка' }), updates: async () => [] };
  env.ctx.mail = { enabled: () => true, send: async m => { mails.push(m); } };
  env.ctx.storage = () => ({
    put: async (k, b) => { files.set(k, b); }, get: async k => { const b = files.get(k); if (!b) throw new Error('нет файла'); return b; },
    list: async p => [...files.keys()].filter(k => k.startsWith(p)).map(key => ({ key, size: files.get(key)!.length, modified: '' })), del: async k => { files.delete(k); },
  });
  env.ctx.cfg.maxChat = '777';
  await addUser(env, 'roman', { role: 'owner' }); await addUser(env, 'masha', { role: 'seller' }); await addUser(env, 'mila', { role: 'cashier' });
  owner = new Client(env); await owner.login('roman');
  seller = new Client(env); await seller.login('masha');
  cashier = new Client(env); await cashier.login('mila');
  shop = createShopApp({ ctx: async () => env.ctx, files: staticFiles(SHOP_DIR), dir: SHOP_DIR });
});
afterAll(async () => { await env.close(); });
beforeEach(() => { sent.length = 0; mails.length = 0; resetShopCache(); });

describe('Расчёт заказа', () => {
  const s = { on: { ...noFeatures(), pay: true, courier: true, ozon: true, pickup_discount: true }, courier_price: 300, free_from: 3, pickup_discount: 10, pay_sd: 'https://sd' };
  const items = (n: number, id = 'KN000001') => [{ id, price: 1000, qty: n }];
  test('V3-01 скидка за самовывоз — только от порога; курьер и Ozon от порога бесплатно; 1–2 штуки — по правилам', () => {
    expect(quote(items(2), 'pickup', s)).toMatchObject({ total: 2000, discount_pct: 0, saved: 0 });
    expect(quote(items(3), 'pickup', s)).toMatchObject({ total: 2700, discount_pct: 10, saved: 300, delivery_cost: 0 });
    expect(quote(items(2), 'courier', s)).toMatchObject({ total: 2300, delivery_cost: 300, discount_pct: 0 });
    expect(quote(items(3), 'courier', s)).toMatchObject({ total: 3000, delivery_cost: 0, delivery_note: 'Доставка бесплатно' });
    expect(quote(items(2), 'ozon', s)).toMatchObject({ total: 2000, delivery_cost: 0, delivery_note: 'Доставку оплачиваете сами при получении в Ozon' });
    expect(quote(items(3), 'ozon', s)).toMatchObject({ total: 3000, delivery_note: 'Доставку Ozon оплачиваем мы' });
    // скидка выключена или порог 0 — скидки нет
    expect(quote(items(5), 'pickup', { ...s, on: { ...s.on, pickup_discount: false } }).total).toBe(5000);
    expect(quote(items(5), 'pickup', { ...s, free_from: 0 })).toMatchObject({ total: 5000, discount_pct: 0 });
    expect(quote(items(5), 'courier', { ...s, free_from: 0 }).delivery_cost).toBe(300);
  });
  test('V3-02 части оплаты: KN и SD — отдельно, сертификат и доставка — Канавке; без ссылки Стереодела — одним платежом; сертификат без скидки и вне счёта штук', () => {
    const mix = [{ id: 'KN000001', price: 1000, qty: 1 }, { id: 'SD000002', price: 2500, qty: 1 }, { id: 'CERT', price: 3000, qty: 1, cert: true }];
    expect(quote(mix, 'courier', s)).toMatchObject({ count: 2, total: 6800, parts: { KN: 4300, SD: 2500 } });
    expect(quote(mix, 'courier', { ...s, pay_sd: '' }).parts).toEqual({ KN: 6800 });
    const three = [{ id: 'KN000001', price: 1000, qty: 2 }, { id: 'SD000002', price: 1000, qty: 1 }, { id: 'CERT', price: 2000, qty: 1, cert: true }];
    const q = quote(three, 'pickup', s);
    expect(q).toMatchObject({ count: 3, discount_pct: 10, saved: 300, total: 4700, parts: { KN: 3800, SD: 900 } });
    expect(q.lines.map(l => l.price)).toEqual([900, 900, 2000]);
    expect(deliveries(s, [{}])).toEqual(['pickup', 'courier', 'ozon']);
    expect(deliveries({ on: { ...s.on, pay: false } }, [{}]), 'без оплаты на сайте — только самовывоз').toEqual(['pickup']);
    expect(deliveries(s, [{ cert: true }])).toEqual(['digital']);
  });
});

describe('Функции выключены по умолчанию', () => {
  test('V3-03 после обновления сайт работает как раньше: бронь без оплаты, без скидки, без новых страниц и файлов; кассеты и Others не видны', async () => {
    await settings([]);
    const a = await rec({ artist: 'Обычная', price: 1000, qty: 5 });
    const mc = await rec({ artist: 'Кассетная', media: 'Кассета', price: 400 });
    const c = await catalog();
    expect(Object.values(c.settings.on).some(Boolean)).toBe(false);
    expect(c.pins).toEqual([]); expect(c.cert).toBeNull();
    expect(c.records.some((x: any) => x.id === mc.id), 'кассета не видна').toBe(false);
    for (const p of ['/kassety', '/skupka', '/sertifikat', '/avito.xml']) expect((await call('GET', p)).status, p).toBe(404);
    const sm = (await call('GET', '/sitemap.xml')).text;
    expect(sm).not.toMatch(/kassety|skupka|sertifikat/);
    const o = await call('POST', '/api/shop/orders', form([{ id: a.id, qty: 3 }]));
    expect(o.data).toMatchObject({ status: 'new', pay_mode: 'none', total: 3000, discount_pct: 0, pay: null });
    for (const d of ['courier', 'ozon']) expect((await call('POST', '/api/shop/orders', form([{ id: a.id }], { delivery: d, address: 'Томск, Ленина 1' }))).status, d).toBe(400);
    expect((await call('POST', '/api/shop/orders', form([{ id: 'CERT:2000' }]))).status).toBe(400);
    expect((await call('POST', '/api/shop/orders', form([{ id: a.id }], { pay: 'online' }))).data.pay_mode, 'оплата выключена — бронь').toBe('none');
  });
  test('V3-04 настройки: зависимости функций и проверка значений; меняет только владелец', async () => {
    expect((await seller.post('/api/shop-settings', BASE)).status).toBe(403);
    expect((await settings(['pay'])).data.error).toMatch(/ссылку QR Канавки/);
    expect((await settings(['courier'], PAY)).data.error).toMatch(/только вместе с «Оплата по QR/);
    expect((await settings(['cert'], PAY)).data.error).toMatch(/включите оплату/);
    expect((await settings(['email'])).data.error).toMatch(/адрес отправителя/);
    expect((await settings([], { pay_kn: 'qr.nspk.ru/x' })).data.error).toMatch(/начинается с https/);
    expect((await settings([], { pins: Array.from({ length: 13 }, (_, i) => 'KN' + String(i + 1).padStart(6, '0')).join(' ') })).data.error).toMatch(/не больше 12/);
    expect((await settings([], { cert_min: 2100, cert_step: 500 })).data.error).toMatch(/делиться на шаг/);
    expect((await settings([], { pickup_discount: 95 })).data.error).toMatch(/Скидка за самовывоз/);
    const ok = await settings(['pay', 'courier', 'ozon', 'pickup_discount'], { ...PAY, courier_price: '350', pins: 'kn000001, KN000002\nkn000001' });
    expect(ok.status).toBe(200);
    expect(ok.data.settings).toMatchObject({ courier_price: 350, free_from: 3, pickup_discount: 10, cert_min: 2000, cert_step: 500, pins: 'KN000001 KN000002' });
    expect(ok.data.settings.on).toMatchObject({ pay: true, courier: true, ozon: true, pickup_discount: true, cert: false, email: false });
  });
});

describe('Оплата по QR и доставка', () => {
  test('V3-05 смешанный заказ с курьером: два платежа со своими ссылками; «Я оплатил» → сообщение в MAX; «Оплата получена» — сотрудник; отправка с трек-номером; письма', async () => {
    await settings(['pay', 'courier', 'ozon', 'pickup_discount', 'email'], { ...PAY, email_from: 'zakaz@kanavka.store', email_reply: 'owner@example.com' });
    const kn = await rec({ artist: 'Канавочная', album: 'Раз', price: 1000 });
    const sd = await rec({ artist: 'Стерео', album: 'Два', price: 2500, series: 'SD' });
    expect(sd.id).toMatch(/^SD/);
    const o = (await call('POST', '/api/shop/orders', form([{ id: kn.id }, { id: sd.id }], { delivery: 'courier', address: 'Томск, Ленина 1, кв. 5', email: 'Buyer@Example.com' }))).data;
    expect(o).toMatchObject({ status: 'new', pay_mode: 'qr', total: 3800, delivery_cost: 300, goods: 3500 });
    expect(o.pay.parts.map((p: any) => [p.owner, p.amount, p.url])).toEqual([['KN', 1300, PAY.pay_kn], ['SD', 2500, PAY.pay_sd]]);
    expect(o.pay.parts[0].qr_svg).toMatch(/^<svg/);
    expect(Math.abs(o.hold_ms - env.clock.now() - 24 * 3600e3)).toBeLessThan(5000);
    expect(sent[0]).toMatch(/ждёт оплаты по QR/);
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: 'buyer@example.com', from: 'Канавка <zakaz@kanavka.store>', replyTo: 'owner@example.com', subject: `Заказ №${o.number} принят` });
    expect(mails[0].text).toMatch(/Платежей два/);
    expect(mails[0].text).toMatch(`https://kanavka.store/order/${o.id}`);
    // покупатель: «Я оплатил» (повтор — без второго сообщения)
    const cl = (await call('POST', `/api/shop/orders/${o.id}/claim`, {})).data;
    expect(cl).toMatchObject({ status: 'new', claimed: true });
    await call('POST', `/api/shop/orders/${o.id}/claim`, {});
    expect(sent.filter(t => /сообщил об оплате/.test(t))).toHaveLength(1);
    expect(sent.find(t => /сообщил об оплате/.test(t))).toMatch(/Канавка 1\s300\s₽, Стереодело 2\s500\s₽/);
    // склад: продавец подтвердить не может, сотрудник — может
    expect((await cashier.post(`/api/orders/${o.id}/paid`, {})).status).toBe(403);
    const staff = (await seller.get('/api/orders/' + o.id)).data;
    expect(staff).toMatchObject({ status: 'new', status_name: 'Покупатель сообщил об оплате', email: 'buyer@example.com', parts: { KN: 1300, SD: 2500 } });
    const paid = await seller.post(`/api/orders/${o.id}/paid`, {});
    expect(paid.data.order).toMatchObject({ status: 'paid', paid_by: 'masha' });
    expect((await seller.post(`/api/orders/${o.id}/paid`, {})).data.order.status, 'повтор не ломает').toBe('paid');
    expect(mails.at(-1)!.subject).toBe(`Заказ №${o.number}: оплата получена`);
    expect((await call('GET', '/api/shop/orders/' + o.id)).data).toMatchObject({ status: 'paid', pay: null });
    // отправка: продажа «Сайт», трек-номер покупателю
    const done = await seller.post(`/api/orders/${o.id}/complete`, { track: 'OZ-123' });
    expect(done.data.order).toMatchObject({ status: 'done', track: 'OZ-123' });
    expect(mails.at(-1)).toMatchObject({ subject: `Заказ №${o.number} отправлен` });
    expect(mails.at(-1)!.text).toMatch(/OZ-123/);
    expect((await owner.get('/api/records/' + kn.id)).data.qty).toBe(0);
  });
  test('V3-06 самовывоз: можно оплатить в магазине (бронь) или по QR; от 3 штук — скидка 10% и в чеке; Ozon 1–2 штуки — доставку платит покупатель', async () => {
    const a = await rec({ artist: 'Три штуки', price: 1000, qty: 6 });
    const shopPay = (await call('POST', '/api/shop/orders', form([{ id: a.id, qty: 2 }]))).data;
    expect(shopPay).toMatchObject({ pay_mode: 'none', total: 2000, discount_pct: 0, pay: null });
    const o = (await call('POST', '/api/shop/orders', form([{ id: a.id, qty: 3 }], { pay: 'online' }))).data;
    expect(o).toMatchObject({ pay_mode: 'qr', total: 2700, discount_pct: 10, saved: 300 });
    expect(o.pay.parts).toHaveLength(1);
    expect(o.items[0]).toMatchObject({ price: 900, full: 1000 });
    // не оплатил по QR, пришёл в магазин — выдать можно, цена со скидкой, в чеке скидка
    const done = (await seller.post(`/api/orders/${o.id}/complete`, {})).data;
    const rc = (await seller.get('/api/receipts/' + done.receipt)).data;
    expect(rc).toMatchObject({ discount: 10, total: { sum: 2700 } });
    expect(rc.items[0]).toMatchObject({ price: 900, full: 1000 });
    const oz = (await call('POST', '/api/shop/orders', form([{ id: a.id }], { delivery: 'ozon', address: 'Новосибирск, пункт Ozon на Ленина 5' }))).data;
    expect(oz).toMatchObject({ pay_mode: 'qr', total: 1000, delivery_cost: 0, delivery_note: 'Доставку оплачиваете сами при получении в Ozon' });
    expect((await call('POST', '/api/shop/orders', form([{ id: a.id }], { delivery: 'ozon', address: '' }))).status).toBe(400);
  });
  test('V3-07 не оплатил за 24 часа — бронь снята, пластинка снова на сайте; оплата после — если пластинка ещё есть', async () => {
    const a = await rec({ artist: 'Просрочка', price: 1500 });
    const o = (await call('POST', '/api/shop/orders', form([{ id: a.id }], { pay: 'online' }))).data;
    expect((await catalog()).records.some((x: any) => x.id === a.id)).toBe(false);
    env.clock.advance(24 * 3600e3 + 1000);
    try {
      expect((await call('GET', '/api/shop/orders/' + o.id)).data.status).toBe('expired');
      expect((await catalog()).records.some((x: any) => x.id === a.id)).toBe(true);
      await owner.post(`/api/records/${a.id}/move`, { kind: 'sale', price: 1500 });
      expect((await seller.post(`/api/orders/${o.id}/paid`, {})).status).toBe(409);
    } finally { env.clock.advance(-(24 * 3600e3 + 1000)); }
  });
});

describe('Подарочный сертификат', () => {
  let code = '';
  test('V3-08 на сайте: номинал от 2000 с шагом 500, оплата обязательна; код — только после «Оплата получена»; заказ закрыт', async () => {
    await settings(['pay', 'cert', 'email', 'pickup_discount'], { ...PAY, email_from: 'zakaz@kanavka.store' });
    expect((await catalog()).cert).toEqual({ min: 2000, step: 500, days: 365 });
    expect((await call('GET', '/sertifikat')).status).toBe(200);
    for (const bad of ['CERT:1500', 'CERT:2250']) expect((await call('POST', '/api/shop/orders', form([{ id: bad }]))).status, bad).toBe(400);
    const o = (await call('POST', '/api/shop/orders', form([{ id: 'CERT:3000' }], { email: 'gift@example.com' }))).data;
    expect(o).toMatchObject({ status: 'new', pay_mode: 'qr', delivery: 'digital', total: 3000 });
    expect(o.pay.parts.map((p: any) => [p.owner, p.amount])).toEqual([['KN', 3000]]);
    expect(JSON.stringify(o)).not.toMatch(/"code"/);
    expect((await seller.post(`/api/orders/${o.id}/complete`, {})).status, 'без оплаты сертификат не выдать').toBe(409);
    const paid = (await seller.post(`/api/orders/${o.id}/paid`, {})).data.order;
    expect(paid.status).toBe('done');
    const pub = (await call('GET', '/api/shop/orders/' + o.id)).data;
    expect(pub.items[0].code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    code = pub.items[0].code;
    expect(mails.at(-1)!.text).toMatch(code);
    const c = (await cashier.get('/api/certs/' + normCert(code))).data;
    expect(c).toMatchObject({ nominal: 3000, balance: 3000, active: true, order_number: o.number });
  });
  test('V3-09 в магазине: код в сканере — оплата чека; остаток уменьшается, доплата считается; отмена чека возвращает; чужой и истёкший код — отказ', async () => {
    const a = await rec({ artist: 'За сертификат', price: 1800 });
    const b = await rec({ artist: 'Вторая', price: 2000 });
    const sale = (await cashier.post('/api/moves', { kind: 'sale', items: [{ id: a.id, count: 1, price: 1800 }], cert: code })).data;
    expect(sale).toMatchObject({ sum: 1800, to_pay: 0, cert: { used: 1800, left: 1200 } });
    expect((await cashier.get('/api/receipts/' + sale.receipt)).data.cert).toMatchObject({ used: 1800 });
    const sale2 = (await cashier.post('/api/moves', { kind: 'sale', items: [{ id: b.id, count: 1, price: 2000 }], cert: code })).data;
    expect(sale2).toMatchObject({ sum: 2000, to_pay: 800, cert: { used: 1200, left: 0 } });
    const c = await rec({ artist: 'Третья', price: 500 });
    const used = await cashier.post('/api/moves', { kind: 'sale', items: [{ id: c.id, count: 1, price: 500 }], cert: code });
    expect(used.status).toBe(409);
    expect((await owner.get('/api/records/' + c.id)).data.qty, 'продажа не записана').toBe(1);
    expect((await cashier.post('/api/moves', { kind: 'sale', items: [{ id: c.id, count: 1, price: 500 }], cert: 'AAAA-BBBB-CCCC' })).status).toBe(404);
    expect((await cashier.post('/api/moves', { kind: 'sale', items: [{ id: c.id, count: 1, price: 500 }], cert: '123' })).status).toBe(400);
    // отмена второго чека возвращает 1200 на сертификат
    expect((await seller.post(`/api/receipts/${sale2.receipt}/undo`, {})).status).toBe(200);
    expect((await cashier.get('/api/certs/' + normCert(code))).data).toMatchObject({ balance: 1200, active: true });
  });
  test('V3-10 продажа сертификата в магазине: выпускает сотрудник, номинал по правилам; список с итогами; срок действия', async () => {
    expect((await cashier.post('/api/certs', { nominal: 2000 })).status).toBe(403);
    expect((await seller.post('/api/certs', { nominal: 1000 })).status).toBe(400);
    const c = (await seller.post('/api/certs', { nominal: 2500 })).data;
    expect(c).toMatchObject({ nominal: 2500, balance: 2500, active: true, by: 'masha' });
    expect(Math.abs(c.expires_ms - env.clock.now() - 365 * 864e5)).toBeLessThan(5000);
    const list = (await seller.get('/api/certs')).data;
    expect(list.total).toMatchObject({ count: 2, sold: 5500, used: 1800, left: 3700 });
    expect((await cashier.get('/api/certs')).status).toBe(403);
    // срок: сертификат на 1 день, через два дня — не действует
    await settings(['pay', 'cert'], { ...PAY, cert_days: '1' });
    const short = (await seller.post('/api/certs', { nominal: 2000 })).data;
    env.clock.advance(2 * 864e5);
    try {
      expect((await cashier.get('/api/certs/' + short.code)).data).toMatchObject({ expired: true, active: false });
      const x = await rec({ artist: 'Поздно', price: 500 });
      expect((await cashier.post('/api/moves', { kind: 'sale', items: [{ id: x.id, count: 1, price: 500 }], cert: short.code })).data.error).toMatch(/Срок сертификата/);
    } finally { env.clock.advance(-2 * 864e5); }
  });
});

describe('Каталог', () => {
  test('V3-11 закреплённые карточки: только те, что в продаже, в заданном порядке; выключено — пусто', async () => {
    const a = await rec({ artist: 'Пин А' }), b = await rec({ artist: 'Пин Б' }), gone = await rec({ artist: 'Продана', qty: 0 });
    await settings(['pins'], { pins: `${b.id} ${gone.id} ${a.id}` });
    expect((await catalog()).pins).toEqual([b.id, a.id]);
    await settings([], { pins: `${b.id} ${a.id}` });
    expect((await catalog()).pins).toEqual([]);
  });
  test('V3-12 жанр «Others» всегда: редкие жанры (меньше порога), Non-Music и жанры из списка; пластинка с основным жанром остаётся в нём', async () => {
    for (let i = 0; i < 3; i++) await rec({ artist: 'Рок ' + i, genre: 'Rock' });
    const rare = await rec({ artist: 'Редкая', genre: 'Brass & Military' });
    const both = await rec({ artist: 'Двойная', genre: 'Rock, Brass & Military' });
    const listed = await rec({ artist: 'Из списка', genre: 'Latin' }); await rec({ artist: 'Из списка 2', genre: 'Latin' }); await rec({ artist: 'Из списка 3', genre: 'Latin' });
    const nm = await rec({ artist: 'Чтец', genre: 'Non-Music' });
    await settings([], { others_min: '3', others_list: 'latin' });
    const g = async (id: string) => (await catalog()).records.find((x: any) => x.id === id).genres;
    expect(await g(rare.id)).toEqual(['Others']);
    expect(await g(both.id)).toEqual(['Rock']);
    expect(await g(listed.id)).toEqual(['Others']);
    expect(await g(nm.id)).toEqual(['Others']);
    // порог 0: по количеству не убираем, но Non-Music и Brass & Military — всё равно в «Others»
    await settings([], { others_min: '0' });
    expect(await g(rare.id)).toEqual(['Others']);
    expect(await g(listed.id)).toEqual(['Latin']);
  });
  test('V3-13 кассеты: видны, когда включены; страница /kassety и карта сайта; в заголовке карточки — «кассета», а не «виниловая пластинка»', async () => {
    const mc = await rec({ artist: 'Кино', album: 'Группа крови', media: 'Кассета', price: 900 });
    await settings(['cassettes']);
    expect((await catalog()).records.find((x: any) => x.id === mc.id)).toMatchObject({ media: 'Кассета' });
    const page = await call('GET', '/kassety');
    expect(page.status).toBe(200);
    expect(page.text).toMatch(`href="/r/${mc.id}"`);
    expect((await call('GET', '/sitemap.xml')).text).toMatch('<loc>https://kanavka.store/kassety</loc>');
    const card = (await call('GET', '/r/' + mc.id)).text;
    expect(card).toMatch(/<title>Кино — Группа крови[^<]*кассета[^<]*<\/title>/i);
    expect(card).not.toMatch(/<title>[^<]*виниловая пластинка/);
  });
  test('V3-14 «Покупаем пластинки»: страница с текстом владельца, абзацы; выключена — 404', async () => {
    await settings(['skupka'], { skupka_text: 'Покупаем рок и джаз.\n\nПришлите <b>фото</b> в Telegram.' });
    const p = await call('GET', '/skupka');
    expect(p.status).toBe(200);
    expect(p.text).toMatch('<h1 class="h-page">Покупаем пластинки</h1>');
    expect(p.text).toMatch('<p>Покупаем рок и джаз.</p>');
    expect(p.text).toMatch('&lt;b&gt;фото&lt;/b&gt;');
    expect((await call('GET', '/sitemap.xml')).text).toMatch('/skupka</loc>');
    await settings([]);
    expect((await call('GET', '/skupka')).status).toBe(404);
  });
});

describe('Свои фото', () => {
  test('V3-15 до 3 фото: JPEG, размер, только сотрудник; на сайте — вместо обложки, когда включено; удаление стирает файлы', async () => {
    const r = await rec({ artist: 'С фото', price: 1200 });
    const up = (n = 1) => seller.post(`/api/records/${r.id}/photos`, { full: jpeg(5000, n), thumb: jpeg(800, n) });
    expect((await cashier.post(`/api/records/${r.id}/photos`, { full: jpeg(5000), thumb: jpeg(800) })).status).toBe(403);
    expect((await seller.post(`/api/records/${r.id}/photos`, { full: 'data:image/png;base64,AAAA', thumb: jpeg(800) })).status).toBe(400);
    expect((await seller.post(`/api/records/${r.id}/photos`, { full: jpeg(601 * 1024), thumb: jpeg(800) })).status).toBe(400);
    const one = await up(1);
    expect(one.status).toBe(200);
    expect(one.data.photos).toHaveLength(1);
    expect((await up(1)).data.photos, 'тот же снимок повторно — не дублируется').toHaveLength(1);
    await up(2); await up(3);
    expect((await up(4)).data.error).toMatch(/уже 3 фото/);
    const name = one.data.photos[0];
    expect([...files.keys()].filter(k => k.startsWith('photos/' + r.id))).toHaveLength(6);
    // склад видит фото; сайт — только когда функция включена
    const img = await seller.req('GET', `/api/photo/${name}-t.jpg`);
    expect(img.status).toBe(200);
    await settings([]);
    expect((await catalog()).records.find((x: any) => x.id === r.id).photos).toEqual([]);
    await settings(['photos']);
    const pub = (await catalog()).records.find((x: any) => x.id === r.id);
    expect(pub.photos).toHaveLength(3);
    expect(pub).toMatchObject({ cover: `/photo/${name}.jpg`, thumb: `/photo/${name}-t.jpg` });
    const file = await call('GET', `/photo/${name}.jpg`);
    expect(file.status).toBe(200);
    expect(file.headers.get('content-type')).toBe('image/jpeg');
    expect((await call('GET', '/photo/..%2Fbackup.jpg')).status).toBe(404);
    const del = await seller.post(`/api/records/${r.id}/photos/delete`, { name });
    expect(del.data.photos).toHaveLength(2);
    expect(files.has(`photos/${name}.jpg`) || files.has(`photos/${name}-t.jpg`)).toBe(false);
  });
});

describe('Авито', () => {
  test('V3-16 файл автозагрузки: только когда включён; пластинки в продаже с ценой, адресом, фото; забронированная исчезает', async () => {
    const a = await rec({ artist: 'Для Авито', album: 'Альбом & Ко', price: 1700 });
    await settings(['avito', 'photos']);
    const x = await call('GET', '/avito.xml');
    expect(x.status).toBe(200);
    expect(x.headers.get('content-type')).toMatch(/xml/);
    const lint = spawnSync('xmllint', ['--noout', '-'], { input: x.text, encoding: 'utf8' });
    if (!lint.error) expect(lint.status, lint.stderr).toBe(0);
    const ad = new RegExp(`<Ad>\\s*<Id>${a.id}</Id>[\\s\\S]*?</Ad>`).exec(x.text)![0];
    expect(ad).toMatch('<Title>Для Авито — Альбом &amp; Ко, LP</Title>');
    expect(ad).toMatch('<Price>1700</Price>');
    expect(ad).toMatch('<Address>Томск, ул. Гагарина, 39/2</Address>');
    expect(ad).toMatch(`https://kanavka.store/r/${a.id}`);
    expect(x.text).toMatch(/<Image url="https:\/\/kanavka\.store\/photo\//);
    await call('POST', '/api/shop/orders', form([{ id: a.id }]));
    resetShopCache();
    expect((await call('GET', '/avito.xml')).text).not.toMatch(`<Id>${a.id}</Id>`);
    await settings([]);
    expect((await call('GET', '/avito.xml')).status).toBe(404);
  });
});

describe('Почта', () => {
  test('V3-17 пробное письмо из настроек; сбой почты не ломает заказ; без почты покупателя письма нет', async () => {
    await settings(['email'], { email_from: 'zakaz@kanavka.store', email_reply: 'owner@example.com' });
    expect((await seller.post('/api/shop-settings/test-mail', { to: 'x@example.com' })).status).toBe(403);
    expect((await owner.post('/api/shop-settings/test-mail', { to: 'не адрес' })).status).toBe(400);
    expect((await owner.post('/api/shop-settings/test-mail', { to: 'x@example.com' })).status).toBe(200);
    expect(mails.at(-1)).toMatchObject({ to: 'x@example.com', subject: 'Проверка почты «Канавки»', replyTo: 'owner@example.com' });
    const a = await rec({ artist: 'Письмо', price: 700, qty: 3 });
    mails.length = 0;
    await call('POST', '/api/shop/orders', form([{ id: a.id }]));
    expect(mails, 'покупатель не оставил почту').toHaveLength(0);
    const good = env.ctx.mail!;
    env.ctx.mail = { enabled: () => true, send: async () => { throw new Error('Postbox: 403'); } };
    try {
      const o = await call('POST', '/api/shop/orders', form([{ id: a.id }], { email: 'a@example.com' }));
      expect(o.status).toBe(200);
      expect(env.logs.some(l => /письмо о заказе не отправлено/.test(l))).toBe(true);
      const t = await owner.post('/api/shop-settings/test-mail', { to: 'x@example.com' });
      expect(t.status).toBe(400);
      expect(t.data.error).toMatch(/Postbox: 403/);
    } finally { env.ctx.mail = good; }
  });
});

describe('Отзывы из 2ГИС', () => {
  test('V3-18 отзывы: проверка ссылки, рейтинга и списка; на сайте — только когда включены; в HTML главной и «Контактов»; служебное из настроек покупателю не уходит', async () => {
    const REV = [
      { name: 'Ольга', rate: 5, date: '2026-10-05', text: 'Отличный выбор советских пластинок, всё честно описано.' },
      { name: '', rate: 9, date: 'вчера', text: 'Нашёл редкий Аквариум <script>alert(1)</script>' },
      { name: 'Пустой', rate: 4, date: '', text: '   ' },
    ];
    expect((await settings(['reviews'])).data.error).toMatch(/код виджета 2ГИС, ссылку на карточку или хотя бы один отзыв/);
    expect((await settings([], { gis_url: 'https://evil.example/firm/1' })).data.error).toMatch(/2gis\.ru/);
    expect((await settings([], { gis_rating: '7' })).data.error).toMatch(/от 1 до 5/);
    expect((await settings([], { reviews: 'не json' })).data.error).toMatch(/Отзывы/);
    expect((await settings([], { reviews: JSON.stringify(Array.from({ length: 21 }, () => REV[0])) })).data.error).toMatch(/не больше 20/);
    const ok = await settings(['reviews'], { gis_url: 'https://2gis.ru/tomsk/firm/70000001012345678/tab/reviews?m=84.9', gis_rating: '4,86', gis_count: '37', reviews: JSON.stringify(REV), email_reply: 'owner@example.com', avito_type: 'Пластинки' });
    expect(ok.status, JSON.stringify(ok.data)).toBe(200);
    expect(ok.data.settings).toMatchObject({ gis_url: 'https://2gis.ru/tomsk/firm/70000001012345678', gis_rating: '4.9', gis_count: 37 });
    expect(JSON.parse(ok.data.settings.reviews)).toEqual([REV[0], { name: 'Покупатель', rate: 5, date: '', text: REV[1].text }]);
    const cat = (await call('GET', '/api/shop/catalog')).data;
    expect(cat.settings.gis).toEqual({ url: 'https://2gis.ru/tomsk/firm/70000001012345678', reviews_url: 'https://2gis.ru/tomsk/firm/70000001012345678/tab/reviews', rating: '4.9', count: 37, reviews: JSON.parse(ok.data.settings.reviews), widget: null });
    // покупателю — только нужное витрине
    const pub = JSON.stringify(cat.settings);
    for (const secret of ['owner@example.com', 'email_reply', 'ya_verify', 'avito_type', 'others_list', '"api"']) expect(pub, secret).not.toContain(secret);
    const home = (await call('GET', '/')).text;
    expect(home).toMatch('<h2>Отзывы в 2ГИС</h2><p>Рейтинг 4,9 из 5, 37 отзывов.</p>');
    expect(home).toMatch('<p>Отличный выбор советских пластинок, всё честно описано.</p><p>— Ольга, 5 из 5, 2026-10-05</p>');
    expect(home).toMatch('Аквариум &lt;script&gt;');
    expect(home).toMatch('href="https://2gis.ru/tomsk/firm/70000001012345678/tab/reviews"');
    expect((await call('GET', '/kontakty')).text).toMatch('Отзывы в 2ГИС');
    expect((await call('GET', '/melodiya')).text).not.toMatch('Отзывы в 2ГИС');
    await settings([], { gis_url: 'https://2gis.ru/tomsk/firm/70000001012345678', reviews: JSON.stringify(REV) });
    expect((await call('GET', '/api/shop/catalog')).data.settings.gis).toBeNull();
    expect((await call('GET', '/')).text).not.toMatch('Отзывы в 2ГИС');
  });
});

describe('Виджет 2ГИС', () => {
  test('V3-20 код конструктора 2ГИС целиком → хранятся только номера; на сайте — фрейм со своей страницей и своей защитой; без кода — 404', async () => {
    const CODE = `<div class="gis-wrap" id="gis-wrap-70000001050314253"></div><script>(function(){ var BRANCH_ID = '70000001050314253';
  var ORG_ID    = '70000001050314252'; var html = '<script>window.__branchId__="' + BRANCH_ID + '";<\\/script>'; alert(document.cookie); })();</script>`;
    expect((await call('GET', '/widget/2gis')).status, 'без кода виджета').toBe(404);
    expect((await settings(['reviews'], { gis_widget: '<script>evil()</script>' })).data.error).toMatch(/Виджет 2ГИС/);
    const ok = await settings(['reviews'], { gis_widget: CODE, gis_url: 'https://2gis.ru/tomsk/firm/70000001115755320', gis_rating: '5', gis_count: '14' });
    expect(ok.status, JSON.stringify(ok.data)).toBe(200);
    expect(ok.data.settings.gis_widget, 'чужой код не хранится').toBe('70000001050314253:70000001050314252');
    // повторное сохранение формы — «номер:номер» принимается как есть
    expect((await settings(['reviews'], { gis_widget: ok.data.settings.gis_widget })).data.settings.gis_widget).toBe('70000001050314253:70000001050314252');
    // в старом формате конструктора (только window.__…__)
    expect((await settings(['reviews'], { gis_widget: '<script>window.__size__="big";window.__branchId__="70000001115755320";window.__orgId__="70000001115755319";</script>' })).data.settings.gis_widget).toBe('70000001115755320:70000001115755319');
    const cat = (await call('GET', '/api/shop/catalog')).data;
    expect(cat.settings.gis.widget).toEqual({ branch: '70000001115755320', org: '70000001115755319' });
    expect(JSON.stringify(cat.settings)).not.toMatch(/script/);
    const w = await call('GET', '/widget/2gis?t=dark');
    expect(w.status).toBe(200);
    expect(w.text).toMatch('window.__theme__="dark";window.__branchId__="70000001115755320";window.__orgId__="70000001115755319"');
    expect(w.text).toMatch('https://disk.2gis.com/widget-constructor/assets/iframe.js');
    const csp = w.headers.get('content-security-policy') || '';
    expect(csp).toMatch("script-src 'unsafe-inline' https://*.2gis.com");
    expect(csp).toMatch("frame-ancestors 'self'");
    // сайт разрешает свой фрейм, но чужие скрипты 2ГИС — только на странице виджета
    const site = (await call('GET', '/')).headers.get('content-security-policy') || '';
    expect(site).toMatch("frame-src 'self'");
    expect(site).not.toMatch('2gis');
    await settings(['reviews'], { gis_widget: '', gis_url: 'https://2gis.ru/tomsk/firm/70000001115755320' });
    expect((await call('GET', '/widget/2gis')).status).toBe(404);
  });
});

describe('Ящик «Оценка»', () => {
  test('V3-19 пластинки из ящика «Оценка» не на сайте: нет в каталоге, карточке, карте сайта, фидах; заказ отклоняется; переложили — появились', async () => {
    const r = await rec({ artist: 'Неоценённая', album: 'Пластинка', box: 'O-1' });
    const other = await rec({ artist: 'Оценённая', album: 'Пластинка', box: 'Z-1' });
    await owner.post('/api/boxes', { box: 'O-1', kind: 'appraisal' });
    resetShopCache();
    const ids = async () => { resetShopCache(); return (await catalog()).records.map((x: any) => x.id); };
    expect(await ids()).not.toContain(r.id);
    expect(await ids()).toContain(other.id);
    expect((await call('GET', '/api/shop/r/' + r.id)).status).toBe(404);
    expect((await call('GET', '/r/' + r.id)).status).toBe(404);
    for (const p of ['/sitemap.xml', '/feed.yml']) expect((await call('GET', p)).text, p).not.toContain(r.id);
    const o = await call('POST', '/api/shop/orders', { id: randomUUID(), items: [{ id: r.id }], name: 'Ольга', phone: '+7 900 111-22-33', contact: 'phone', delivery: 'pickup', consent: true });
    expect(o.status).toBe(409);
    // оценили — переложили в «Зарубежные»: на сайте
    await owner.patch(`/api/records/${r.id}`, { box: 'Z-1' });
    expect(await ids()).toContain(r.id);
    expect((await call('GET', '/api/shop/r/' + r.id)).status).toBe(200);
    // весь ящик сменил тип с «Оценки» — тоже
    await owner.patch(`/api/records/${r.id}`, { box: 'O-1' });
    expect(await ids()).not.toContain(r.id);
    await owner.post('/api/boxes/update', { box: 'O-1', kind: 'foreign' });
    expect(await ids()).toContain(r.id);
  });
});
