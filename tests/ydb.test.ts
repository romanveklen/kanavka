// Контракт с настоящей YDB. Запуск (WSL с Docker):
//   docker run -d --name ydb-local -p 2136:2136 -p 8765:8765 -e YDB_USE_IN_MEMORY_PDISKS=true ghcr.io/ydb-platform/local-ydb:latest
//   TEST_YDB='grpc://localhost:2136/?database=/local' SKIP_BUILD=1 npx vitest run tests/ydb.test.ts
// Можно и на облачной базе (отдельной, не рабочей!): TEST_YDB=<адрес> YDB_ACCESS_TOKEN=$(yc iam create-token).
// Таблицы k2_* в этой базе очищаются. Без TEST_YDB тесты пропускаются; в облаке ту же самопроверку
// выполняет команда «./kanavka.sh deploy» (действие selftest) до переключения домена.
import { test, expect, afterAll } from 'vitest';
import { makeEnv, addUser, Client, journalMismatches, dbRecord, newRecord, type Env } from './helpers.js';
import { selftest } from '../src/server/admin.js';
import { T } from '../src/server/db/schema.js';

const skip = !process.env.TEST_YDB;
let env: Env | null = null;
const getEnv = async () => {
  if (!env) { env = await makeEnv({ db: 'ydb' }); await addUser(env, 'roman', { role: 'owner' }); await addUser(env, 'masha'); }
  return env;
};
afterAll(async () => { await env?.close(); });

test.skipIf(skip)('Y-01 подключение, таблицы, самопроверка слоя базы', async () => {
  const e = await getEnv();
  const r = await selftest(e.ctx);
  expect(r.ok).toBe(true);
  expect(r.steps.length).toBeGreaterThanOrEqual(8);
});

test.skipIf(skip)('Y-02 транзакция: всё или ничего', async () => {
  const e = await getEnv();
  const c = new Client(e); await c.login('roman');
  const a = await newRecord(c, { artist: 'A', qty: 1, price: 1 });
  const b = await newRecord(c, { artist: 'B', qty: 0, price: 1 });
  expect((await c.post('/api/moves', { kind: 'sale', items: [{ id: a.id }, { id: b.id }] })).status).toBe(409);
  expect((await dbRecord(e.db, a.id)).qty).toBe(1);
});

test.skipIf(skip)('Y-03 конфликт параллельных транзакций разрешается повтором', async () => {
  const e = await getEnv();
  const c = new Client(e); await c.login('roman');
  const m = new Client(e); await m.login('masha');
  const r = await newRecord(c, { artist: 'Race', qty: 10, price: 1 });
  const res = await Promise.all(Array.from({ length: 15 }, (_, i) => (i % 2 ? c : m).post(`/api/records/${r.id}/move`, { kind: 'sale' })));
  expect(res.filter(x => x.status === 200).length).toBe(10);
  expect((await dbRecord(e.db, r.id)).qty).toBe(0);
  expect(await journalMismatches(e.db)).toEqual([]);
}, 120000);

test.skipIf(skip)('Y-04 больше 1000 строк постранично; индекс по пластинке; синхронизация каталога', async () => {
  const e = await getEnv();
  const now = e.clock.now();
  await e.db.tx(async tx => { for (let i = 0; i < 1200; i++) tx.upsert(T.barcodes, { code: String(4600000000000 + i), record_id: 'SD' + String(i).padStart(6, '0') }); });
  expect((await e.db.scanAll(T.barcodes)).length).toBeGreaterThanOrEqual(1200);
  const c = new Client(e); await c.login('roman');
  const r = await newRecord(c, { artist: 'Index', qty: 2, price: 1 });
  await c.post(`/api/records/${r.id}/move`, { kind: 'sale' });
  expect((await c.get('/api/records/' + r.id)).data.movements.length).toBe(2);
  const inc = (await c.get('/api/catalog?since=' + now)).data;
  expect(inc.records.some((x: any) => x.id === r.id)).toBe(true);
});

test.skipIf(skip)('Y-05 ревизия и отчёты на YDB', async () => {
  const e = await getEnv();
  const c = new Client(e); await c.login('roman');
  const r = await newRecord(c, { artist: 'Stock', qty: 3, box: 'Y' });
  const st = (await c.post('/api/stocktakes', { box: 'Y' })).data;
  await Promise.all([1, 2].map(() => c.post(`/api/stocktakes/${st.id}/scan`, { code: r.id })));
  expect((await c.post(`/api/stocktakes/${st.id}/apply`, {})).status).toBe(200);
  expect((await dbRecord(e.db, r.id)).qty).toBe(2);
  const d = new Date().toISOString().slice(0, 10);
  expect((await c.get(`/api/moves/report?from=${d}&to=${d}`)).status).toBe(200);
  expect(await journalMismatches(e.db)).toEqual([]);
});
