// Целостность при одновременной работе. База в памяти работает «как YDB»: транзакции идут одновременно,
// при фиксации проверяется, не изменил ли кто-то прочитанное, и транзакция повторяется.
// Так проверяются гонки, которые на SQLite не видны (там всё строго по очереди).
import { test, expect, beforeAll, afterAll } from 'vitest';
import ExcelJS from 'exceljs';
import { makeEnv, addUser, Client, journalMismatches, dbRecord, newRecord, movementsOf, type Env } from './helpers.js';
import type { MemoryOptions } from '../src/server/db/memory.js';

let env: Env, c: Client, m: Client;
const hooks = () => (env.db as unknown as { opts: MemoryOptions }).opts;
beforeAll(async () => {
  env = await makeEnv({ db: 'occ' });
  await addUser(env, 'roman', { role: 'owner' }); await addUser(env, 'masha');
  c = new Client(env); await c.login('roman');
  m = new Client(env); await m.login('masha');
});
afterAll(() => env.close());

/** Один раз выполнить fn перед фиксацией транзакции, которая пишет в эти таблицы. */
function onceBeforeCommit(tables: string[], fn: () => Promise<void>) {
  let done = false;
  hooks().beforeCommit = async info => {
    if (done || !tables.every(t => info.tables.includes(t))) return;
    done = true;
    await fn();
  };
  return () => { hooks().beforeCommit = undefined; return done; };
}

test('I-01 параллельные продажи одной позиции: продаётся ровно остаток', async () => {
  const r = await newRecord(c, { artist: 'Parallel', qty: 3, price: 500 });
  const res = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? c : m).post(`/api/records/${r.id}/move`, { kind: 'sale' })));
  expect(res.filter(x => x.status === 200).length).toBe(3);
  expect(res.filter(x => x.status === 409).length).toBe(17);
  expect((await dbRecord(env.db, r.id)).qty).toBe(0);
  expect(env.db.stats.retries, 'конфликты действительно были и разрешились повтором').toBeGreaterThan(0);
  expect(await journalMismatches(env.db)).toEqual([]);
});

test('I-02 параллельные чеки из накопителя: всё или ничего', async () => {
  const a = await newRecord(c, { artist: 'BasketA', qty: 5, price: 100 });
  const b = await newRecord(c, { artist: 'BasketB', qty: 5, price: 100 });
  const res = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? c : m).post('/api/moves', { kind: 'sale', items: [{ id: a.id }, { id: b.id }] })));
  expect(res.filter(x => x.status === 200).length).toBe(5);
  expect((await dbRecord(env.db, a.id)).qty).toBe(0);
  expect((await dbRecord(env.db, b.id)).qty).toBe(0);
  expect(await journalMismatches(env.db)).toEqual([]);
});

test('I-03 двойной скан в ревизии: второй экземпляр, предупреждение, скан можно убрать', async () => {
  const r = await newRecord(c, { artist: 'Twice', qty: 1, box: 'T' });
  const st = (await c.post('/api/stocktakes', { box: 'T' })).data;
  const s1 = (await c.post(`/api/stocktakes/${st.id}/scan`, { code: r.id })).data;
  const s2 = (await c.post(`/api/stocktakes/${st.id}/scan`, { code: r.id })).data;
  expect(s1.warnings).toEqual([]);
  expect(s2.count).toBe(2);
  expect(s2.warnings.join()).toMatch(/Отсканировано 2, по базе 1/);
  expect((await c.get(`/api/stocktakes/${st.id}/report`)).data.surplus.length).toBe(1);
  await c.del(`/api/stocktakes/${st.id}/scans/${s2.scanId}`);
  const rep = (await c.get(`/api/stocktakes/${st.id}/report`)).data;
  expect(rep.surplus.length).toBe(0); expect(rep.ok).toBe(1);
  await c.post(`/api/stocktakes/${st.id}/cancel`);
});

