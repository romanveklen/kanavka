// Перевод пластинок между Канавкой (KN) и Стереоделом (SD).
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { makeEnv, addUser, Client, newRecord, journalMismatches, dbRecord, movementsOf, type Env } from './helpers.js';
import { checkData } from '../src/server/domain/check.js';

let env: Env, c: Client;
beforeAll(async () => {
  env = await makeEnv({ db: 'occ' });
  await addUser(env, 'roman', { role: 'owner' });
  await addUser(env, 'masha', { role: 'seller' });
  c = new Client(env); await c.login('roman');
});
afterAll(async () => { await env.close(); });

describe('Перевод Канавка ↔ Стереодело', () => {
  test('TR-01 новый код в другой серии, остаток журналом, штрихкоды и релиз переходят, старая наклейка ведёт на новую', async () => {
    const a = await newRecord(c, { artist: 'Кино', album: 'Группа крови', qty: 3, barcodes: '4607062130155', box: '2', media: '2LP' });
    expect((await c.post(`/api/records/${a.id}/move`, { kind: 'sale', price: 1000, count: 1 })).status).toBe(200);
    const sd0 = await newRecord(c, { artist: 'Уже в SD', series: 'SD' });
    const r = await c.post('/api/transfer', { ids: [a.id] });
    expect(r.status).toBe(200);
    const to = r.data.moved[0].to;
    expect(to).toMatch(/^SD\d+$/);
    expect(to).not.toBe(sd0.id);
    expect(r.data.moved[0]).toMatchObject({ from: a.id, qty: 2 });
    const old = await dbRecord(env.db, a.id), neu = await dbRecord(env.db, to);
    expect(old).toMatchObject({ qty: 0, archived: true, moved_to: to, barcodes: [] });
    expect(neu).toMatchObject({ qty: 2, archived: false, artist: 'Кино', box: '2', media: '2LP', barcodes: ['4607062130155'], price: 1000, condition: 'VG/VG' });
    expect((await movementsOf(env.db, to)).map(m => [m.kind, m.delta])).toEqual([['transfer', 2]]);
    expect((await movementsOf(env.db, a.id)).map(m => m.kind).sort()).toEqual(['receipt', 'sale', 'transfer']);
    // штрихкод с конверта и старая наклейка находят новую карточку
    expect((await c.get('/api/scan/4607062130155')).data.record.id).toBe(to);
    const s = (await c.get('/api/scan/' + a.id)).data;
    expect(s).toMatchObject({ kind: 'record', moved_from: a.id });
    expect(s.record.id).toBe(to);
    expect((await checkData(env.db, 'Asia/Tomsk')).problems).toEqual([]);
    expect(await journalMismatches(env.db)).toEqual([]);
    // перевод отменяется только обратным переводом
    const mv = (await movementsOf(env.db, to))[0];
    expect((await c.post(`/api/movements/${mv.id}/undo`)).status).toBe(400);
    expect((await c.post('/api/transfer', { ids: [a.id] })).status, 'уже переведена').toBe(400);
  });

  const today = () => new Date(env.clock.now() + 7 * 3600e3).toISOString().slice(0, 10);
  test('TR-02 обратно и пачкой: KN и SD вперемешку, повтор той же операции не задваивает, продажи остаются за прежним владельцем', async () => {
    const k = await newRecord(c, { artist: 'K1', qty: 1 });
    const s = await newRecord(c, { artist: 'S1', qty: 2, series: 'SD' });
    const z = await newRecord(c, { artist: 'Z0', qty: 0 });
    await c.post(`/api/records/${s.id}/move`, { kind: 'sale', price: 1000, count: 1 });
    const before = (await c.get(`/api/moves/report?from=${today()}&to=${today()}`)).data;
    const op = 'transfer-op-0001';
    const r1 = await c.post('/api/transfer', { ids: [k.id, s.id, z.id, k.id] }, { 'idempotency-key': op });
    expect(r1.status).toBe(200);
    expect(r1.data.moved.map((x: any) => [x.from.slice(0, 2), x.to.slice(0, 2), x.qty])).toEqual([['KN', 'SD', 1], ['SD', 'KN', 1], ['KN', 'SD', 0]]);
    const r2 = await c.post('/api/transfer', { ids: [k.id, s.id, z.id, k.id] }, { 'idempotency-key': op });
    expect(r2.data.moved).toEqual(r1.data.moved);
    const zz = await dbRecord(env.db, r1.data.moved[2].to);
    expect(zz).toMatchObject({ qty: 0, archived: false });
    // выручка по владельцам — как была: продажа SD осталась за Стереоделом
    const after = (await c.get(`/api/moves/report?from=${today()}&to=${today()}`)).data;
    const rev = (x: any) => Object.fromEntries(x.byOwner.map((o: any) => [o.owner, o.revenue]));
    expect(rev(after)).toEqual(rev(before));
    expect(after.kinds.some((x: any) => x.kind === 'transfer' && x.name === 'Перевод')).toBe(true);
    // и обратно: та же пластинка снова получает новый код в своей прежней серии
    const back = await c.post('/api/transfer', { ids: [r1.data.moved[0].to] });
    expect(back.data.moved[0].to).toMatch(/^KN/);
    expect(back.data.moved[0].to).not.toBe(k.id);
    expect((await checkData(env.db, 'Asia/Tomsk')).problems).toEqual([]);
  });

  test('TR-03 только владелец; пустой список и неизвестный код — понятные ошибки', async () => {
    const m = new Client(env); await m.login('masha');
    const x = await newRecord(c, { artist: 'X', qty: 1 });
    expect((await m.post('/api/transfer', { ids: [x.id] })).status).toBe(403);
    expect((await c.post('/api/transfer', { ids: [] })).data.error).toMatch(/Добавьте/);
    expect((await c.post('/api/transfer', { ids: ['KN999999'] })).status).toBe(404);
  });
});
