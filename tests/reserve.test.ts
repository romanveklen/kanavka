// Заказ без оплаты на сайте (по умолчанию): бронь на 24 часа, только самовывоз; сообщение в MAX — лично владельцу,
// которого привязали кодом (./kanavka.sh max). Клиент MAX: новый адрес API и сертификат Минцифры только для MAX.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { makeEnv, addUser, Client, newRecord, tmpDir, type Env } from './helpers.js';
import { createShopApp } from '../src/server/http/shop.js';
import { resetShopCache } from '../src/server/domain/shop.js';
import { runAdmin } from '../src/server/admin.js';
import { createMax, findByCode, maxRecipient, type MaxUpdate } from '../src/server/domain/max.js';
import { loadConfig } from '../src/server/config.js';
import { discogsGenres, musicGenres } from '../src/shared/codes.js';

let env: Env, owner: Client, shop: ReturnType<typeof createShopApp>;
const sent: { text: string; to: string }[] = [];
let ups: MaxUpdate[] = [];
async function call(method: string, url: string, body?: unknown) {
  const res = await shop.fetch(new Request('https://shop.test' + url, {
    method, headers: { 'content-type': 'text/plain;charset=UTF-8', origin: 'https://kanavka.store' }, body: body === undefined ? undefined : JSON.stringify(body),
  }), { ip: '10.8.8.' + Math.floor(Math.random() * 200) });
  return { status: res.status, data: await res.json().catch(() => null) as any };
}
const form = (items: { id: string; qty?: number }[], extra: Record<string, unknown> = {}) => ({
  id: randomUUID(), items, name: 'Иван', phone: '8 900 123-45-67', contact: 'max', consent: true, ...extra,
});

beforeAll(async () => {
  env = await makeEnv({ db: 'memory' });
  env.ctx.max = {
    enabled: () => true, send: async (text: string, to: string) => { sent.push({ text, to }); return true; },
    me: async () => ({ username: 'kanavka_bot', name: 'Канавка' }), updates: async () => ups,
  };
  env.ctx.cfg.appUrl = 'https://kanavka.store/sklad';
  await addUser(env, 'roman', { role: 'owner' });
  owner = new Client(env); await owner.login('roman');
  shop = createShopApp({ ctx: async () => env.ctx });
});
afterAll(async () => { await env.close(); });

