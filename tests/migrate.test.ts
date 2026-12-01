// Перенос данных версии 1 → версии 2 на настоящей базе версии 1 (tests/fixtures/legacy-v1.db сделана кодом версии 1,
// см. make-legacy-v1.cjs): проверка «насухо», запись, сверка сумм, повтор, замена, работа приложения на перенесённых данных.
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { makeEnv, Client, tmpDir, journalMismatches, dbRecord, movementsOf, ROOT, type Env } from './helpers.js';
import { openSqlite } from '../src/server/db/sqlite.js';
import { openMemory } from '../src/server/db/memory.js';
import { ALL_TABLES, T } from '../src/server/db/schema.js';
import type { Db, Row } from '../src/server/db/db.js';
import { migrate, migrateText, readLegacy, legacyExpect } from '../src/server/domain/migrate.js';
import { runAdmin } from '../src/server/admin.js';
import { checkData } from '../src/server/domain/check.js';

const FIXTURE = path.join(ROOT, 'tests/fixtures/legacy-v1.db');
let env: Env, legacy: Db, legacyFile: string;
beforeAll(async () => {
  legacyFile = path.join(tmpDir(), 'kanavka.db');
  fs.copyFileSync(FIXTURE, legacyFile);
  legacy = openSqlite(legacyFile);
  env = await makeEnv({ db: 'sqlite' });
});
afterAll(async () => { await env.close(); await legacy.close(); });

const counts = async (db: Db) => Object.fromEntries(await Promise.all(ALL_TABLES.map(async t => [t.name, (await db.scanAll(t)).length])));

