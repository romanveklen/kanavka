// «Мелодия» без учёта в чеке и роль «Продавец» (cashier): только каталог и продажа.
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { makeEnv, addUser, Client, newRecord, journalMismatches, dbRecord, movementsOf, today, type Env } from './helpers.js';
import { checkData } from '../src/server/domain/check.js';
import { UNTRACKED_ID } from '../src/shared/codes.js';

let env: Env, owner: Client, kassa: Client;
beforeAll(async () => {
  env = await makeEnv({ db: 'occ' });
  await addUser(env, 'roman', { role: 'owner' });
  await addUser(env, 'katya', { role: 'cashier' });
  owner = new Client(env); await owner.login('roman');
  kassa = new Client(env); await kassa.login('katya');
});
afterAll(async () => { await env.close(); });

describe('Мелодия без учёта', () => {
  test('MEL-01 строки с разными ценами в одном чеке, остаток не ведётся, выручка считается, в каталоге её нет', async () => {
    const a = await newRecord(owner, { artist: 'Кино', album: 'Звезда', qty: 1, price: 2000 });
    const r = await owner.post('/api/moves', { kind: 'sale', source: 'shop', items: [
      { id: a.id, count: 1 }, { id: UNTRACKED_ID, count: 1, price: 300 }, { id: UNTRACKED_ID, count: 2, price: 500 }, { id: UNTRACKED_ID, count: 1, price: 300 },
    ] });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ copies: 5, sum: 2000 + 300 * 2 + 500 * 2 });
    const mel = await dbRecord(env.db, UNTRACKED_ID);
    expect(mel).toMatchObject({ qty: 0, archived: true, artist: 'Мелодия' });
    expect((await movementsOf(env.db, UNTRACKED_ID)).map(m => [m.delta, m.price, m.qty_after]).sort()).toEqual([[-2, 300, 0], [-2, 500, 0]]);
    const rc = (await owner.get('/api/receipts/' + r.data.receipt)).data;
    expect(rc.total.sum).toBe(3600);
    const s = (await owner.get(`/api/sales?from=${today()}&to=${today()}`)).data;
    expect(s.total.sum).toBeGreaterThanOrEqual(3600);
    // в каталоге телефона, поиске и выгрузке служебной карточки нет
    const sync = (await owner.get('/api/catalog?since=0')).data;
    expect(sync.records.some((x: any) => x.id === UNTRACKED_ID)).toBe(false);
    expect((await owner.get('/api/catalog?since=1')).data.records.some((x: any) => x.id === UNTRACKED_ID)).toBe(false);
    expect((await owner.get('/api/scan/' + UNTRACKED_ID)).data.kind).toBe('none');
    // повторная продажа: та же служебная карточка, без цены — отказ, приход и списание — отказ
    expect((await owner.post('/api/moves', { kind: 'sale', items: [{ id: UNTRACKED_ID, count: 1, price: 400 }] })).status).toBe(200);
    expect((await owner.post('/api/moves', { kind: 'sale', items: [{ id: UNTRACKED_ID, count: 1 }] })).status).toBe(400);
    expect((await owner.post('/api/moves', { kind: 'receipt', items: [{ id: UNTRACKED_ID, count: 1 }] })).status).toBe(400);
    expect((await owner.post(`/api/records/${UNTRACKED_ID}/move`, { kind: 'writeoff', count: 1 })).status).toBe(400);
    // отмена чека и возврат по строке работают, остаток так и остаётся 0
    expect((await owner.post(`/api/receipts/${r.data.receipt}/undo`)).status).toBe(200);
    expect((await dbRecord(env.db, UNTRACKED_ID)).qty).toBe(0);
    expect((await checkData(env.db, 'Asia/Tomsk')).problems).toEqual([]);
    expect(await journalMismatches(env.db)).toEqual([]);
  });
});

