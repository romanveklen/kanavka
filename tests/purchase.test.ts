// Цена закупки (не видна продавцу и покупателям, снимок в продаже → прибыль), скидка на чек в %, кассета без учёта.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import ExcelJS from 'exceljs';
import { makeEnv, addUser, Client, newRecord, journalMismatches, dbRecord, movementsOf, today, type Env } from './helpers.js';
import { createShopApp } from '../src/server/http/shop.js';
import { resetShopCache } from '../src/server/domain/shop.js';
import { CASSETTE_ID, UNTRACKED_ID, discounted } from '../src/shared/codes.js';

let env: Env, owner: Client, staff: Client, kassa: Client;
beforeAll(async () => {
  env = await makeEnv({ db: 'occ' });
  await addUser(env, 'roman', { role: 'owner' });
  await addUser(env, 'lena', { role: 'seller' });
  await addUser(env, 'katya', { role: 'cashier' });
  owner = new Client(env); await owner.login('roman');
  staff = new Client(env); await staff.login('lena');
  kassa = new Client(env); await kassa.login('katya');
});
afterAll(async () => { await env.close(); });
const sales = async (c = owner) => (await c.get(`/api/sales?from=${today()}&to=${today()}`)).data;
const hasCost = (x: unknown) => /"cost"/.test(JSON.stringify(x));