test('I-04 ревизия с двух телефонов одновременно: все сканы учтены, остатки верные', async () => {
  const recs: any[] = [];
  for (let i = 0; i < 6; i++) recs.push(await newRecord(c, { artist: 'Box' + i, qty: 5, box: 'R' }));
  const st = (await c.post('/api/stocktakes', { box: 'R' })).data;
  const jobs: (() => Promise<any>)[] = [];
  for (let k = 0; k < 4; k++) for (let i = 0; i < 3; i++) jobs.push(() => c.post(`/api/stocktakes/${st.id}/scan`, { code: recs[i].id }));
  for (let k = 0; k < 3; k++) for (let i = 3; i < 6; i++) jobs.push(() => m.post(`/api/stocktakes/${st.id}/scan`, { code: recs[i].id }));
  const res = await Promise.all(jobs.map(f => f()));
  expect(res.every(x => x.status === 200)).toBe(true);
  expect(new Set(res.map(x => x.data.scanId)).size, 'номера сканов не совпадают').toBe(21);
  expect((await c.get(`/api/stocktakes/${st.id}`)).data.total).toBe(21);
  const rep = (await c.get(`/api/stocktakes/${st.id}/report`)).data;
  expect(rep.missing.length).toBe(6);
  expect((await c.post(`/api/stocktakes/${st.id}/apply`, {})).status).toBe(200);
  for (let i = 0; i < 6; i++) expect((await dbRecord(env.db, recs[i].id)).qty).toBe(i < 3 ? 4 : 3);
  expect(await journalMismatches(env.db)).toEqual([]);
});

test('I-05 сбой при фиксации транзакции: ничего не записано', async () => {
  const a = await newRecord(c, { artist: 'TxA', qty: 2, price: 100 });
  const b = await newRecord(c, { artist: 'TxB', qty: 2, price: 100 });
  const off = onceBeforeCommit(['k2_movements'], async () => { throw new Error('14 UNAVAILABLE: обрыв связи с базой'); });
  const r = await c.post('/api/moves', { kind: 'sale', items: [{ id: a.id }, { id: b.id }] });
  expect(off()).toBe(true);
  expect(r.status).toBe(503);
  expect((await dbRecord(env.db, a.id)).qty).toBe(2);
  expect((await movementsOf(env.db, a.id)).length).toBe(1);
  expect(await journalMismatches(env.db)).toEqual([]);
});

test('I-06 сбой посреди применения ревизии: остатки и журнал не расходятся, ревизия открыта', async () => {
  const r = await newRecord(c, { artist: 'Bulk', qty: 3, box: 'B6' });
  const st = (await c.post('/api/stocktakes', { box: 'B6' })).data;
  await c.post(`/api/stocktakes/${st.id}/scan`, { code: r.id });
  const off = onceBeforeCommit(['k2_stocktakes', 'k2_movements'], async () => { throw new Error('14 UNAVAILABLE: обрыв связи с базой'); });
  const res = await c.post(`/api/stocktakes/${st.id}/apply`, {});
  expect(off()).toBe(true);
  expect(res.status).toBe(503);
  expect((await c.get(`/api/stocktakes/${st.id}`)).data.status).toBe('open');
  expect((await dbRecord(env.db, r.id)).qty).toBe(3);
  expect(await journalMismatches(env.db)).toEqual([]);
  expect((await c.post(`/api/stocktakes/${st.id}/apply`, {})).status, 'повтор проходит').toBe(200);
  expect((await dbRecord(env.db, r.id)).qty).toBe(1);
});

test('I-07 продажа во время применения ревизии не теряется', async () => {
  const r = await newRecord(c, { artist: 'RaceStock', qty: 3, box: 'B7', price: 100 });
  const st = (await c.post('/api/stocktakes', { box: 'B7' })).data;
  await c.post(`/api/stocktakes/${st.id}/scan`, { code: r.id });
  await c.post(`/api/stocktakes/${st.id}/scan`, { code: r.id });
  // нашли 2 из 3. Пока считается и записывается итог ревизии, продавец продаёт один из найденных.
  const off = onceBeforeCommit(['k2_stocktakes', 'k2_movements'], async () => {
    expect((await m.post(`/api/records/${r.id}/move`, { kind: 'sale' })).status).toBe(200);
  });
  const res = await c.post(`/api/stocktakes/${st.id}/apply`, {});
  expect(off()).toBe(true);
  expect(res.status).toBe(200);
  expect((await dbRecord(env.db, r.id)).qty, 'найдено 2, потом продана 1 — должна остаться 1').toBe(1);
  expect(await journalMismatches(env.db)).toEqual([]);
});