describe('Бронь без оплаты', () => {
  test('RS-01 по умолчанию оплаты нет: только самовывоз, бронь 24 часа, без QR; витрина прячет пластинку', async () => {
    expect(loadConfig({}).payMode).toBe('none');
    expect(loadConfig({}).maxApi).toBe('https://platform-api2.max.ru');
    const a = await newRecord(owner, { artist: 'Кино', album: 'Звезда', qty: 1, price: 3000 });
    resetShopCache();
    const cdek = await call('POST', '/api/shop/orders', form([{ id: a.id }], { delivery: 'cdek', address: 'Томск, пр. Ленина, 1' }));
    expect(cdek.status).toBe(400);
    expect(cdek.data.error).toMatch(/способ получения сейчас недоступен/);
    const r = await call('POST', '/api/shop/orders', form([{ id: a.id }]));
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ status: 'new', status_name: 'Отложен, ждёт покупателя', delivery: 'pickup', pay: null, pay_mode: 'none' });
    expect(r.data.hold_ms - Date.parse(r.data.created_at)).toBe(24 * 3600e3);
    expect((await call('POST', `/api/shop/orders/${r.data.id}/test-pay`, {})).status).toBe(403);
    resetShopCache();
    expect((await call('GET', '/api/shop/catalog')).data.records.some((x: any) => x.id === a.id)).toBe(false);
    // склад: бронь, без «не оплачен»
    const o = (await owner.get('/api/orders/' + r.data.id)).data;
    expect(o).toMatchObject({ status: 'new', status_name: 'Отложен, ждёт покупателя', pay_mode: 'none' });
    // ни владелец не привязан, ни MAX_CHAT_ID — сообщение не отправляется (заказ при этом есть)
    expect(sent.length).toBe(0);
  });

  test('RS-02 привязка владельца MAX по коду; заказы — только ему в личные сообщения', async () => {
    const s1: any = await runAdmin(env.ctx, { action: 'max-link' }, {});
    expect(s1.code).toMatch(/^\d{6}$/);
    expect(s1.link).toBe(`https://max.ru/kanavka_bot?start=${s1.code}`);
    // кто-то чужой нажал «Начать» без кода и написал что-то — не привязывается
    ups = [
      { update_type: 'bot_started', user: { user_id: 111, name: 'Чужой' }, payload: null },
      { update_type: 'message_created', message: { sender: { user_id: 111, name: 'Чужой' }, body: { text: 'привет 12345' } } },
    ];
    expect(((await runAdmin(env.ctx, { action: 'max-link', code: s1.code }, {})) as any).linked).toBe(false);
    expect(await maxRecipient(env.db, '')).toBe('');
    // владелец открыл ссылку с кодом
    ups.push({ update_type: 'bot_started', user: { user_id: 4242, name: 'Роман' }, payload: s1.code });
    const s2: any = await runAdmin(env.ctx, { action: 'max-link', code: s1.code }, {});
    expect(s2).toMatchObject({ linked: true, name: 'Роман', sent: true });
    expect(sent.at(-1)).toMatchObject({ to: 'user:4242' });
    expect(await maxRecipient(env.db, '')).toBe('user:4242');
    expect(await maxRecipient(env.db, '-7000'), 'MAX_CHAT_ID важнее').toBe('-7000');
    expect(((await runAdmin(env.ctx, { action: 'status' }, {})) as any).max).toEqual({ bot: true, to: 'Роман (личные сообщения)' });
    // новый заказ — лично Роману
    const b = await newRecord(owner, { artist: 'ДДТ', album: 'Осень', qty: 2, price: 1500 });
    resetShopCache();
    const r = await call('POST', '/api/shop/orders', form([{ id: b.id, qty: 2 }], { comment: 'Вечером' }));
    expect(r.status).toBe(200);
    const m = sent.at(-1)!;
    expect(m.to).toBe('user:4242');
    expect(m.text).toMatch(new RegExp(`Новый заказ №${r.data.number}: бронь до .+, самовывоз, оплата в магазине`));
    expect(m.text).toMatch(/Иван, \+7 900 123-45-67, лучше писать в MAX/);
    expect(m.text).toMatch(/ДДТ — Осень × 2, 3\s000/);
    expect(m.text).toMatch(new RegExp(`https://kanavka.store/sklad/#/orders/${r.data.id}`));
    expect(m.text).not.toMatch(/доставка|оплачен/);
    // сообщение с кодом тоже подходит (если бот уже был открыт)
    expect(findByCode([{ update_type: 'message_created', message: { sender: { user_id: 5, name: 'Я' }, body: { text: 'код 654321' } } }], '654321')).toEqual({ user_id: 5, name: 'Я' });
    expect(findByCode([{ update_type: 'message_created', message: { sender: { user_id: 5 }, body: { text: '16543219' } } }], '654321')).toBeNull();
  });

  test('RS-03 без токена бота — понятная ошибка', async () => {
    const keep = env.ctx.max;
    env.ctx.max = createMax({ api: 'https://x.invalid', token: '' });
    try { await expect(runAdmin(env.ctx, { action: 'max-link' }, {})).rejects.toThrow(/MAX_BOT_TOKEN/); }
    finally { env.ctx.max = keep; }
  });
});

describe('Срок брони', () => {
  test('RS-07 срок брони пишется по-человечески', async () => {
    const { reserveText, RESERVE_HOURS } = await import('../src/shared/codes.js');
    expect(RESERVE_HOURS).toBe(24);
    expect([1, 2, 5, 21, 24, 36, 48, 72, 120].map(reserveText)).toEqual(['1 час', '2 часа', '5 часов', '21 час', '24 часа', '36 часов', '2 дня', '3 дня', '5 дней']);
  });
});