describe('Цена закупки', () => {
  test('PC-01 вносится и правится; видят владелец и сотрудник; продавцу и витрине не отдаётся', async () => {
    const a = await newRecord(owner, { artist: 'Кино', album: 'Звезда', qty: 2, price: 2000, cost: 800 });
    expect(a.cost).toBe(800);
    expect((await staff.get('/api/records/' + a.id)).data.cost).toBe(800);
    expect((await owner.patch('/api/records/' + a.id, { cost: '900' })).data.cost).toBe(900);
    expect((await owner.patch('/api/records/' + a.id, { cost: 'дорого' })).status).toBe(400);
    expect((await owner.patch('/api/records/' + a.id, { cost: -5 })).status).toBe(400);
    // продавец: ни в карточке, ни в каталоге, ни в поиске, ни в чеке
    const k1 = await kassa.get('/api/records/' + a.id);
    expect(k1.status).toBe(200);
    expect(k1.data.price).toBe(2000);
    expect(hasCost(k1.data)).toBe(false);
    expect(hasCost((await kassa.get('/api/catalog?since=0')).data)).toBe(false);
    expect(hasCost((await kassa.get('/api/scan/' + a.id)).data)).toBe(false);
    const sold = await kassa.post('/api/moves', { kind: 'sale', items: [{ id: a.id, count: 1 }] });
    expect(sold.status).toBe(200);
    expect(hasCost((await kassa.get('/api/receipts/' + sold.data.receipt)).data)).toBe(false);
    expect(hasCost((await owner.get('/api/receipts/' + sold.data.receipt)).data)).toBe(true);
    // витрина
    const shop = createShopApp({ ctx: async () => env.ctx });
    resetShopCache();
    const cat = await (await shop.fetch(new Request('https://shop.test/api/shop/catalog'))).json();
    expect(cat.records.some((x: any) => x.id === a.id)).toBe(true);
    expect(hasCost(cat)).toBe(false);
    expect(hasCost(await (await shop.fetch(new Request('https://shop.test/api/shop/r/' + a.id))).json())).toBe(false);
  });

  test('PC-02 прибыль по закупке на момент продажи: смена закупки потом не меняет отчёт; возврат — по той же закупке', async () => {
    const b = await newRecord(owner, { artist: 'ДДТ', album: 'Осень', qty: 3, price: 1500, cost: 500 });
    const before = (await sales()).total;
    const s1 = await owner.post('/api/moves', { kind: 'sale', items: [{ id: b.id, count: 2 }] });
    await owner.patch('/api/records/' + b.id, { cost: 1000 });
    let t = (await sales()).total;
    expect(t.profit - before.profit).toBe(2 * (1500 - 500));
    expect(t.cost - before.cost).toBe(2 * 500);
    // возврат одной — закупка как в продаже (500), а не новая (1000)
    const ret = await owner.post(`/api/records/${b.id}/move`, { kind: 'return', receipt: s1.data.receipt, count: 1 });
    expect(ret.status).toBe(200);
    t = (await sales()).total;
    expect(t.profit - before.profit).toBe(1500 - 500);
    expect((await movementsOf(env.db, b.id)).filter(m => m.kind === 'sale' || m.kind === 'return').map(m => m.cost)).toEqual([500, 500]);
    // новая продажа — уже по новой закупке
    await owner.post('/api/moves', { kind: 'sale', items: [{ id: b.id, count: 1 }] });
    t = (await sales()).total;
    expect(t.profit - before.profit).toBe((1500 - 500) + (1500 - 1000));
    expect(await journalMismatches(env.db)).toEqual([]);
  });

  test('PC-03 без закупки — в прибыль не входит; «Мелодия» и кассеты — тоже', async () => {
    const before = (await sales()).total;
    const c = await newRecord(owner, { artist: 'Без закупки', album: 'X', qty: 1, price: 700 });
    await owner.post('/api/moves', { kind: 'sale', items: [{ id: c.id, count: 1 }, { id: UNTRACKED_ID, count: 1, price: 200 }, { id: CASSETTE_ID, count: 2, price: 150 }] });
    const t = (await sales()).total;
    expect(t.profit).toBe(before.profit);
    expect(t.no_cost - before.no_cost).toBe(4);
    expect(t.sum - before.sum).toBe(700 + 200 + 300);
  });

  test('PC-04 Excel: закупка в выгрузке каталога и в отчёте продаж; импорт читает столбец «Закупка»', async () => {
    const x = await owner.get('/api/export.xlsx');
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(x.data);
    const head = (wb.getWorksheet('Пластинки')!.getRow(1).values as unknown[]).map(String);
    expect(head).toContain('Закупка');
    const sx = await owner.get(`/api/sales.xlsx?from=${today()}&to=${today()}`);
    const sw = new ExcelJS.Workbook(); await sw.xlsx.load(sx.data);
    expect((sw.getWorksheet('Продажи')!.getRow(1).values as unknown[]).map(String)).toEqual(expect.arrayContaining(['Закупка', 'Прибыль']));
    const itogi: string[] = []; sw.getWorksheet('Итоги')!.eachRow(r => itogi.push(String(r.getCell(1).value)));
    expect(itogi).toEqual(expect.arrayContaining(['Прибыль', 'Закупка проданного']));
    // импорт
    const iw = new ExcelJS.Workbook();
    const ws = iw.addWorksheet('БД');
    ws.addRow(['ID', 'Исполнитель', 'Альбом', 'Состояние', 'Кол-во', 'Цена', 'Цена закупки', 'Ящик']);
    ws.addRow(['KN009001', 'Аквариум', 'Табу', 'VG', 1, 1500, 600, '1']);
    ws.addRow(['KN009002', 'Аквариум', 'Радио Африка', 'VG', 1, 1500, 'много', '1']);
    const buf = Buffer.from(await iw.xlsx.writeBuffer() as ArrayBuffer);
    const fd = new FormData(); fd.append('file', new Blob([buf]), 'db.xlsx'); fd.append('setQty', '0');
    const fd0 = new FormData(); fd0.append('file', new Blob([buf]), 'db.xlsx');
    const pv = await owner.req('POST', '/api/import/preview', fd0);
    expect(pv.status).toBe(200);
    expect(JSON.stringify(pv.data.warnings)).toMatch(/закупка «много»/);
    expect((await owner.req('POST', '/api/import/apply', fd)).status).toBe(200);
    expect((await dbRecord(env.db, 'KN009001'))!.cost).toBe(600);
    expect((await dbRecord(env.db, 'KN009002'))!.cost).toBe(null);
  });
});

