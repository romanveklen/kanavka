// Discogs: не чаще раза в секунду, 429 с Retry-After, зависания, нет токена, нет релиза, привязка и быстрый приход.
import { test, expect, beforeAll, afterAll } from 'vitest';
import { startMock } from './mock-discogs.js';
import { makeEnv, addUser, Client, journalMismatches, dbRecord, newRecord, sleep, type Env } from './helpers.js';
import { createDiscogs } from '../src/server/domain/discogs.js';

const TOKEN = 'test-token-SECRET-123';
let mock: Awaited<ReturnType<typeof startMock>>, env: Env, c: Client;
beforeAll(async () => {
  mock = await startMock();
  env = await makeEnv({ db: 'sqlite', discogs: { api: mock.url, token: TOKEN } });
  await addUser(env, 'roman', { role: 'owner' });
  c = new Client(env); await c.login('roman');
});
afterAll(async () => { await env.close(); await mock.close(); });
const discogs = () => env.ctx.discogs;

test('D-01 не чаще 60 запросов в минуту: интервал ≥ 1 с, токен в заголовке', async () => {
  const n0 = mock.state.hits.length;
  await Promise.all(['a', 'b', 'c', 'd', 'e'].map(q => discogs().search({ q: 'throttle-' + q })));
  const hits = mock.state.hits.slice(n0);
  expect(hits.length).toBe(5);
  for (let i = 1; i < hits.length; i++) expect(hits[i].t - hits[i - 1].t, `интервал ${hits[i].t - hits[i - 1].t} мс`).toBeGreaterThanOrEqual(1000);
  expect(hits[0].auth).toBe(`Discogs token=${TOKEN}`);
});

test('D-02 ответ 429: запрос повторяется через Retry-After и проходит', async () => {
  await sleep(1200);
  mock.state.mode = { r429: 1 };
  const t0 = Date.now();
  const r = await discogs().search({ q: 'after-429' });
  const waited = Date.now() - t0;
  mock.state.mode = {};
  expect(r.length).toBeGreaterThanOrEqual(1);
  expect(waited, `после 429 с Retry-After: 2 ждали ${waited} мс`).toBeLessThanOrEqual(6000);
  expect(waited).toBeGreaterThanOrEqual(1900);
});

test('D-02a долгий Retry-After — сразу понятная ошибка, без зависания', async () => {
  await sleep(1200);
  mock.state.mode = { r429: 5, retryAfter: '60' };
  const t0 = Date.now();
  const r = await c.get('/api/discogs/search?q=too-many');
  mock.state.mode = {};
  expect(r.status).toBe(503);
  expect(r.data.error).toMatch(/подождать 60 с/);
  expect(Date.now() - t0).toBeLessThan(3000);
});

test('D-03 Discogs не отвечает: запрос завершается ошибкой за разумное время', async () => {
  await sleep(1200);
  mock.state.mode = { hang: url => url.searchParams.get('q') === 'hang-1' };
  const t0 = Date.now();
  const outcome = await Promise.race([
    discogs().search({ q: 'hang-1' }).then(() => 'ok', (e: Error) => 'error: ' + e.message),
    sleep(15000).then(() => 'hang'),
  ]);
  expect(outcome, `через ${Date.now() - t0} мс`).not.toBe('hang');
  expect(outcome).toMatch(/не ответил за 8 секунд/);
}, 30000);

test('D-04 зависший запрос не блокирует следующие', async () => {
  mock.state.mode = { hang: url => url.searchParams.get('q') === 'hang-2' };
  discogs().search({ q: 'hang-2' }).catch(() => undefined);
  await sleep(200);
  const outcome = await Promise.race([
    discogs().search({ q: 'next-after-hang' }).then(() => 'ok', (e: Error) => 'error: ' + e.message),
    sleep(8000).then(() => 'blocked'),
  ]);
  mock.state.mode = {};
  for (const s of mock.state.sockets) s.destroy();
  expect(outcome).toBe('ok');
}, 30000);

test('D-05 без токена: понятная ошибка 503, сеть не трогается', async () => {
  const d = createDiscogs({ token: '', api: mock.url });
  const n0 = mock.state.hits.length;
  const e = await d.search({ q: 'x' }).then(() => null, (x: any) => x);
  expect(d.enabled()).toBe(false);
  expect(e.status).toBe(503); expect(e.message).toMatch(/DISCOGS_TOKEN/);
  expect(mock.state.hits.length).toBe(n0);
});

test('D-06 релиза нет: понятный ответ 404', async () => {
  const rec = await newRecord(c, { artist: 'NoRelease', qty: 0 });
  const r = await c.post(`/api/records/${rec.id}/discogs`, { releaseId: 999 });
  expect(r.status).toBe(404);
  expect(r.data.error).toBe('Релиз не найден на Discogs');
});

test('D-06a ошибка Discogs 500 и неверный номер релиза — понятные ответы', async () => {
  const rec = await newRecord(c, { artist: 'Err', qty: 0 });
  mock.state.mode = { status: 500 };
  const r = await c.post(`/api/records/${rec.id}/discogs`, { releaseId: 222 });
  mock.state.mode = {};
  expect(r.status).toBe(502); expect(r.data.error).toMatch(/Discogs ответил ошибкой 500/);
  expect((await c.post(`/api/records/${rec.id}/discogs`, { releaseId: 'abc' })).status).toBe(400);
});