test('I-08 правка карточки не затирает остаток, изменённый параллельной продажей', async () => {
  const r = await newRecord(c, { artist: 'RaceEdit', qty: 2, price: 100 });
  const off = onceBeforeCommit(['k2_records'], async () => {
    expect((await m.post(`/api/records/${r.id}/move`, { kind: 'sale' })).status).toBe(200);
  });
  const res = await c.patch(`/api/records/${r.id}`, { price: 150 });
  expect(off()).toBe(true);
  expect(res.status).toBe(200);
  const rec = await dbRecord(env.db, r.id);
  expect(rec.qty).toBe(1); expect(rec.price).toBe(150);
  expect(await journalMismatches(env.db)).toEqual([]);
});

test('I-09 повтор того же запроса продажи не создаёт вторую продажу', async () => {
  const r = await newRecord(c, { artist: 'Retry', qty: 5, price: 100 });
  const h = { 'idempotency-key': 'phone-1-op-42' };
  const body = { kind: 'sale', items: [{ id: r.id }] };
  const [x, y] = await Promise.all([c.post('/api/moves', body, h), c.post('/api/moves', body, h)]);
  await c.post('/api/moves', body, h);   // телефон не получил ответ и повторил запрос ещё раз
  expect(x.status).toBe(200); expect(y.status).toBe(200);
  expect(y.data.receipt).toBe(x.data.receipt);
  expect((await dbRecord(env.db, r.id)).qty).toBe(4);
});

test('I-10 отмена после применённой ревизии запрещена', async () => {
  const r = await newRecord(c, { artist: 'UndoAfterStock', qty: 1, box: 'B10', price: 100 });
  await c.post(`/api/records/${r.id}/move`, { kind: 'receipt' });
  const mid = (await c.get(`/api/records/${r.id}`)).data.movements[0].id;
  const st = (await c.post('/api/stocktakes', { box: 'B10' })).data;
  await c.post(`/api/stocktakes/${st.id}/scan`, { code: r.id });
  await c.post(`/api/stocktakes/${st.id}/scan`, { code: r.id });
  await c.post(`/api/stocktakes/${st.id}/apply`, {});
  const u = await c.del('/api/movements/' + mid);
  expect(u.status).toBe(400);
  expect(u.data.error).toMatch(/ревизия/);
});

test('I-11 два одновременных возврата по одной продаже не превышают проданное', async () => {
  const r = await newRecord(c, { artist: 'DoubleReturn', qty: 1, price: 100 });
  await c.post(`/api/records/${r.id}/move`, { kind: 'sale' });
  const res = await Promise.all([c, m].map(x => x.post(`/api/records/${r.id}/move`, { kind: 'return' })));
  expect(res.filter(x => x.status === 200).length).toBe(1);
  expect((await dbRecord(env.db, r.id)).qty).toBe(1);
  expect(await journalMismatches(env.db)).toEqual([]);
});

test('I-12 импорт во время продажи не возвращает проданное', async () => {
  const r = await newRecord(c, { artist: 'RaceImport', album: 'A', qty: 2, price: 100 });
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('БД');
  ws.addRow(['ID', 'Исполнитель', 'Альбом', 'Цена']); ws.addRow([r.id, 'RaceImport', 'A', 200]);
  const buf = Buffer.from(await wb.xlsx.writeBuffer() as ArrayBuffer);
  const off = onceBeforeCommit(['k2_records', 'k2_ops'], async () => {
    expect((await m.post(`/api/records/${r.id}/move`, { kind: 'sale' })).status).toBe(200);
  });
  const fd = new FormData(); fd.append('file', new Blob([buf]), 'p.xlsx'); fd.append('setQty', '0');
  const res = await c.req('POST', '/api/import/apply', fd);
  expect(off()).toBe(true);
  expect(res.status).toBe(200);
  const rec = await dbRecord(env.db, r.id);
  expect(rec.qty, 'импорт цен перезаписал строку старым остатком').toBe(1);
  expect(rec.price).toBe(200);
  expect(await journalMismatches(env.db)).toEqual([]);
});

test('I-13 два телефона создают пластинки одновременно — коды не совпадают', async () => {
  const res = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? c : m).post('/api/records', { artist: 'Same time ' + i, qty: 1, price: 1, album: 'A', condition: 'VG/VG' })));
  expect(res.every(x => x.status === 200)).toBe(true);
  expect(new Set(res.map(x => x.data.id)).size).toBe(8);
  expect(await journalMismatches(env.db)).toEqual([]);
});
