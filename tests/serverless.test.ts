// Несколько копий сервера одновременно (как несколько экземпляров облачной функции) на одной базе,
// холодный старт, недоступная база, утечки подключений.
import { test, expect, beforeAll, afterAll } from 'vitest';
import { spawnServer, waitFor, tmpDir, Client, sleep, hasCyr, journalMismatches, type Spawned } from './helpers.js';
import { startMock } from './mock-discogs.js';
import { openSqlite } from '../src/server/db/sqlite.js';
import { openYdb } from '../src/server/db/ydb.js';
import { AnonymousCredentialsProvider } from '@ydbjs/auth/anonymous';
import path from 'node:path';

const OWNER = { ADMIN_LOGIN: 'roman', ADMIN_PASSWORD: 'secret123', ADMIN_NAME: 'Роман' };
let mock: Awaited<ReturnType<typeof startMock>>;
beforeAll(async () => { mock = await startMock(); });
afterAll(async () => { await mock.close(); });

test('S-01 холодный старт на SQLite: первый ответ /healthz', async () => {
  const dir = tmpDir();
  const t0 = Date.now();
  const s = spawnServer({ DATA_DIR: dir, ...OWNER });
  try {
    const h = await waitFor(async () => { const r = await fetch(s.base + '/healthz'); return r.status === 200 && r.json(); }, { timeout: 15000, step: 25 });
    const ms = Date.now() - t0;
    console.log(`S-01: от запуска процесса до ответа 200 — ${ms} мс`);
    expect(h.storage).toBe('sqlite');
    expect(ms).toBeLessThan(5000);
  } finally { await s.stop(); }
});

test('S-02 запрос во время подключения к базе ждёт, а не получает ошибку', async () => {
  const s = spawnServer({ DATA_DIR: tmpDir(), ...OWNER });
  try {
    const r = await waitFor(() => fetch(s.base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login: 'roman', password: 'secret123' }) }), { timeout: 10000, step: 10 });
    expect(r.status).toBe(200);
  } finally { await s.stop(); }
});

test('S-03 YDB недоступна: процесс жив, /healthz отвечает 503 с причиной, подключение повторяется', async () => {
  const s = spawnServer({ YDB_CONNECTION_STRING: 'grpc://127.0.0.1:1/?database=/local', YDB_ANONYMOUS: '1', YDB_CONNECT_TIMEOUT_MS: '2000', ...OWNER });
  try {
    const t0 = Date.now();
    const r = await waitFor(async () => { const x = await fetch(s.base + '/healthz'); return x.status === 503 && (await x.json()); }, { timeout: 30000, step: 300 });
    console.log(`S-03: ответ 503 через ${Date.now() - t0} мс: ${r.error}`);
    expect(hasCyr(r.error)).toBe(true);
    expect(r.error).toMatch(/подключиться к базе/);
    await sleep(800);
    await fetch(s.base + '/healthz');
    await sleep(2500);
    expect(s.child.exitCode, 'процесс не упал').toBeNull();
    const starts = (s.log().match(/Подключаюсь к базе/g) || []).length;
    console.log(`S-03: попыток подключения: ${starts}`);
    expect(starts).toBeGreaterThanOrEqual(2);
    expect(s.log()).not.toMatch(/Unhandled|uncaught/i);
  } finally { await s.stop(); }
}, 60000);

test('S-04 запуск вне облака без токена: понятная ошибка, а не обращение к сервису метаданных', async () => {
  const s = spawnServer({ YDB_CONNECTION_STRING: 'grpcs://ydb.serverless.yandexcloud.net:2135/?database=/ru-central1/b1g/etn', YDB_ACCESS_TOKEN: '', ...OWNER });
  try {
    const r = await waitFor(async () => { const x = await fetch(s.base + '/healthz'); return x.status === 503 && (await x.json()); }, { timeout: 15000, step: 200 });
    expect(r.error).toMatch(/YDB_ACCESS_TOKEN/);
    await sleep(1000);
    expect(s.child.exitCode).toBeNull();
    expect(s.log()).not.toMatch(/169\.254\.169\.254|Unhandled|uncaught/i);
  } finally { await s.stop(); }
});

test('S-05 неудачные подключения к YDB не копятся в памяти (драйвер закрывается)', async () => {
  const handles = () => (process as unknown as { _getActiveHandles: () => unknown[] })._getActiveHandles().length;
  const base = handles();
  const results = await Promise.allSettled([1, 2, 3].map(() => openYdb('grpc://127.0.0.1:1/?database=/local', { credentials: new AnonymousCredentialsProvider(), connectTimeoutMs: 1500 })));
  expect(results.every(r => r.status === 'rejected')).toBe(true);
  expect(String((results[0] as PromiseRejectedResult).reason.message)).toMatch(/Не удалось подключиться к базе/);
  await sleep(1000);
  expect(handles() - base, 'лишние активные соединения').toBeLessThanOrEqual(0);
}, 30000);

async function twoInstances() {
  const dir = tmpDir();
  const env = { DATA_DIR: dir, ...OWNER, DISCOGS_API: mock.url, DISCOGS_TOKEN: 'tok' };
  const A = spawnServer(env);
  await waitFor(async () => (await fetch(A.base + '/healthz')).status === 200, { timeout: 15000 });
  const B = spawnServer(env);
  await waitFor(async () => (await fetch(B.base + '/healthz')).status === 200, { timeout: 15000 });
  const a = new Client(A.base), b = new Client(B.base);
  await a.login('roman'); await b.login('roman');
  return { A, B, a, b, dir, stop: () => Promise.all([A.stop(), B.stop()]) };
}

