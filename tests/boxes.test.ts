// Ящики (названия, пустые ящики) и очистка базы «с нуля».
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { makeEnv, addUser, Client, newRecord, type Env } from './helpers.js';
import { runAdmin } from '../src/server/admin.js';
import { checkData } from '../src/server/domain/check.js';
import { T } from '../src/server/db/schema.js';

let env: Env;
beforeEach(async () => { env = await makeEnv({ db: 'memory' }); await addUser(env, 'roman', { role: 'owner' }); });
afterEach(async () => { await env.close(); });

describe('Ящики', () => {
  test('BX-01 добавить пустой ящик, назвать, увидеть в списке и в синхронизации каталога; удалить можно только пустой', async () => {
    const c = new Client(env); await c.login('roman');
    expect((await c.post('/api/boxes', { box: ' 14 ', name: 'Рок, нижняя полка' })).status).toBe(200);
    expect((await c.post('/api/boxes', { box: '14', name: 'ещё раз' })).status, 'номер занят').toBe(409);
    expect((await c.post('/api/boxes', { box: '' })).status).toBe(400);
    await newRecord(c, { box: '3' });
    const list = (await c.get('/api/boxes')).data;
    expect(list.map((b: any) => [b.box, b.name, b.titles])).toEqual([['3', '', 1], ['14', 'Рок, нижняя полка', 0]]);

    const s1 = (await c.get('/api/catalog?since=0')).data;
    expect(s1.boxes).toEqual([{ box: '14', name: 'Рок, нижняя полка', kind: '' }]);
    const s2 = (await c.get(`/api/catalog?since=${s1.now}&epoch=${s1.epoch}&boxes=${s1.boxesVer}`)).data;
    expect(s2.boxes, 'без изменений названия не пересылаются').toBeUndefined();
    env.clock.advance(1000);
    expect((await c.post('/api/boxes/update', { box: '3', name: 'Джаз' })).status).toBe(200);
    const s3 = (await c.get(`/api/catalog?since=${s2.now}&epoch=${s2.epoch}&boxes=${s2.boxesVer}`)).data;
    expect(s3.boxes).toEqual(expect.arrayContaining([{ box: '3', name: 'Джаз', kind: '' }]));

    expect((await c.post('/api/boxes/delete', { box: '3' })).status, 'в ящике есть пластинка').toBe(409);
    expect((await c.post('/api/boxes/delete', { box: '14' })).status).toBe(200);
    expect((await c.get('/api/boxes')).data.map((b: any) => b.box)).toEqual(['3']);
  });
});

describe('Переименование ящика', () => {
  test('BX-02 одно название: все пластинки ящика переезжают; занятое название и ящик на ревизии — нельзя', async () => {
    const c = new Client(env); await c.login('roman');
    const a = await newRecord(c, { box: '3' }), b = await newRecord(c, { box: '3' }), x = await newRecord(c, { box: '5' });
    await c.post('/api/boxes/update', { box: '3', name: 'Рок' });   // название из прежней версии — заменится
    expect((await c.post('/api/boxes/rename', { box: '3', to: '5' })).status, 'название занято').toBe(409);
    const r = await c.post('/api/boxes/rename', { box: '3', to: 'Рок, нижняя полка' });
    expect(r.status).toBe(200);
    expect(r.data.moved).toBe(2);
    for (const id of [a.id, b.id]) expect((await c.get('/api/records/' + id)).data.box).toBe('Рок, нижняя полка');
    expect((await c.get('/api/records/' + x.id)).data.box).toBe('5');
    const list = (await c.get('/api/boxes')).data;
    expect(list.map((q: any) => [q.box, q.name, q.titles])).toEqual([['5', '', 1], ['Рок, нижняя полка', '', 2]]);
    expect((await c.post('/api/stocktakes', { box: '5' })).status).toBe(200);
    expect((await c.post('/api/boxes/rename', { box: '5', to: 'Джаз' })).status, 'ревизия по ящику').toBe(409);
    expect((await checkData(env.db, 'Asia/Tomsk')).problems).toEqual([]);
  });
});