test('D-07 релиз без картинок, лейблов и штрихкодов привязывается', async () => {
  const rec = await newRecord(c, { artist: 'Bare', qty: 0 });
  const r = await c.post(`/api/records/${rec.id}/discogs`, { releaseId: 333 });
  expect(r.status).toBe(200);
  expect(r.data.cover).toBeNull(); expect(r.data.label).toBe(''); expect(r.data.barcodes).toEqual([]);
});

test('D-08 скан незнакомого EAN: варианты из Discogs, винил первым; UPC-A находится как EAN-13', async () => {
  const s = (await c.get('/api/scan/5016958997021')).data;
  expect(s.kind).toBe('discogs'); expect(s.candidates[0].id).toBe(222); expect(s.candidates[0].format).toMatch(/Vinyl/);
  const u = (await c.get('/api/discogs/barcode/724384260910')).data;
  expect(u[0].id).toBe(444);
});

test('D-09 быстрый приход из Discogs: карточка, код серии, штрихкод, журнал', async () => {
  const r = (await c.post('/api/records/from-discogs', { releaseId: 222, series: 'SD', price: 3500, qty: 2, condition: 'NM/VG+', box: '3', barcode: '5016958997021' })).data;
  expect(r.id).toMatch(/^SD\d{6}$/);
  expect(r.artist).toBe('Björk'); expect(r.label).toBe('One Little Indian, TPLP 31'); expect(r.style).toBe('Downtempo, Trip Hop');
  expect(r.qty).toBe(2); expect(r.barcodes).toContain('5016958997021'); expect(r.condition).toBe('NM/VG+');
  expect((await c.get('/api/scan/5016958997021')).data.record.id, 'второй скан того же конверта находит пластинку в базе').toBe(r.id);
  const card = (await c.get('/api/records/' + r.id)).data;
  expect(card.discogs.tracklist.length).toBe(1);
  expect(card.movements[0].kind).toBe('receipt');
  expect(await journalMismatches(env.db)).toEqual([]);
});

test('D-10 два телефона одновременно оприходуют — разные коды', async () => {
  const [a, b] = await Promise.all([1, 2].map(() => c.post('/api/records/from-discogs', { releaseId: 444, price: 2000, condition: 'VG/VG' })));
  expect(a.status).toBe(200); expect(b.status).toBe(200);
  expect(a.data.id).not.toBe(b.data.id);
});

test('D-11 привязка к Discogs не затирает продажу, сделанную пока шёл запрос', async () => {
  const rec = await newRecord(c, { artist: 'Slow link', qty: 2, price: 100 });
  await sleep(1200);
  mock.state.mode = { delay: url => (url.pathname === '/releases/444' ? 800 : 0) };
  const link = c.post(`/api/records/${rec.id}/discogs`, { releaseId: 444 });
  await sleep(300);
  expect((await c.post(`/api/records/${rec.id}/move`, { kind: 'sale' })).status).toBe(200);
  expect((await link).status).toBe(200);
  mock.state.mode = {};
  const after = await dbRecord(env.db, rec.id);
  expect(after.qty).toBe(1);
  expect(after.discogs_id).toBe(444);
  expect(await journalMismatches(env.db)).toEqual([]);
});

test('D-12 токен Discogs не попадает в ответы, ошибки и журнал сервера', async () => {
  const resps = [await c.get('/api/me'), await c.get('/api/discogs/search?q=bjork'), await c.post('/api/records/KN999999/discogs', { releaseId: 222 }),
    await c.get('/api/records/' + (await newRecord(c, { artist: 'T', qty: 0 })).id)];
  for (const r of resps) expect(JSON.stringify(r.data)).not.toContain(TOKEN);
  expect(env.logs.join('\n')).not.toContain(TOKEN);
});

test('D-13 отвязка: обложка, лейбл и штрихкоды убираются, поиск по штрихкоду больше не находит', async () => {
  const r = (await c.post('/api/records/from-discogs', { releaseId: 222, price: 100, condition: 'VG/VG' })).data;
  expect((await c.del(`/api/records/${r.id}/discogs`)).status).toBe(200);
  const after = await dbRecord(env.db, r.id);
  expect(after.discogs_id).toBeNull(); expect(after.barcodes).toEqual([]);
  const s = (await c.get('/api/scan/5016958997021')).data;
  expect(s.kind === 'record' && s.record.id === r.id).toBe(false);
});