test('S-06 два экземпляра: изменения одного сразу видны другому, продажи не превышают остаток', async () => {
  const x = await twoInstances();
  try {
    const r = (await x.a.post('/api/records', { artist: 'Shared', qty: 5, price: 100, album: 'A', condition: 'VG/VG' })).data;
    expect((await x.b.get('/api/records/' + r.id)).data.qty).toBe(5);
    const res = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? x.a : x.b).post(`/api/records/${r.id}/move`, { kind: 'sale' })));
    expect(res.filter(z => z.status === 200).length).toBe(5);
    expect((await x.a.get('/api/records/' + r.id)).data.qty).toBe(0);
    expect((await x.b.get('/api/records/' + r.id)).data.qty).toBe(0);
  } finally { await x.stop(); }
});

test('S-07 два экземпляра: сканы ревизии с двух телефонов не теряются', async () => {
  const x = await twoInstances();
  try {
    const r = (await x.a.post('/api/records', { artist: 'ScanMe', qty: 1, price: 100, box: '1', album: 'A', condition: 'VG/VG' })).data;
    const st = (await x.a.post('/api/stocktakes', { box: '1' })).data;
    const N = 200;
    const res = await Promise.all(Array.from({ length: N }, (_, i) => (i % 2 ? x.a : x.b).post(`/api/stocktakes/${st.id}/scan`, { code: r.id })));
    expect(res.filter(z => z.status !== 200).map(z => z.status)).toEqual([]);
    const ids = new Set(res.map(z => z.data.scanId));
    const total = (await x.a.get(`/api/stocktakes/${st.id}`)).data.total;
    expect(ids.size).toBe(total);
    expect(total).toBe(N);
  } finally { await x.stop(); }
}, 60000);

test('S-08 два экземпляра: привязка Discogs на одном не затирает продажу на другом', async () => {
  const x = await twoInstances();
  try {
    const r = (await x.a.post('/api/records', { artist: 'CrossLink', qty: 2, price: 100, album: 'A', condition: 'VG/VG' })).data;
    mock.state.mode = { delay: url => (url.pathname === '/releases/444' ? 800 : 0) };
    const link = x.b.post(`/api/records/${r.id}/discogs`, { releaseId: 444 });
    await sleep(300);
    expect((await x.a.post(`/api/records/${r.id}/move`, { kind: 'sale' })).status).toBe(200);
    expect((await link).status).toBe(200);
    mock.state.mode = {};
    expect((await x.a.get('/api/records/' + r.id)).data.qty).toBe(1);
  } finally { mock.state.mode = {}; await x.stop(); }
});

test('S-09 выход на одном экземпляре сразу закрывает сессию на другом', async () => {
  const x = await twoInstances();
  try {
    const cookie = x.a.cookie;
    x.b.cookie = cookie;
    expect((await x.b.get('/api/me')).status).toBe(200);
    expect((await x.a.post('/api/logout')).status).toBe(200);
    x.b.cookie = cookie;
    expect((await x.b.get('/api/me')).status).toBe(401);
  } finally { await x.stop(); }
});

test('S-10 ограничение попыток входа общее для всех экземпляров', async () => {
  const x = await twoInstances();
  try {
    const h = { 'x-forwarded-for': '203.0.113.9' };
    for (let i = 0; i < 10; i++) await new Client(x.A.base).post('/api/login', { login: 'roman', password: 'bad' }, h);
    expect((await new Client(x.A.base).post('/api/login', { login: 'roman', password: 'bad' }, h)).status).toBe(429);
    expect((await new Client(x.B.base).post('/api/login', { login: 'roman', password: 'bad' }, h)).status).toBe(429);
  } finally { await x.stop(); }
});

test('S-11 отключение сотрудника на одном экземпляре сразу действует на другом', async () => {
  const x = await twoInstances();
  try {
    expect((await x.a.post('/api/users', { login: 'masha', name: 'Маша', password: 'secret123' })).status).toBe(200);
    const m = new Client(x.B.base); await m.login('masha');
    expect((await m.get('/api/me')).status).toBe(200);
    expect((await x.a.post('/api/users/masha', { disabled: true })).status).toBe(200);
    expect((await m.get('/api/me')).status).toBe(401);
  } finally { await x.stop(); }
});

test('S-12 два экземпляра: строки журнала не перезаписывают друг друга', async () => {
  const x = await twoInstances();
  try {
    const ids: string[] = [];
    for (let i = 0; i < 60; i++) ids.push((await x.a.post('/api/records', { artist: 'J' + i, qty: 1, price: 100, album: 'A', condition: 'VG/VG' })).data.id);
    const res = await Promise.all(ids.map((id, i) => (i % 2 ? x.a : x.b).post(`/api/records/${id}/move`, { kind: 'sale' })));
    expect(res.every(z => z.status === 200)).toBe(true);
    const sales = (await x.a.get('/api/movements?kind=sale&days=1')).data;
    expect(sales.length).toBe(60);
    const db = openSqlite(path.join(x.dir, 'kanavka2.db'));
    try { expect(await journalMismatches(db)).toEqual([]); } finally { await db.close(); }
  } finally { await x.stop(); }
}, 60000);