describe('Очистка базы', () => {
  test('WP-01 стирает учёт, оставляет сотрудников и ящики; телефоны получают пустой каталог целиком', async () => {
    const c = new Client(env); await c.login('roman');
    await c.post('/api/boxes', { box: '7', name: 'Витрина' });
    const r = await newRecord(c, { box: '7', qty: 2 });
    await c.post(`/api/records/${r.id}/move`, { kind: 'sale', count: 1 });
    const s1 = (await c.get('/api/catalog?since=0')).data;
    expect(s1.records.length).toBe(1);

    await expect(runAdmin(env.ctx, { action: 'wipe' }, {})).rejects.toThrow(/СТЕРЕТЬ/);
    const w = await runAdmin(env.ctx, { action: 'wipe', confirm: 'СТЕРЕТЬ' }, {}) as any;
    expect(w.ok).toBe(true);
    expect(w.removed[T.records.name]).toBe(1);
    for (const t of [T.records, T.movements, T.ops, T.daily, T.barcodes]) expect((await env.db.scanAll(t)).length, t.name).toBe(0);
    expect((await env.db.scanAll(T.users)).length).toBe(1);
    expect((await env.db.scanAll(T.boxes)).length).toBe(1);

    // старая копия на телефоне: since и прежняя эпоха → ответ целиком (пустой), копию надо заменить
    const s2 = (await c.get(`/api/catalog?since=${s1.now}&epoch=${s1.epoch}&boxes=${s1.boxesVer}`)).data;
    expect(s2.full).toBe(true);
    expect(s2.records).toEqual([]);
    const s3 = (await c.get(`/api/catalog?since=${s2.now}&epoch=${s2.epoch}&boxes=${s2.boxesVer}`)).data;
    expect(s3.full, 'с новой эпохой — снова по изменениям').toBe(false);

    // вход сохранился, новые коды продолжают серию; с --reset-codes — с начала
    const n1 = await newRecord(c, {});
    expect(n1.id).not.toBe(r.id);
    await runAdmin(env.ctx, { action: 'wipe', confirm: 'СТЕРЕТЬ', resetCodes: true }, {});
    const n2 = await newRecord(c, {});
    expect(n2.id).toBe('KN000001');
    expect((await checkData(env.db, 'Asia/Tomsk')).problems).toEqual([]);
  });
});

describe('Типы ящиков', () => {
  test('BX-10 три типа: Мелодия, Зарубежные, Оценка; без выбора — по содержимому; тип меняется и переживает переименование', async () => {
    const c = new Client(env); await c.login('roman');
    await newRecord(c, { artist: 'Магомаев', album: 'Песни', country: 'СССР', box: '1' });
    await newRecord(c, { artist: 'Пугачёва', album: 'Зеркало души', country: 'USSR', box: '1' });
    await newRecord(c, { artist: 'Pink Floyd', album: 'The Wall', country: 'UK', box: '2' });
    const kinds = async () => Object.fromEntries((await c.get('/api/boxes')).data.map((b: any) => [b.box, [b.kind, b.kind_set]]));
    expect(await kinds()).toEqual({ 1: ['melodiya', false], 2: ['foreign', false] });
    expect((await c.post('/api/boxes', { box: '3', kind: 'appraisal' })).status).toBe(200);
    expect((await c.post('/api/boxes', { box: '4', kind: 'джаз' })).status).toBe(400);
    expect((await c.post('/api/boxes/update', { box: '2', kind: 'appraisal' })).data).toMatchObject({ kind: 'appraisal', name: '' });
    expect(await kinds()).toEqual({ 1: ['melodiya', false], 2: ['appraisal', true], 3: ['appraisal', true] });
    await c.post('/api/boxes/rename', { box: '2', to: '20' });
    expect((await kinds())['20']).toEqual(['appraisal', true]);
    // телефоны получают тип вместе с названиями ящиков
    expect((await c.get('/api/catalog?since=0&epoch=&boxes=')).data.boxes).toEqual(expect.arrayContaining([{ box: '20', name: '', kind: 'appraisal' }, { box: '3', name: '', kind: 'appraisal' }]));
  });
});

