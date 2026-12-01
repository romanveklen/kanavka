// Заказы с сайта: бронь, тестовая оплата, сообщения в MAX, выдача на складе (продажа «Сайт»), отмена, CORS.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { makeEnv, addUser, Client, newRecord, journalMismatches, dbRecord, movementsOf, type Env } from './helpers.js';
import { createShopApp } from '../src/server/http/shop.js';
import { checkData } from '../src/server/domain/check.js';
import { HOLD_MS } from '../src/server/domain/orders.js';
import { resetShopCache } from '../src/server/domain/shop.js';

let env: Env, owner: Client, kassa: Client, shop: ReturnType<typeof createShopApp>;
const sent: string[] = [];
const S = 'https://shop.test';
async function call(method: string, url: string, body?: unknown, origin = 'https://kanavka.store') {
  const res = await shop.fetch(new Request(S + url, {
    method, headers: { 'content-type': 'text/plain;charset=UTF-8', origin }, body: body === undefined ? undefined : JSON.stringify(body),
  }), { ip: '10.9.9.' + Math.floor(Math.random() * 200) });
  return { status: res.status, data: await res.json().catch(() => null) as any, headers: res.headers };
}
const form = (items: { id: string; qty?: number }[], extra: Record<string, unknown> = {}) => ({
  id: randomUUID(), items, name: 'Иван', phone: '8 (900) 123-45-67', contact: 'max', delivery: 'cdek', address: 'Томск, ул. Советская, 10, ПВЗ СДЭК', consent: true, comment: 'Позвоните', ...extra,
});

beforeAll(async () => {
  env = await makeEnv({ db: 'occ' });
  env.ctx.max = { enabled: () => true, send: async (t: string) => { sent.push(t); return true; }, me: async () => ({ username: 'kanavka_bot', name: 'Канавка' }), updates: async () => [] };
  env.ctx.cfg.appUrl = 'https://sklad.kanavka.store';
  // эти тесты — про оплату по QR (PAY_MODE=fake) и доставку; бронь без оплаты — tests/reserve.test.ts
  env.ctx.cfg.payMode = 'fake';
  env.ctx.cfg.maxChat = '-70000001';
  await addUser(env, 'roman', { role: 'owner' });
  await addUser(env, 'katya', { role: 'cashier' });
  owner = new Client(env); await owner.login('roman');
  kassa = new Client(env); await kassa.login('katya');
  shop = createShopApp({ ctx: async () => env.ctx });
});
afterAll(async () => { await env.close(); });

