// Уведомления на телефоны сотрудников (веб-пуш): шифрование по RFC 8291, подпись VAPID, кто что получает, повторы, сбои.
import crypto, { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { makeEnv, addUser, Client, newRecord, type Env } from './helpers.js';
import { createPush, encrypt, pushEndpointOk, vapidFromEnv } from '../src/server/domain/webpush.js';
import { saleNotice } from '../src/server/domain/push.js';
import { createShopApp } from '../src/server/http/shop.js';
import { resetShopCache } from '../src/server/domain/shop.js';
import { dump } from '../src/server/domain/backup.js';

// ---------- «телефон»: ключи подписки и расшифровка (как это делает браузер) ----------
interface Phone { ecdh: crypto.ECDH; auth: Buffer; endpoint: string; sub: { endpoint: string; keys: { p256dh: string; auth: string } } }
function phone(name: string): Phone {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  const endpoint = `https://web.push.apple.com/QH${name}${crypto.randomBytes(8).toString('hex')}`;
  return { ecdh, auth, endpoint, sub: { endpoint, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } } };
}
const hmac = (k: Buffer, d: Buffer) => crypto.createHmac('sha256', k).update(d).digest();
/** расшифровка aes128gcm по RFC 8291 — независимо от кода сервера */
function decrypt(p: Phone, body: Buffer): any {
  const salt = body.subarray(0, 16), idlen = body[20], asPub = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
  const ua = p.ecdh.getPublicKey();
  const ikm = hmac(hmac(p.auth, p.ecdh.computeSecret(asPub)), Buffer.concat([Buffer.from('WebPush: info\0'), ua, asPub, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const pt = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  expect(pt[pt.length - 1], 'разделитель последней записи').toBe(2);
  return JSON.parse(pt.subarray(0, pt.length - 1).toString('utf8'));
}

// ---------- подставная служба уведомлений Apple ----------
interface Got { endpoint: string; headers: Record<string, string>; body: Buffer }
const got: Got[] = [];
const answer = new Map<string, number>();   // endpoint → код ответа (по умолчанию 201)
const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
  const h = Object.fromEntries(Object.entries((init?.headers || {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
  got.push({ endpoint: String(url), headers: h, body: Buffer.from(init!.body as Uint8Array) });
  return new Response(null, { status: answer.get(String(url)) ?? 201 });
}) as typeof fetch;
const KEY = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url');

let env: Env, owner: Client, seller: Client, kassa: Client, seller2: Client;
const P = { owner: phone('owner'), seller: phone('seller'), kassa: phone('kassa'), seller2: phone('seller2') };
const to = (p: Phone) => got.filter(g => g.endpoint === p.endpoint);
const sale = async (c: Client, id: string, source = 'shop', key = randomUUID()) =>
  c.post('/api/moves', { kind: 'sale', items: [{ id, count: 1 }], source }, { 'Idempotency-Key': key });

beforeAll(async () => {
  env = await makeEnv({ db: 'occ' });
  env.ctx.push = createPush({ key: KEY, subject: 'https://kanavka.store', fetch: fakeFetch, now: env.clock.now });
  await addUser(env, 'roman', { role: 'owner', name: 'Роман' });
  await addUser(env, 'anya', { role: 'seller', name: 'Аня' });
  await addUser(env, 'katya', { role: 'cashier', name: 'Катя' });
  await addUser(env, 'ivan', { role: 'seller', name: 'Иван' });
  owner = new Client(env); await owner.login('roman');
  seller = new Client(env); await seller.login('anya');
  kassa = new Client(env); await kassa.login('katya');
  seller2 = new Client(env); await seller2.login('ivan');
});
afterAll(async () => { await env.close(); });

describe('Уведомления: шифрование и подпись', () => {
  test('PU-01 шифрование совпадает с примером RFC 8291; ключ сервера из VAPID_KEY; подпись JWT проверяется; чужие адреса отклоняются', () => {
    const e = crypto.createECDH('prime256v1');
    e.setPrivateKey(Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url'));
    const out = encrypt(Buffer.from('When I grow up, I want to be a watermelon'), 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', 'BTBZMqHH6r4Tts7J_aSIgg',
      { salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'), ephemeral: e });
    expect(out.toString('base64url')).toBe('DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
    const k = vapidFromEnv(KEY)!;
    expect(Buffer.from(k.publicKey, 'base64url')).toHaveLength(65);
    const [h, b, s] = k.jwt('https://web.push.apple.com', 'https://kanavka.store', 1_800_000_000).split('.');
    const pub = Buffer.from(k.publicKey, 'base64url');
    const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') }, format: 'jwk' });
    expect(crypto.verify('sha256', Buffer.from(`${h}.${b}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'))).toBe(true);
    expect(JSON.parse(Buffer.from(b, 'base64url').toString())).toEqual({ aud: 'https://web.push.apple.com', exp: 1_800_043_200, sub: 'https://kanavka.store' });
    expect([vapidFromEnv(''), vapidFromEnv('мусор'), vapidFromEnv(crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'))]).toEqual([null, null, null]);
    expect(['https://web.push.apple.com/abc', 'https://fcm.googleapis.com/fcm/send/x', 'https://updates.push.services.mozilla.com/wpush/v2/x'].every(pushEndpointOk)).toBe(true);
    expect(['http://web.push.apple.com/a', 'https://evil.example/a', 'https://web.push.apple.com:8443/a', 'https://169.254.169.254/'].some(pushEndpointOk)).toBe(false);
  });

  test('PU-02 тексты: магазин, Авито; ярмарка и сайт — без уведомления о продаже', () => {
    const l = [{ id: 'KN000001', artist: 'Pink Floyd', album: 'The Wall', count: 1, price: 7800 }, { id: 'KN000002', artist: 'Кино', album: 'Звезда', count: 2, price: 1500 }, { id: 'MELODIYA', artist: '', album: '', count: 1, price: 300 }];
    const n = saleNotice('shop', l, 11100, 'Аня', 'op-1')!;
    expect(n.event).toBe('shop');
    expect(n.msg.title).toMatch(/^Продажа в магазине — 11\s100\s₽$/);
    expect(n.msg.body).toBe('Pink Floyd — The Wall; Кино — Звезда × 2 и ещё 1 (4 шт.) · Аня');
    expect(n.msg.url).toBe('#/receipt/op-1');
    expect(saleNotice('fair', l.slice(0, 1), 7800, 'Аня', 'x')).toBeNull();
    expect(saleNotice('avito', l.slice(0, 1), 7800, 'Аня', 'x')).toMatchObject({ event: 'avito', msg: { title: expect.stringMatching(/^Продажа на Авито/) } });
    expect(saleNotice('site', l, 1, 'Аня', 'x')).toBeNull();
  });
});

describe('Уведомления: кто что получает', () => {
  test('PU-03 без ключа — выключено; подписка: свой телефон, только разрешённое роли; продавцу по умолчанию ничего', async () => {
    const push = env.ctx.push;
    env.ctx.push = createPush({ key: '', subject: 'x', fetch: fakeFetch });
    expect((await seller.get('/api/push')).data).toMatchObject({ enabled: false, key: '' });
    expect((await seller.post('/api/push/subscribe', { subscription: P.seller.sub })).status).toBe(400);
    env.ctx.push = push;
    const info = (await seller.get('/api/push')).data;
    expect(info).toMatchObject({ enabled: true, allowed: ['shop', 'avito', 'order'], devices: [] });
    expect(info.key).toBe(vapidFromEnv(KEY)!.publicKey);
    expect(info.policy, 'правила видит только владелец').toBeUndefined();
    expect((await seller.post('/api/push/subscribe', { subscription: { ...P.seller.sub, endpoint: 'https://evil.example/x' } })).status).toBe(400);
    expect((await seller.post('/api/push/subscribe', { subscription: { ...P.seller.sub, keys: { p256dh: 'x', auth: 'y' } } })).status).toBe(400);
    const s = await seller.post('/api/push/subscribe', { subscription: P.seller.sub, events: ['shop', 'avito', 'order', 'чужое'], device: 'iPhone<script>' });
    expect(s.status).toBe(200);
    expect(s.data.devices).toEqual([expect.objectContaining({ device: 'iPhonescript', events: ['shop', 'avito', 'order'], endpoint: P.seller.endpoint })]);
    expect((await owner.post('/api/push/subscribe', { subscription: P.owner.sub, device: 'iPhone' })).data.devices[0].events).toEqual(['shop', 'avito', 'order']);
    expect((await seller2.post('/api/push/subscribe', { subscription: P.seller2.sub, events: ['shop'] })).status).toBe(200);
    // продавец (кассир): API доступно, но по умолчанию ему ничего не разрешено
    const k = await kassa.get('/api/push');
    expect(k.status).toBe(200);
    expect(k.data.allowed).toEqual([]);
    expect((await kassa.post('/api/push/subscribe', { subscription: P.kassa.sub, events: ['shop'] })).data.devices[0].events).toEqual([]);
    expect((await kassa.post('/api/push/policy', { policy: { shop: ['cashier'] } })).status).toBe(403);
    expect((await seller.post('/api/push/policy', { policy: { shop: ['seller'] } })).status).toBe(403);
    const o = (await owner.get('/api/push')).data;
    expect(o.policy).toEqual({ shop: ['owner', 'seller'], avito: ['owner', 'seller'], order: ['owner', 'seller'] });
    expect(o.people.map((p: any) => p.name)).toEqual(['Аня', 'Иван', 'Катя', 'Роман']);
  });

  test('PU-04 продажа в магазине: всем подписанным с разрешением, кроме продавшего; текст, чек, подпись и заголовки', async () => {
    const a = await newRecord(owner, { artist: 'Pink Floyd', album: 'The Wall', price: 7800, qty: 3 });
    got.length = 0;
    const key = randomUUID();
    const r = await sale(seller, a.id, 'shop', key);
    expect(r.status).toBe(200);
    expect(to(P.seller), 'о своей продаже — нет').toHaveLength(0);
    expect(to(P.kassa), 'кассиру не разрешено').toHaveLength(0);
    expect(to(P.owner)).toHaveLength(1);
    expect(to(P.seller2)).toHaveLength(1);
    const g = to(P.owner)[0];
    expect(decrypt(P.owner, g.body)).toEqual({ title: expect.stringMatching(/^Продажа в магазине — 7\s800\s₽$/), body: 'Pink Floyd — The Wall · Аня', url: '#/receipt/' + r.data.receipt, tag: expect.stringMatching(/^sale-/) });
    expect(g.headers).toMatchObject({ 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: '86400', urgency: 'high' });
    expect(g.headers.authorization).toMatch(new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${vapidFromEnv(KEY)!.publicKey}$`));
    expect(decrypt(P.seller2, to(P.seller2)[0].body).title).toMatch(/Продажа в магазине/);
    // повтор той же операции (плохая связь) — второго уведомления нет
    got.length = 0;
    expect((await sale(seller, a.id, 'shop', key)).data.receipt).toBe(r.data.receipt);
    expect(got).toHaveLength(0);
    // продажа из карточки (одна пластинка) — тоже
    await owner.post(`/api/records/${a.id}/move`, { kind: 'sale', source: 'shop' });
    expect(to(P.seller).map(x => decrypt(P.seller, x.body).body)).toEqual(['Pink Floyd — The Wall · Роман']);
    expect(to(P.owner)).toHaveLength(0);
  });

  test('PU-05 Авито: своё событие; кто выбрал только «магазин» — не получает; приход и списание — без уведомлений', async () => {
    const a = await newRecord(owner, { artist: 'Кино', album: 'Группа крови', price: 4500, qty: 5 });
    got.length = 0;
    await owner.post(`/api/records/${a.id}/move`, { kind: 'sale', source: 'avito', price: 5000 });
    expect(decrypt(P.seller, to(P.seller)[0].body)).toMatchObject({ title: expect.stringMatching(/^Продажа на Авито — 5\s000\s₽$/), body: 'Кино — Группа крови · Роман' });
    expect(to(P.seller2), 'Иван выбрал только магазин').toHaveLength(0);
    got.length = 0;
    await owner.post(`/api/records/${a.id}/move`, { kind: 'receipt', count: 2 });
    await owner.post('/api/moves', { kind: 'writeoff', items: [{ id: a.id }] });
    expect(got).toHaveLength(0);
  });

  test('PU-06 владелец разрешает продавцу (кассиру): после подписки он получает продажи; ярмарка — никому; выключенный сотрудник — нет', async () => {
    const pol = await owner.post('/api/push/policy', { policy: { shop: ['owner', 'seller', 'cashier', 'хакер'], avito: ['owner', 'seller'], order: ['owner'] } });
    expect(pol.data.policy).toEqual({ shop: ['owner', 'seller', 'cashier'], avito: ['owner', 'seller'], order: ['owner'] });
    expect((await kassa.post('/api/push/subscribe', { subscription: P.kassa.sub, events: ['shop', 'avito'] })).data.devices[0].events).toEqual(['shop']);
    const a = await newRecord(owner, { artist: 'ДДТ', album: 'Осень', price: 2000, qty: 5 });
    got.length = 0;
    await sale(owner, a.id, 'fair');
    expect(got, 'ярмарка — без уведомлений').toHaveLength(0);
    await sale(owner, a.id, 'shop');
    expect(decrypt(P.kassa, to(P.kassa)[0].body).title).toMatch(/^Продажа в магазине/);
    // Ивана отключили — уведомления ему больше не идут, хотя подписка осталась
    await owner.post('/api/users/ivan', { disabled: true });
    got.length = 0;
    await sale(owner, a.id, 'shop');
    expect(to(P.seller2)).toHaveLength(0);
    expect(to(P.kassa)).toHaveLength(1);
    await owner.post('/api/users/ivan', { disabled: false });
    await seller2.login('ivan');   // отключение закрыло его входы
  });

  test('PU-07 заказ с сайта: «Новый заказ» и «покупатель оплатил» — тем, кому разрешены заказы', async () => {
    const a = await newRecord(owner, { artist: 'Аквариум', album: 'Табу', price: 3000, qty: 1 });
    resetShopCache();
    const shop = createShopApp({ ctx: async () => env.ctx });
    got.length = 0;
    const res = await shop.fetch(new Request('https://shop.test/api/shop/orders', {
      method: 'POST', headers: { 'content-type': 'text/plain;charset=UTF-8', origin: 'https://kanavka.store' },
      body: JSON.stringify({ id: randomUUID(), items: [{ id: a.id }], name: 'Ольга', phone: '+7 900 111-22-33', contact: 'phone', delivery: 'pickup', consent: true }),
    }), { ip: '10.1.1.1' });
    const o = await res.json() as any;
    expect(res.status, JSON.stringify(o)).toBe(200);
    expect(to(P.seller), 'заказы — только владельцу (правило из PU-06)').toHaveLength(0);
    expect(decrypt(P.owner, to(P.owner)[0].body)).toEqual({
      title: expect.stringMatching(new RegExp(`^Заказ с сайта №${o.number} — 3\\s000\\s₽$`)), body: 'Ольга · Самовывоз из магазина · Аквариум — Табу',
      url: expect.stringMatching(/^#\/orders\//), tag: 'order-' + o.number,
    });
  });

  test('PU-08 служба ответила 410 — подписка удалена; 500 и обрыв — в журнал, продажа проходит; «Проверить», «Выключить», чужой телефон', async () => {
    const a = await newRecord(owner, { artist: 'Сбой', album: 'Связи', price: 1000, qty: 5 });
    answer.set(P.seller.endpoint, 410);
    answer.set(P.kassa.endpoint, 500);
    const r = await sale(owner, a.id, 'shop');
    expect(r.status).toBe(200);
    expect((await seller.get('/api/push')).data.devices).toEqual([]);
    expect((await kassa.get('/api/push')).data.devices).toHaveLength(1);
    expect(env.logs.some(l => /Уведомления: не доставлено — katya: 500/.test(l))).toBe(true);
    answer.clear();
    // «Проверить» — на свой телефон; чужой endpoint — нет
    got.length = 0;
    expect((await owner.post('/api/push/test', { endpoint: P.owner.endpoint })).status).toBe(200);
    expect(decrypt(P.owner, got[0].body)).toMatchObject({ title: 'Канавка: проверка', body: 'Уведомления работают, Роман.' });
    expect((await seller2.post('/api/push/test', { endpoint: P.owner.endpoint })).status).toBe(404);
    answer.set(P.owner.endpoint, 500);
    expect((await owner.post('/api/push/test', { endpoint: P.owner.endpoint })).data.error).toMatch(/^Не доставлено/);
    answer.clear();
    // выключить: свой — может каждый, чужой — только владелец
    const kid = (await kassa.get('/api/push')).data.devices[0].id;
    await seller2.post('/api/push/unsubscribe', { id: kid });
    expect((await kassa.get('/api/push')).data.devices).toHaveLength(1);
    await owner.post('/api/push/unsubscribe', { id: kid });
    expect((await kassa.get('/api/push')).data.devices).toHaveLength(0);
    await seller2.post('/api/push/unsubscribe', { endpoint: P.seller2.endpoint });
    expect((await seller2.get('/api/push')).data.devices).toHaveLength(0);
  });

  test('PU-09 телефон переходит к тому, кто вошёл; не больше 5 телефонов на человека; телефоны не попадают в резервную копию', async () => {
    const shared = phone('shared');
    await seller.post('/api/push/subscribe', { subscription: shared.sub });
    await seller2.post('/api/push/subscribe', { subscription: shared.sub });
    expect((await seller.get('/api/push')).data.devices).toHaveLength(0);
    expect((await seller2.get('/api/push')).data.devices).toHaveLength(1);
    for (let i = 0; i < 6; i++) { env.clock.advance(1000); await seller.post('/api/push/subscribe', { subscription: phone('s' + i).sub }); }
    expect((await seller.get('/api/push')).data.devices).toHaveLength(5);
    const b = await dump(env.db, env.clock.now(), 'Asia/Tomsk');
    expect(Object.keys(b.tables)).not.toContain('k2_push');
  });
});