describe('Скидка на чек', () => {
  test('DS-01 скидка в % на все строки, округление до рубля; в чеке — процент и цена до скидки; возврат — по цене со скидкой', async () => {
    const a = await newRecord(owner, { artist: 'Скидка', album: 'A', qty: 2, price: 1999, cost: 1000 });
    const b = await newRecord(owner, { artist: 'Скидка', album: 'B', qty: 1, price: 1000 });
    const before = (await sales()).total;
    const r = await kassa.post('/api/moves', { kind: 'sale', discount: 15, items: [{ id: a.id, count: 2 }, { id: b.id, count: 1 }, { id: CASSETTE_ID, count: 1, price: 333 }] });
    expect(r.status).toBe(200);
    const exp = 2 * discounted(1999, 15) + discounted(1000, 15) + discounted(333, 15);
    expect(discounted(1999, 15)).toBe(1699);
    expect(r.data).toMatchObject({ sum: exp, discount: 15, before: 2 * 1999 + 1000 + 333 });
    const rc = (await owner.get('/api/receipts/' + r.data.receipt)).data;
    expect(rc.discount).toBe(15);
    expect(rc.total.sum).toBe(exp);
    const la = rc.items.find((x: any) => x.id === a.id);
    expect(la).toMatchObject({ price: 1699, full: 1999, sum: 3398 });
    // выручка — со скидкой; прибыль — от цены со скидкой
    const t = (await sales()).total;
    expect(t.sum - before.sum).toBe(exp);
    expect(t.profit - before.profit).toBe(2 * (1699 - 1000));
    // возврат по умолчанию — по цене со скидкой
    const ret = await owner.post(`/api/records/${a.id}/move`, { kind: 'return', receipt: r.data.receipt, count: 1 });
    expect(ret.status).toBe(200);
    expect((await movementsOf(env.db, a.id)).find(m => m.kind === 'return')!.price).toBe(1699);
    expect(await journalMismatches(env.db)).toEqual([]);
  });

  test('DS-02 неверная скидка — ошибка; 0 и пусто — без скидки; при списании скидка не применяется', async () => {
    const a = await newRecord(owner, { artist: 'Скидка', album: 'C', qty: 5, price: 1000 });
    for (const d of [100, -5, 'abc', 12.5]) expect((await owner.post('/api/moves', { kind: 'sale', discount: d, items: [{ id: a.id, count: 1 }] })).status, String(d)).toBe(400);
    expect((await owner.post('/api/moves', { kind: 'sale', discount: 0, items: [{ id: a.id, count: 1 }] })).data.sum).toBe(1000);
    expect((await owner.post('/api/moves', { kind: 'sale', discount: '', items: [{ id: a.id, count: 1 }] })).data.sum).toBe(1000);
    expect((await owner.post('/api/moves', { kind: 'sale', discount: '10%', items: [{ id: a.id, count: 1 }] })).data.sum).toBe(900);
    const w = await owner.post('/api/moves', { kind: 'writeoff', discount: 50, items: [{ id: a.id, count: 1 }], note: 'брак' });
    expect(w.status).toBe(200);
    expect((await dbRecord(env.db, a.id))!.qty).toBe(1);
  });
});

describe('Кассета без учёта', () => {
  test('CS-01 в чеке «Кассета», остаток не ведётся, в каталоге нет; списать нельзя; продавец может продать', async () => {
    const r = await kassa.post('/api/moves', { kind: 'sale', items: [{ id: CASSETTE_ID, count: 1, price: 250 }, { id: CASSETTE_ID, count: 1, price: 250 }, { id: CASSETTE_ID, count: 1, price: 400 }] });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ copies: 3, sum: 900 });
    expect(await dbRecord(env.db, CASSETTE_ID)).toMatchObject({ qty: 0, archived: true, artist: 'Кассета' });
    const rc = (await owner.get('/api/receipts/' + r.data.receipt)).data;
    expect(rc.items.map((x: any) => x.artist)).toEqual(['Кассета', 'Кассета']);
    expect((await owner.get('/api/catalog?since=0')).data.records.some((x: any) => x.id === CASSETTE_ID)).toBe(false);
    const w = await owner.post('/api/moves', { kind: 'writeoff', items: [{ id: CASSETTE_ID, count: 1, price: 1 }], note: 'x' });
    expect(w.status).toBe(400);
    expect(w.data.error).toMatch(/Кассета без учёта/);
    expect((await owner.post('/api/moves', { kind: 'sale', items: [{ id: CASSETTE_ID, count: 1 }] })).data.error).toMatch(/Укажите цену: Кассета/);
    // «Мелодия» и кассета в одном чеке — разные строки
    const both = await owner.post('/api/moves', { kind: 'sale', items: [{ id: CASSETTE_ID, count: 1, price: 300 }, { id: UNTRACKED_ID, count: 1, price: 300 }] });
    const rb = (await owner.get('/api/receipts/' + both.data.receipt)).data;
    expect(rb.items.map((x: any) => x.artist).sort()).toEqual(['Кассета', 'Мелодия']);
    expect(await journalMismatches(env.db)).toEqual([]);
  });
});