describe('Роль «Продавец»', () => {
  test('CA-01 видит каталог, карточку, сканер и продаёт; Мелодия тоже', async () => {
    const a = await newRecord(owner, { artist: 'Аквариум', album: 'Радио Африка', qty: 2, price: 1500, barcodes: '4600317000017' });
    expect((await kassa.get('/api/me')).data).toMatchObject({ role: 'cashier', role_name: 'Продавец' });
    expect((await kassa.get('/api/catalog?since=0')).status).toBe(200);
    expect((await kassa.get('/api/records/' + a.id)).status).toBe(200);
    expect((await kassa.get('/api/scan/' + a.id)).data.kind).toBe('record');
    const r = await kassa.post('/api/moves', { kind: 'sale', items: [{ id: a.id, count: 1 }, { id: UNTRACKED_ID, count: 1, price: 250 }] });
    expect(r.status).toBe(200);
    expect((await kassa.get('/api/receipts/' + r.data.receipt)).status).toBe(200);
    expect((await kassa.post(`/api/records/${a.id}/move`, { kind: 'sale', price: 1500 })).status).toBe(200);
    expect((await dbRecord(env.db, a.id)).qty).toBe(0);
    // неизвестный штрихкод: без похода в Discogs, новые карточки заводит сотрудник
    expect((await kassa.get('/api/scan/5099999999999')).data.kind).toBe('none');
  });

  test('CA-02 без прихода, списаний, возвратов, отмен, правок, ревизий, отчётов и сотрудников', async () => {
    const a = await newRecord(owner, { artist: 'ДДТ', album: 'Актриса Весна', qty: 3, price: 900 });
    const sale = (await kassa.post('/api/moves', { kind: 'sale', items: [{ id: a.id, count: 1 }] })).data;
    const mv = (await movementsOf(env.db, a.id)).find(m => m.kind === 'sale')!;
    const denied: [string, string, unknown?][] = [
      ['POST', '/api/moves', { kind: 'receipt', items: [{ id: a.id, count: 1 }] }],
      ['POST', '/api/moves', { kind: 'writeoff', items: [{ id: a.id, count: 1 }] }],
      ['POST', `/api/records/${a.id}/move`, { kind: 'receipt', count: 1 }],
      ['POST', `/api/records/${a.id}/move`, { kind: 'return', count: 1, price: 900 }],
      ['POST', `/api/records/${a.id}/move`, { kind: 'adjust', setQty: 10 }],
      ['POST', `/api/receipts/${sale.receipt}/undo`, {}],
      ['POST', `/api/movements/${mv.id}/undo`, {}],
      ['PATCH', `/api/records/${a.id}`, { price: 1 }],
      ['POST', '/api/records', { artist: 'X', album: 'Y', price: 1, condition: 'VG/VG' }],
      ['POST', `/api/records/${a.id}/archive`, {}],
      ['POST', '/api/boxes', { box: 'Новый' }],
      ['POST', '/api/stocktakes', {}],
      ['GET', '/api/stocktakes'],
      ['GET', `/api/sales?from=${today()}&to=${today()}`],
      ['GET', '/api/movements'],
      ['GET', '/api/stats'],
      ['GET', '/api/export.xlsx'],
      ['GET', '/api/users'],
      ['POST', '/api/labels', { ids: [a.id] }],
      ['GET', '/api/discogs/search?artist=a'],
      ['POST', '/api/transfer', { ids: [a.id] }],
      ['GET', '/api/shop-settings'],
    ];
    for (const [m, p, b] of denied) {
      const r = await kassa.req(m, p, b);
      expect(r.status, `${m} ${p}`).toBe(403);
    }
    expect((await dbRecord(env.db, a.id))).toMatchObject({ qty: 2, price: 900 });
    // свой пароль и выход — можно
    expect((await kassa.post('/api/me/password', { old: 'x', password: 'short' })).status).not.toBe(403);
  });

  test('CA-03 владелец назначает и снимает роль продавца', async () => {
    await addUser(env, 'oleg', { role: 'seller' });
    expect((await owner.post('/api/users/oleg', { role: 'cashier' })).status).toBe(200);
    const list = (await owner.get('/api/users')).data;
    expect(list.find((u: any) => u.login === 'oleg')).toMatchObject({ role: 'cashier', role_name: 'Продавец' });
    expect(list.find((u: any) => u.login === 'roman').role_name).toBe('Владелец');
    expect((await owner.post('/api/users', { login: 'nina', name: 'Нина', password: '12345678', role: 'cashier' })).status).toBe(200);
    expect((await owner.post('/api/users/oleg', { role: 'seller' })).status).toBe(200);
    expect((await owner.get('/api/users')).data.find((u: any) => u.login === 'oleg').role_name).toBe('Сотрудник');
  });
});