test('D-14 новая пластинка с поиском по исполнителю и альбому: поиск полями, данные релиза для формы, создание с привязкой', async () => {
  await sleep(1200);
  const n0 = mock.state.hits.length;
  const list = (await c.get('/api/discogs/search?' + new URLSearchParams({ artist: 'Björk', album: 'Debut', year: '1993' }))).data;
  expect(list.length).toBeGreaterThan(0);
  const q0 = mock.state.hits.slice(n0).find((h: any) => h.path === '/database/search')!.q;
  expect(q0, 'поиск идёт по полям «исполнитель» и «альбом», только винил').toMatchObject({ artist: 'Björk', release_title: 'Debut', format: 'Vinyl' });
  await sleep(1200);
  const rel = (await c.get('/api/discogs/release/222')).data;
  expect(rel).toMatchObject({ id: 222, artist: 'Björk', album: 'Debut', year: 1993, genre: 'Electronic', country: 'UK', catno: 'TPLP 31' });
  expect(rel.barcodes).toEqual(['5016958997021']);
  // форма: свои цена, ящик, состояние; пустой стиль не стирает данные Discogs
  await sleep(1200);
  const r = await c.post('/api/records', { artist: 'Björk', album: 'Debut', year: '1993', style: '', price: 2500, qty: 2, box: '5', condition: 'NM/VG+', releaseId: 222 });
  expect(r.status).toBe(200);
  const d = await dbRecord(env.db, r.data.id);
  expect(d).toMatchObject({ discogs_id: 222, price: 2500, qty: 2, box: '5', condition: 'NM/VG+', style: 'Downtempo, Trip Hop', label: expect.stringContaining('One Little Indian') });
  expect(d.cover).toBeTruthy();
  expect(d.barcodes).toEqual(['5016958997021']);
  const s = (await c.get('/api/scan/5016958997021')).data;
  expect(s.kind === 'record' || (s.records || []).some((x: any) => x.id === r.data.id)).toBe(true);
  expect(await journalMismatches(env.db)).toEqual([]);
});

test('D-15 «Мелодия» по каталожному номеру: С/C, тире, пробелы, регистр; «Мелодия» вперёд; запасной общий поиск', async () => {
  const { catnoVariants, normCatno } = await import('../src/server/domain/discogs.js');
  expect(normCatno(' с60 – 12345-6 ')).toBe('С60-12345-6');
  expect(catnoVariants('C60-12345-6')).toEqual(['С60—12345-6', 'C60-12345-6']);
  expect(catnoVariants('с60 - 12345 - 6')).toEqual(['С60—12345-6', 'С60-12345-6', 'C60-12345-6']);
  expect(catnoVariants('33д—00777-78')[0]).toBe('33Д—00777-78');
  expect(catnoVariants('')).toEqual([]);
  await sleep(1100);
  // набрано латиницей и дефисом — в Discogs записано кириллицей с длинным тире: находится первым же запросом
  let n0 = mock.state.hits.length;
  const r = await c.get('/api/discogs/search?' + new URLSearchParams({ catno: 'C60-12345-6' }));
  expect(r.status).toBe(200);
  expect(r.data.map((x: any) => x.id)).toEqual([556, 555]);
  expect(r.data[1]).toMatchObject({ label: 'Мелодия', catno: 'С60—12345-6', year: 1972, have: 310, want: 12 });
  let hits = mock.state.hits.slice(n0);
  expect(hits.map(h => h.q.catno)).toEqual(['С60—12345-6']);
  expect(hits[0].q).toMatchObject({ format: 'Vinyl', type: 'release' });
  // другой лейбл с латинским номером — находится по написанию как есть
  await sleep(1100);
  n0 = mock.state.hits.length;
  expect((await c.get('/api/discogs/search?catno=' + encodeURIComponent('c60 - 99999'))).data.map((x: any) => x.id)).toEqual([444]);
  expect(mock.state.hits.slice(n0).map(h => h.q.catno)).toEqual(['С60—99999', 'C60-99999']);
  // нигде нет — общий поиск по номеру
  await sleep(1100);
  n0 = mock.state.hits.length;
  const none = await c.get('/api/discogs/search?catno=' + encodeURIComponent('Д-000001'));
  hits = mock.state.hits.slice(n0);
  expect(hits.length).toBe(3);
  expect(hits.at(-1)!.q).toMatchObject({ q: 'Д-000001', format: 'Vinyl' });
  expect(none.data.length).toBeGreaterThan(0);
  // ориентир цены для экрана «Внести Мелодию»
  await sleep(1100);
  const rel = (await c.get('/api/discogs/release/555')).data;
  expect(rel).toMatchObject({ artist: 'Муслим Магомаев', catno: 'С60—12345-6', media: 'LP', lowest_price: 3.2, num_for_sale: 41, have: 310, want: 12, genre: 'Pop' });
  // внесение: данные Discogs, состояние, ящик, количество
  await sleep(1100);
  const add = await c.post('/api/records/from-discogs', { releaseId: 555, price: 700, condition: 'VG+/VG', qty: 2, box: '7', series: 'KN', media: 'LP' });
  expect(add.status).toBe(200);
  expect(add.data).toMatchObject({ artist: 'Муслим Магомаев', album: 'Поёт Муслим Магомаев', year: 1972, genre: 'Pop', style: 'Vocal, Ballad', price: 700, condition: 'VG+/VG', qty: 2, box: '7', discogs_id: 555, label: 'Мелодия, С60—12345-6' });
  expect(await journalMismatches(env.db)).toEqual([]);
});