describe('Заказы с сайта', () => {
  test('OR-01 заказ бронирует пластинки, витрина их прячет, MAX получает заказ; тестовая оплата; выдача — продажа «Сайт»', async () => {
    const a = await newRecord(owner, { artist: 'Кино', album: 'Звезда', qty: 1, price: 3000 });
    const b = await newRecord(owner, { artist: 'ДДТ', album: 'Осень', qty: 3, price: 1500 });
    resetShopCache();
    const f = form([{ id: a.id }, { id: b.id, qty: 2 }]);
    const r = await call('POST', '/api/shop/orders', f);
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.headers.get('access-control-allow-origin')).toBe('https://kanavka.store');
    expect(r.data).toMatchObject({ number: 1001, status: 'new', total: 6000, delivery_name: 'СДЭК, пункт выдачи', pay: { test: true, amount: 6000 } });
    expect(r.data.pay.qr_svg).toMatch(/^<svg/);
    // повтор того же запроса (обрыв связи) — тот же заказ, второго сообщения нет
    expect((await call('POST', '/api/shop/orders', f)).data.number).toBe(1001);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/Новый заказ №1001/);
    expect(sent[0]).toMatch(/\+7 900 123-45-67, лучше писать в MAX/);
    expect(sent[0]).toContain(`${a.id} Кино — Звезда`);
    expect(sent[0]).toContain('https://sklad.kanavka.store/#/orders/' + f.id);
    // витрина: «Звезды» нет, «Осени» осталась одна
    const cat = (await call('GET', '/api/shop/catalog')).data.records;
    expect(cat.find((x: any) => x.id === a.id)).toBeUndefined();
    expect(cat.find((x: any) => x.id === b.id).qty).toBe(1);
    expect((await call('GET', '/api/shop/r/' + a.id)).data.record.sold).toBe(true);
    // второй покупатель ту же пластинку не закажет
    const r2 = await call('POST', '/api/shop/orders', form([{ id: a.id }]));
    expect(r2.status).toBe(409);
    expect(r2.data.error).toMatch(/уже купили или отложили/);
    // оплата (тест): статус, второе сообщение
    const p = await call('POST', `/api/shop/orders/${f.id}/test-pay`);
    expect(p.data).toMatchObject({ status: 'paid', pay: null });
    await call('POST', `/api/shop/orders/${f.id}/test-pay`);
    expect(sent.filter(t => /оплачен/.test(t))).toHaveLength(1);
    // через 30 минут оплаченный заказ бронь не теряет
    env.clock.offset += HOLD_MS + 60e3;
    resetShopCache();
    expect((await call('GET', '/api/shop/catalog')).data.records.find((x: any) => x.id === a.id)).toBeUndefined();
    // склад: список, выдача продавцом — продажа с местом «Сайт»
    const list = (await kassa.get('/api/orders')).data;
    expect(list.open).toBe(1);
    expect(list.reserved[a.id]).toBe(1001);
    expect(list.orders[0]).toMatchObject({ number: 1001, status: 'paid', phone_fmt: '+7 900 123-45-67', contact_name: 'MAX' });
    const done = await kassa.post(`/api/orders/${f.id}/complete`, {});
    expect(done.status, JSON.stringify(done.data)).toBe(200);
    expect(done.data.order.status).toBe('done');
    expect((await dbRecord(env.db, a.id)).qty).toBe(0);
    expect((await dbRecord(env.db, b.id)).qty).toBe(1);
    const mv = (await movementsOf(env.db, b.id)).find(m => m.kind === 'sale')!;
    expect(mv).toMatchObject({ delta: -2, price: 1500, source: 'site', note: 'Заказ №1001' });
    expect((await owner.get('/api/receipts/' + done.data.receipt)).data.total.sum).toBe(6000);
    expect((await kassa.post(`/api/orders/${f.id}/complete`, {})).status).toBe(409);
    expect((await checkData(env.db, 'Asia/Tomsk')).problems).toEqual([]);
    expect(await journalMismatches(env.db)).toEqual([]);
  });

  test('OR-02 неоплаченный заказ через 30 минут отпускает бронь; оплата после — если пластинка ещё есть', async () => {
    const a = await newRecord(owner, { artist: 'Аквариум', album: 'Табу', qty: 1, price: 2000 });
    const f = form([{ id: a.id }], { delivery: 'pickup', address: '' });
    expect((await call('POST', '/api/shop/orders', f)).status).toBe(200);
    resetShopCache();
    expect((await call('GET', '/api/shop/catalog')).data.records.find((x: any) => x.id === a.id)).toBeUndefined();
    env.clock.offset += HOLD_MS + 1000;
    resetShopCache();
    expect((await call('GET', '/api/shop/orders/' + f.id)).data.status).toBe('expired');
    expect((await call('GET', '/api/shop/catalog')).data.records.find((x: any) => x.id === a.id)).toBeTruthy();
    // её купил другой — оплатить старый заказ нельзя
    const g = form([{ id: a.id }]);
    expect((await call('POST', '/api/shop/orders', g)).status).toBe(200);
    const late = await call('POST', `/api/shop/orders/${f.id}/test-pay`);
    expect(late.status).toBe(409);
    expect(late.data.error).toMatch(/Бронь истекла/);
    // отмена на складе — бронь снята сразу; продавец отменить не может
    expect((await kassa.post(`/api/orders/${g.id}/cancel`, {})).status).toBe(403);
    expect((await owner.post(`/api/orders/${g.id}/cancel`, { reason: 'Передумал' })).data.order).toMatchObject({ status: 'cancelled', cancel_reason: 'Передумал' });
    resetShopCache();
    expect((await call('GET', '/api/shop/catalog')).data.records.find((x: any) => x.id === a.id)).toBeTruthy();
  });

  test('OR-03 проверка формы, чужой сайт, робот', async () => {
    const a = await newRecord(owner, { artist: 'Тест', album: 'Форма', qty: 1, price: 100 });
    const bad = async (extra: Record<string, unknown>, re: RegExp) => {
      const r = await call('POST', '/api/shop/orders', form([{ id: a.id }], extra));
      expect(r.status, JSON.stringify(extra)).toBe(400);
      expect(r.data.error).toMatch(re);
    };
    await bad({ name: '' }, /имя/);
    await bad({ phone: '123' }, /телефон/);
    await bad({ delivery: 'post' }, /способ получения/);
    await bad({ delivery: 'yandex_courier', address: '' }, /адрес доставки/);
    await bad({ delivery: 'ozon', address: '' }, /пункта выдачи/);
    await bad({ consent: false }, /согласие/);
    await bad({ website: 'http://spam' }, /не принят/);
    await bad({ items: [] }, /Корзина пуста/);
    await bad({ id: 'abc' }, /номер заказа/);
    const evil = await call('POST', '/api/shop/orders', form([{ id: a.id }]), 'https://evil.example');
    expect(evil.status).toBe(403);
    // предпросмотр Тильды можно; CORS на каталог для чужих сайтов не выдаётся
    // блок для Тильды убран: её предпросмотр больше не «свой» сайт
    expect((await call('GET', '/api/shop/catalog', undefined, 'https://project123.tilda.ws')).headers.get('access-control-allow-origin')).toBeNull();
    expect((await call('GET', '/api/shop/catalog', undefined, 'https://evil.example')).headers.get('access-control-allow-origin')).toBeNull();
    expect((await call('OPTIONS', '/api/shop/orders')).status).toBe(204);
  });
});