describe('Переход на три ящика', () => {
  test('BX-11 план ничего не меняет; перенос: каждая пластинка по своим данным, «Оценка» — из отмеченных ящиков, проданные и без ящика тоже; старые ящики удалены; повтор — без изменений; только владелец; не во время ревизии', async () => {
    const c = new Client(env); await c.login('roman');
    await addUser(env, 'anya', { role: 'seller' });
    const s = new Client(env); await s.login('anya');
    const a = await newRecord(c, { artist: 'Магомаев', country: 'СССР', box: '1', qty: 2 });
    const b = await newRecord(c, { artist: 'Queen', country: 'UK', box: '1' });
    const sold = await newRecord(c, { artist: 'Пугачёва', country: 'USSR', box: '2', qty: 1 });
    expect((await c.post('/api/moves', { kind: 'sale', source: 'shop', items: [{ id: sold.id, count: 1, price: 500 }] })).status).toBe(200);
    const nobox = await newRecord(c, { artist: 'Без ящика', country: 'Germany' });
    const appr = await newRecord(c, { artist: 'Неоценённая', country: 'СССР', box: 'Оц' });
    await c.post('/api/boxes', { box: 'Оц', kind: 'appraisal' });
    await c.post('/api/boxes', { box: 'Пустой', name: 'старый' });
    const plan = (await c.get('/api/boxes/merge')).data;
    expect(plan).toMatchObject({ moving: 5, busy: false });
    expect(plan.targets).toEqual([
      { box: 'Мелодия', titles: 2, copies: 2 }, { box: 'Зарубежные', titles: 2, copies: 2 }, { box: 'Оценка', titles: 1, copies: 1 },
    ]);
    expect(plan.old.map((o: any) => o.box)).toEqual(['1', '2', 'Оц', 'Пустой']);
    expect((await c.get('/api/records/' + a.id)).data.box, 'план ничего не меняет').toBe('1');
    expect((await s.post('/api/boxes/merge', {})).status).toBe(403);
    const st = (await c.post('/api/stocktakes', { box: '1' })).data;
    expect((await c.get('/api/boxes/merge')).data.busy).toBe(true);
    expect((await c.post('/api/boxes/merge', {})).status, 'идёт ревизия').toBe(409);
    await c.post(`/api/stocktakes/${st.id}/cancel`, {});
    const r = await c.post('/api/boxes/merge', {});
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toMatchObject({ moved: { 'Мелодия': 2, 'Зарубежные': 2, 'Оценка': 1 }, removed: 4 });
    const box = async (id: string) => (await c.get('/api/records/' + id)).data.box;
    expect([await box(a.id), await box(b.id), await box(sold.id), await box(nobox.id), await box(appr.id)]).toEqual(['Мелодия', 'Зарубежные', 'Мелодия', 'Зарубежные', 'Оценка']);
    expect((await c.get('/api/records/' + a.id)).data.qty, 'остатки не трогаем').toBe(2);
    const boxes = (await c.get('/api/boxes')).data;
    expect(boxes.map((x: any) => [x.box, x.kind, x.kind_set])).toEqual(expect.arrayContaining([['Мелодия', 'melodiya', true], ['Зарубежные', 'foreign', true], ['Оценка', 'appraisal', true]]));
    expect(boxes).toHaveLength(3);
    expect((await c.get('/api/boxes/merge')).data).toMatchObject({ moving: 0, old: [] });
    expect((await c.post('/api/boxes/merge', {})).data.removed).toBe(0);
    expect((await checkData(env.db, 'Asia/Tomsk')).problems).toEqual([]);
  });
});