describe('Жанры Discogs', () => {
  test('RS-04 из текста карточки — только жанры Discogs, русские названия переводятся', () => {
    expect(discogsGenres('Rock, Pop')).toEqual(['Rock', 'Pop']);
    expect(discogsGenres('Folk, World, & Country, Jazz')).toEqual(['Folk, World, & Country', 'Jazz']);
    expect(discogsGenres('Рок, эстрада, Электроника')).toEqual(['Rock', 'Electronic']);
    expect(discogsGenres('Funk / Soul')).toEqual(['Funk / Soul']);
    expect(discogsGenres('')).toEqual([]);
  });
  test('RS-06 Non-Music не показываем: другие жанры релиза, иначе — «Others»', () => {
    expect(musicGenres(['Non-Music', "Children's"])).toEqual(["Children's"]);
    expect(musicGenres(['Non-Music'])).toEqual(['Others']);
    expect(musicGenres(['Rock'])).toEqual(['Rock']);
    expect(musicGenres(discogsGenres('Не музыка'))).toEqual(['Others']);
  });
});

// ---------- настоящий HTTPS: сертификат «как у Минцифры» (свой УЦ), которому Node по умолчанию не доверяет ----------
const hasOpenssl = (() => { try { execFileSync('openssl', ['version']); return true; } catch { return false; } })();
describe.skipIf(!hasOpenssl)('Клиент MAX и сертификат', () => {
  let srv: https.Server, url = '', caFile = '';
  const got: { path: string; auth: string; body: string }[] = [];
  beforeAll(async () => {
    const d = tmpDir();
    const o = (args: string[]) => execFileSync('openssl', args, { cwd: d, stdio: 'pipe' });
    o(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=Test Trusted Root CA']);
    o(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'srv.key', '-out', 'srv.csr', '-subj', '/CN=127.0.0.1']);
    fs.writeFileSync(path.join(d, 'ext.cnf'), 'subjectAltName=IP:127.0.0.1\n');
    o(['x509', '-req', '-in', 'srv.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'srv.pem', '-days', '2', '-extfile', 'ext.cnf']);
    caFile = path.join(d, 'ca.pem');
    srv = https.createServer({ key: fs.readFileSync(path.join(d, 'srv.key')), cert: fs.readFileSync(path.join(d, 'srv.pem')) }, (req, res) => {
      let body = ''; req.on('data', c => { body += c; }); req.on('end', () => {
        got.push({ path: req.url || '', auth: String(req.headers.authorization || ''), body });
        res.setHeader('content-type', 'application/json');
        if (req.headers.authorization !== 'tok') { res.statusCode = 401; res.end('{}'); return; }
        if (req.url === '/me') { res.end(JSON.stringify({ user_id: 1, name: 'Канавка', username: 'kanavka_bot' })); return; }
        if (req.url?.startsWith('/updates')) { res.end(JSON.stringify({ updates: [{ update_type: 'bot_started', user: { user_id: 9, name: 'Р' }, payload: '123456' }] })); return; }
        res.end('{"message":{}}');
      });
    });
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
    url = `https://127.0.0.1:${(srv.address() as { port: number }).port}`;
  });
  afterAll(() => { srv?.close(); });

  test('RS-05 с сертификатом из файла — работает; без него — понятная ошибка; токен в заголовке', async () => {
    const logs: string[] = [];
    const m = createMax({ api: url, token: 'tok', caFile, log: x => logs.push(x) });
    expect(await m.me()).toEqual({ username: 'kanavka_bot', name: 'Канавка' });
    expect(findByCode(await m.updates(0), '123456')).toEqual({ user_id: 9, name: 'Р' });
    expect(await m.send('Заказ', 'user:9')).toBe(true);
    const last = got.at(-1)!;
    expect(last.path).toBe('/messages?user_id=9');
    expect(last.auth).toBe('tok');
    expect(JSON.parse(last.body)).toEqual({ text: 'Заказ', notify: true });
    // без сертификата УЦ — не доверяем серверу; сообщение не ушло, причина — в журнале
    const n = createMax({ api: url, token: 'tok', log: x => logs.push(x) });
    expect(await n.send('Заказ', 'user:9')).toBe(false);
    expect(logs.at(-1)).toMatch(/сертификат Минцифры/);
    await expect(n.me()).rejects.toThrow();
    // неверный токен
    expect(await createMax({ api: url, token: 'bad', caFile, log: x => logs.push(x) }).send('x', '1')).toBe(false);
    expect(logs.at(-1)).toMatch(/отклонил токен/);
  });
});
