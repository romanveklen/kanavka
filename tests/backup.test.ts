// Резервные копии на своём компьютере и в облаке: выгрузка, проверка целостности файла, восстановление с контрольными суммами;
// самопроверка слоя базы (та же, что выполняется в облаке при развёртывании).
import { test, expect } from 'vitest';
import { makeEnv, addUser, Client, newRecord, journalMismatches, type Env } from './helpers.js';
import { dump, pack, unpack, restore, objectStorage, backupTo, restoreFrom } from '../src/server/domain/backup.js';
import { selftest, runAdmin } from '../src/server/admin.js';
import { startS3 } from './mock-s3.js';
import { T } from '../src/server/db/schema.js';

async function filled(): Promise<{ env: Env; c: Client }> {
  const env = await makeEnv({ db: 'sqlite' });
  await addUser(env, 'roman', { role: 'owner' });
  const c = new Client(env); await c.login('roman');
  const a = await newRecord(c, { artist: 'Аквариум', qty: 3, price: 1500, barcodes: '4600317000012' });
  await c.post(`/api/records/${a.id}/move`, { kind: 'sale' });
  const st = (await c.post('/api/stocktakes', {})).data;
  await c.post(`/api/stocktakes/${st.id}/scan`, { code: a.id });
  return { env, c };
}

test('B-01 копия → файл → восстановление в пустую базу: всё совпадает, входы сбрасываются', async () => {
  const { env } = await filled();
  const d = await dump(env.db, Date.now(), 'Asia/Tomsk');
  expect(d.counts.k2_records).toBe(1);
  expect(d.tables.k2_sessions).toBeUndefined();
  const file = pack(d);
  const target = await makeEnv({ db: 'memory' });
  await target.db.tx(async tx => { tx.upsert(T.sessions, { id: 'x'.repeat(64), login: 'roman', name: 'R', role: 'owner', created_at: '', expires_ms: Date.now() + 1e9 }); });
  const r = await restore(target.db, unpack(file), 'Asia/Tomsk');
  expect(r.counts).toEqual(d.counts);
  expect(r.checksums).toEqual(d.checksums);
  expect((await target.db.scanAll(T.sessions)).length).toBe(0);
  expect(await journalMismatches(target.db)).toEqual([]);
  const c = new Client(target); await c.login('roman');
  expect((await c.get('/api/records?stock=all')).data.total).toBe(1);
  await env.close(); await target.close();
});

test('B-02 повреждённая или чужая копия не восстанавливается', async () => {
  expect(() => unpack(Buffer.from('мусор'))).toThrow(/повреждён/);
  expect(() => unpack(Buffer.from(JSON.stringify({ format: 'other' })))).toThrow(/не резервная копия/);
  const { env } = await filled();
  const d = await dump(env.db, Date.now(), 'Asia/Tomsk');
  d.tables.k2_records = [];
  expect(() => unpack(pack(d))).toThrow(/неполная/);
  const d2 = await dump(env.db, Date.now(), 'Asia/Tomsk');
  d2.schema = 99;
  expect(() => unpack(pack(d2))).toThrow(/более новой версией/);
  const d3 = await dump(env.db, Date.now(), 'Asia/Tomsk');
  (d3.tables as any).k2_unknown = [];
  await expect(restore(env.db, d3, 'Asia/Tomsk')).rejects.toThrow(/неизвестная таблица/);
  await env.close();
});

test('B-03 облачная копия: имя, хранение N штук, восстановление с копией «перед восстановлением»', async () => {
  const s3 = await startS3('tok');
  const { env, c } = await filled();
  env.ctx.cfg.backupKeep = 3;
  const st = objectStorage(s3.url, 'kanavka-backup', () => 'tok');
  const first = await backupTo(env.ctx, st, 'manual');
  expect(first.key).toMatch(/^backups\/kanavka-\d{8}-\d{6}-manual\.json\.gz$/);
  await newRecord(c, { artist: 'После копии', qty: 1 });
  await expect(restoreFrom(env.ctx, st, '../etc')).rejects.toThrow(/Укажите имя копии/);
  const r = await restoreFrom(env.ctx, st, first.key);
  expect(r.ok).toBe(true);
  expect((await env.db.scanAll(T.records)).length).toBe(1);
  expect([...s3.objects.keys()].some(k => /before-restore/.test(k))).toBe(true);
  await expect(objectStorage(s3.url, 'nope', () => 'tok').list('backups/')).rejects.toThrow(/нет такого бакета/);
  expect(() => objectStorage(s3.url, '', () => 'tok')).toThrow(/BACKUP_BUCKET/);
  await expect(runAdmin(env.ctx, { action: 'backup' }, {})).rejects.toThrow(/не настроены/);
  await env.close(); await s3.close();
});

test('B-04 самопроверка слоя базы проходит на SQLite и на базе «как YDB»', async () => {
  for (const kind of ['sqlite', 'occ'] as const) {
    const env = await makeEnv({ db: kind });
    const r = await selftest(env.ctx);
    expect(r.ok, kind).toBe(true);
    expect(r.steps.length).toBe(8);
    await env.close();
  }
});
