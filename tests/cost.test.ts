// Стоимость: сколько строк читает и пишет каждое действие (для оценки расходов YDB serverless).
// Данные: 600 пластинок, 3000 строк журнала, ревизия с 500 сканами.
// Оценка в «единицах запроса» (RU): чтение — 1 RU за строку (не меньше 1 за запрос), запись — 2 RU за строку
// плюс 2 RU за строку вторичного индекса. Цена: 24,64 ₽ за 1 млн RU, первые 1 млн RU в месяц бесплатно.
import { test, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { makeEnv, addUser, Client, ROOT, today, type Env } from './helpers.js';

let env: Env, c: Client, st: any;
const table: { action: string; queries: number; rowsRead: number; rowsWritten: number; tx: number; ru: number; ms: number }[] = [];
const id = (i: number) => 'KN' + String(i).padStart(6, '0');

beforeAll(async () => {
  env = await makeEnv({ db: 'memory' });
  await addUser(env, 'roman', { role: 'owner' });
  c = new Client(env); await c.login('roman');
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('БД');
  ws.addRow(['ID', 'Исполнитель', 'Альбом', 'Год', 'Жанр', 'Страна', 'Состояние', 'Кол-во', 'Цена', 'Ящик']);
  for (let i = 1; i <= 600; i++) ws.addRow([id(i), 'Artist ' + i, 'Album ' + i, 1970 + (i % 50), 'Rock', 'RU', 'VG+', 1, 1000 + i, String(i % 20)]);
  const fd = new FormData(); fd.append('file', new Blob([Buffer.from(await wb.xlsx.writeBuffer() as ArrayBuffer)]), 'db.xlsx'); fd.append('setQty', '0');
  expect((await c.req('POST', '/api/import/apply', fd)).data.added).toBe(600);
  for (let k = 0; k < 4; k++) for (let i = 1; i <= 600; i++) await c.post(`/api/records/${id(i)}/move`, { kind: 'receipt' });
  st = (await c.post('/api/stocktakes', {})).data;
  for (let i = 0; i < 500; i++) await c.post(`/api/stocktakes/${st.id}/scan`, { code: id((i % 600) + 1), box: '1' });
});
afterAll(async () => {
  fs.mkdirSync(path.join(ROOT, 'tests/out'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'tests/out/cost.json'), JSON.stringify(table, null, 2));
  await env.close();
});

const INDEXED = 1; // строки записей и журнала пишут ещё и вторичный индекс
async function measure(action: string, fn: () => Promise<unknown>) {
  const s0 = { ...env.db.stats };
  const t0 = performance.now();
  await fn();
  const ms = Math.round(performance.now() - t0);
  const d = { queries: env.db.stats.queries - s0.queries, rowsRead: env.db.stats.rowsRead - s0.rowsRead, rowsWritten: env.db.stats.rowsWritten - s0.rowsWritten, tx: env.db.stats.txs - s0.txs };
  const ru = Math.max(d.queries, d.rowsRead) + d.rowsWritten * 2 * (1 + INDEXED);
  const row = { action, ...d, ru, ms };
  table.push(row);
  console.log(`${action}: запросов ${d.queries}, прочитано строк ${d.rowsRead}, записано ${d.rowsWritten}, транзакций ${d.tx}, ≈${ru} RU`);
  return row;
}

test('C-01 каталог на телефоне, карточка, «Ещё»', async () => {
  const full = await measure('Каталог: первая загрузка в телефон (один раз)', () => c.get('/api/catalog?since=0'));
  expect(full.rowsRead).toBeGreaterThanOrEqual(600);
  env.clock.advance(10 * 60e3);          // данные сида записаны только что; синхронизация повторяет последние 2 минуты
  const t = env.clock.now();
  await c.patch(`/api/records/${id(5)}`, { notes: 'x' });
  const inc = await measure('Каталог: обновление после чужой правки', () => c.get('/api/catalog?since=' + t));
  expect(inc.rowsRead, 'читаются только изменённые карточки').toBeLessThanOrEqual(10);
  const card = await measure('Карточка пластинки', () => c.get(`/api/records/${id(1)}`));
  expect(card.rowsRead).toBeLessThanOrEqual(12);
  const more = await measure('Экран «Ещё» (продажи по дням)', () => c.get('/api/stats?catalog=0'));
  expect(more.rowsRead).toBeLessThanOrEqual(31);
});

test('C-02 продажа и чек из накопителя: одна транзакция', async () => {
  const one = await measure('Продажа одной пластинки', () => c.post(`/api/records/${id(2)}/move`, { kind: 'sale' }));
  const five = await measure('Чек из накопителя на 5 пластинок', () => c.post('/api/moves', { kind: 'sale', items: [3, 4, 5, 6, 7].map(i => ({ id: id(i) })) }));
  expect(one.tx).toBe(1); expect(five.tx).toBe(1);
  expect(one.rowsRead).toBeLessThanOrEqual(6);
  const sess = await measure('Проверка входа (каждый запрос)', () => c.get('/api/me'));
  expect(sess.rowsRead).toBe(1);
});

test('C-03 поиск и сканер не обращаются к базе (каталог в телефоне); сервер по запросу — только точечно', async () => {
  const lookup = await measure('Скан наклейки, которой нет в копии каталога', () => c.get(`/api/scan/${id(9)}`));
  expect(lookup.rowsRead, 'вход + одна карточка').toBeLessThanOrEqual(2);
});

test('C-04 ревизия: стоимость скана не растёт с числом сканов', async () => {
  const big = await measure('Скан в ревизии, где уже 500 сканов', () => c.post(`/api/stocktakes/${st.id}/scan`, { code: id(1) }));
  expect(big.rowsRead, `один скан прочитал ${big.rowsRead} строк`).toBeLessThan(10);
  const last = (await c.get(`/api/stocktakes/${st.id}`)).data.recent[0].id;
  const poll = await measure('Опрос экрана ревизии (раз в 4 с, новых сканов нет)', () => c.get(`/api/stocktakes/${st.id}?since=${last}`));
  expect(poll.rowsRead).toBeLessThanOrEqual(2);
  await measure('Список ревизий', () => c.get('/api/stocktakes'));
  await measure('Отчёт ревизии', () => c.get(`/api/stocktakes/${st.id}/report`));
});

test('C-05 этикетки, отчёты, выгрузки', async () => {
  await measure('Этикетки на 50 пластинок', () => c.post('/api/labels', { ids: Array.from({ length: 50 }, (_, i) => id(i + 1)) }));
  const d = today();
  await measure('Отчёт «Продажи» за день', () => c.get(`/api/sales?from=${d}&to=${d}`));
  await measure('Отчёт «Движение товара» за день', () => c.get(`/api/moves/report?from=${d}&to=${d}`));
  await measure('Выгрузка всего в Excel', () => c.get('/api/export.xlsx'));
  await measure('Журнал за 30 дней (до 500 строк)', () => c.get('/api/movements?days=30'));
});

test('C-06 оценка за месяц для магазина на 2–5 человек', () => {
  const ru = (name: string) => table.find(r => r.action === name)!.ru;
  // в день: 30 продаж, 5 чеков накопителя, 300 проверок входа (все запросы), 100 карточек, 50 синхронизаций каталога,
  // 20 открытий «Ещё», 1 отчёт; раз в месяц — ревизия на 600 сканов с опросом 1 час на двух телефонах
  const day = 30 * ru('Продажа одной пластинки') + 5 * ru('Чек из накопителя на 5 пластинок') + 300 * ru('Проверка входа (каждый запрос)')
    + 100 * ru('Карточка пластинки') + 50 * ru('Каталог: обновление после чужой правки') + 20 * ru('Экран «Ещё» (продажи по дням)')
    + ru('Отчёт «Продажи» за день');
  const stock = 600 * ru('Скан в ревизии, где уже 500 сканов') + 2 * 900 * ru('Опрос экрана ревизии (раз в 4 с, новых сканов нет)') + ru('Отчёт ревизии');
  const month = day * 30 + stock + 5 * ru('Каталог: первая загрузка в телефон (один раз)');
  console.log(`Оценка: ≈${Math.round(month).toLocaleString('ru-RU')} RU в месяц (бесплатно 1 000 000 RU)`);
  table.push({ action: 'ИТОГО за месяц (оценка)', queries: 0, rowsRead: 0, rowsWritten: 0, tx: 0, ru: Math.round(month), ms: 0 });
  expect(month).toBeLessThan(1_000_000);
});