describe('M: перенос данных', () => {
  test('M-01 «насухо»: всё сходится, реальная база не меняется, отчёт по-русски', async () => {
    const before = await counts(env.db);
    const r = await migrate(env.ctx, legacy, { mode: 'dry-run' });
    expect(r.ok, migrateText(r)).toBe(true);
    expect(r.legacy).toMatchObject({ records: 41, movements: 65, users: 3, stocktakes: 3, scans: 11, discogs: 4 });
    expect(r.migrated.records).toBe(41);
    expect(r.migrated.movements).toBe(65 + r.reconcile.length);
    expect(await counts(env.db)).toEqual(before);
    const text = migrateText(r);
    expect(text).toMatch(/Проверка переноса «насухо»/);
    expect(text).toMatch(/Итог: всё сходится/);
    expect(text).toMatch(/Выручка по месяцам/);
  });

  test('M-02 сверка: расхождения версии 1 найдены и закрыты записями «Сверка при переносе»', async () => {
    const r = await migrate(env.ctx, legacy, { mode: 'dry-run' });
    expect(r.reconcile).toEqual([{ id: 'KN000020', delta: 2, journal: 4, qty: 6 }, { id: 'KN000021', delta: -1, journal: 2, qty: 1 }]);
    expect(r.warnings.join('\n')).toMatch(/Возврат .*KN000023.*не найден чек/);
    expect(r.warnings.join('\n'), 'продажа раньше прихода — предупреждение, без технических записей').toMatch(/KN000022: в старом журнале остаток уходил в минус \(-1\)/);
    expect(r.roles).toEqual([
      { login: 'roman', name: 'Роман', role: 'owner', disabled: false },
      { login: 'old', name: 'Бывший', role: 'seller', disabled: true },
      { login: 'masha', name: 'Маша', role: 'seller', disabled: false },
    ]);
  });

  test('M-03 запись: остатки, выручка по месяцам (Канавка/Стереодело), чеки и журнал совпадают со старыми', async () => {
    const r = await migrate(env.ctx, legacy, { mode: 'apply' });
    expect(r.ok, migrateText(r)).toBe(true);
    const L = await readLegacy(legacy);
    const exp = legacyExpect(L, 'Asia/Tomsk');
    for (const [id, qty] of exp.qty) expect((await dbRecord(env.db, id)).qty, id).toBe(qty);
    expect(r.checksums.revenue_by_month).toEqual(exp.revenue_by_month);
    expect(Object.keys(r.checksums.revenue_by_month).length, 'два месяца, обе серии').toBeGreaterThanOrEqual(3);
    expect(r.receiptsChecked).toBe(exp.receipts.size);
    const chk = await checkData(env.db, 'Asia/Tomsk');
    expect(chk.problems).toEqual([]);
    expect(await journalMismatches(env.db)).toEqual([]);
    const log = await env.db.scanAll(T.migrations);
    expect(log.length).toBe(1);
  });

  test('M-04 приложение работает на перенесённых данных: старые пароли, карточка, чек с возвратом, отмена, ревизия', async () => {
    const c = new Client(env);
    await c.login('roman', 'secret123');
    expect((await c.get('/api/me')).data.role).toBe('owner');
    await new Client(env).login('masha', 'masha1234');
    expect((await new Client(env).post('/api/login', { login: 'old', password: 'oldpass12' })).status, 'отключённый остаётся отключённым').toBe(401);
    const card = (await c.get('/api/records/KN000005')).data;
    expect(card.qty).toBe((await dbRecord(env.db, 'KN000005')).qty);
    const sale = card.movements.find((m: any) => m.kind === 'sale');
    expect(sale.legacy_id).toBeTruthy();
    const rc = (await c.get('/api/receipts/' + sale.op_id)).data;
    expect(rc.items.length, 'чек из накопителя: три позиции').toBe(3);
    expect(rc.returns.length).toBe(1);
    expect(rc.total.returned).toBe(1500);
    expect(rc.note).toBe('постоянный покупатель');
    // старый возврат по чеку прошлого месяца — в чеке видно; вернуть больше проданного нельзя
    expect((await c.post('/api/records/KN000005/move', { kind: 'return', receipt: sale.op_id, count: 2 })).status).toBe(409);
    // свежую продажу (этот месяц) можно отменить
    const fresh = (await c.get('/api/records/KN000003')).data.movements.find((m: any) => m.kind === 'sale');
    const qty0 = (await dbRecord(env.db, 'KN000003')).qty;
    // отменить можно в течение суток: часы теста — через час после этой продажи (файл версии 1 записан в прошлом)
    env.clock.offset = Date.parse(fresh.created_at) + 3600_000 - Date.now();
    expect((await c.post(`/api/receipts/${fresh.op_id}/undo`)).status).toBe(200);
    expect((await dbRecord(env.db, 'KN000003')).qty).toBe(qty0 + 1);
    // Discogs по номеру релиза
    expect((await c.get('/api/records/KN000007')).data.discogs.labels[0].name).toBe('Мелодия');
    // открытая ревизия продолжается
    const sts = (await c.get('/api/stocktakes')).data;
    const open = sts.find((s: any) => s.status === 'open');
    expect(open.scans).toBe(4);
    const rep = (await c.get(`/api/stocktakes/${open.id}/report`)).data;
    expect(rep.unknown).toEqual([{ code: 'KN999999', count: 1 }]);
    expect((await c.post(`/api/stocktakes/${open.id}/scan`, { code: 'KN000002' })).data.count).toBe(2);
    // следующий код серии
    expect((await c.post('/api/records', { artist: 'Новая', qty: 0, album: 'A', price: 100, condition: 'VG/VG' })).data.id).toBe('KN000032');
    expect((await c.post('/api/records', { artist: 'Новая', qty: 0, series: 'SD', album: 'A', price: 100, condition: 'VG/VG' })).data.id).toBe('SD000011');
    // отчёт за прошлые месяцы строится
    const from = new Date(Date.now() - 70 * 864e5).toISOString().slice(0, 10), to = new Date().toISOString().slice(0, 10);
    const sales = (await c.get(`/api/sales?from=${from}&to=${to}`)).data;
    expect(sales.total.count).toBeGreaterThan(5);
    expect(await journalMismatches(env.db)).toEqual([]);
  });

  test('M-05 повторный перенос без --replace запрещён, с --replace даёт то же самое заново', async () => {
    await expect(migrate(env.ctx, legacy, { mode: 'apply' })).rejects.toThrow(/уже есть данные/);
    const r = await migrate(env.ctx, legacy, { mode: 'apply', replace: true });
    expect(r.ok, migrateText(r)).toBe(true);
    expect((await env.db.scanAll(T.migrations)).length, 'журнал переносов сохраняется').toBe(2);
    const c = new Client(env);
    expect((await c.post('/api/login', { login: 'roman', password: 'secret123' })).status).toBe(200);
    expect(await env.db.get(T.records, { id: 'KN000032' }), 'данные, созданные после первого переноса, стёрты').toBeNull();
    const again = await counts(env.db);
    const r2 = await migrate(env.ctx, legacy, { mode: 'apply', replace: true });
    expect(r2.ok).toBe(true);
    const third = await counts(env.db);
    expect({ ...third, k2_migrations: 0, k2_sessions: 0, k2_login_attempts: 0 }).toEqual({ ...again, k2_migrations: 0, k2_sessions: 0, k2_login_attempts: 0 });
  });

  test('M-06 старые таблицы в YDB (те же строки, другой источник): результат тот же', async () => {
    const tables: Record<string, Row[]> = {};
    for (const t of ['records', 'movements', 'users', 'stocktakes', 'scans', 'discogs', 'sessions', 'meta']) tables[t] = await legacy.readLegacy(t, [], {});
    const src = openMemory({ legacy: tables });
    const target = await makeEnv({ db: 'memory' });
    const a = await migrate(target.ctx, src, { mode: 'apply' });
    const b = await migrate(env.ctx, legacy, { mode: 'dry-run' });
    expect(a.ok).toBe(true);
    expect(a.checksums).toEqual(b.checksums);
    expect(a.migrated).toEqual(b.migrated);
    await target.close();
  });

  test('M-07 команда переноса из консоли: текст отчёта, источник — файл версии 1', async () => {
    const target = await makeEnv({ db: 'memory' });
    const r = await runAdmin(target.ctx, { action: 'migrate', mode: 'apply' }, { legacy: async () => openSqlite(legacyFile) }) as any;
    expect(r.ok).toBe(true);
    expect(r.text).toMatch(/ЗАПИСАНО/);
    expect(r.text).toMatch(/KN000020: по старому журналу/);
    const st = await runAdmin(target.ctx, { action: 'check' }, {}) as any;
    expect(st.ok, st.text).toBe(true);
    expect(st.text).toMatch(/Данные в порядке/);
    await target.close();
  });

  test('M-08 порядок записей одной миллисекунды сохраняется (номера из микросекунд версии 1)', async () => {
    const ms = await movementsOf(env.db, 'KN000005');
    const legacyIds = ms.filter(m => m.legacy_id != null).sort((x, y) => (x.id < y.id ? -1 : 1)).map(m => m.legacy_id!);
    expect(legacyIds).toEqual([...legacyIds].sort((x, y) => x - y));
  });
});
