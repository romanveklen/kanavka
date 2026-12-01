// API: каждый адрес, вход, роли, ошибки проверки, базовая безопасность, повтор операций.
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import ExcelJS from 'exceljs';
import { makeEnv, addUser, Client, journalMismatches, newRecord, hasCyr, today, dbRecord, type Env } from './helpers.js';
import { T } from '../src/server/db/schema.js';

let env: Env, c: Client;
beforeAll(async () => {
  env = await makeEnv({ db: 'sqlite' });
  await addUser(env, 'roman', { name: 'Роман', role: 'owner' });
  await addUser(env, 'masha', { name: 'Маша' });
  c = new Client(env); await c.login('roman');
});
afterAll(() => env.close());

const anon = () => new Client(env);

// Все защищённые адреса API (метод, путь)
const PROTECTED: [string, string][] = [
  ['POST', '/api/logout'], ['GET', '/api/me'], ['POST', '/api/me/password'], ['GET', '/api/users'], ['POST', '/api/users'],
  ['POST', '/api/users/masha'], ['GET', '/api/catalog'], ['GET', '/api/records'], ['GET', '/api/records/KN000001'], ['GET', '/api/lookup/KN000001'],
  ['GET', '/api/scan/KN000001'], ['POST', '/api/records'], ['PATCH', '/api/records/KN000001'], ['POST', '/api/records/KN000001/move'],
  ['POST', '/api/moves'], ['POST', '/api/movements/x/undo'], ['DELETE', '/api/movements/1'], ['GET', '/api/receipts/x'], ['POST', '/api/receipts/x/undo'],
  ['POST', '/api/records/KN000001/archive'], ['GET', '/api/movements'], ['GET', '/api/boxes'], ['GET', '/api/stats'],
  ['GET', '/api/discogs/search?q=x'], ['POST', '/api/records/KN000001/discogs'], ['DELETE', '/api/records/KN000001/discogs'],
  ['GET', '/api/discogs/barcode/5099902987613'], ['POST', '/api/records/from-discogs'],
  ['GET', '/api/discogs/queue'], ['GET', '/api/stocktakes'], ['POST', '/api/stocktakes'], ['GET', '/api/stocktakes/1'],
  ['POST', '/api/stocktakes/1/scan'], ['DELETE', '/api/stocktakes/1/scans/1'], ['GET', '/api/stocktakes/1/report'],
  ['POST', '/api/stocktakes/1/apply'], ['POST', '/api/stocktakes/1/cancel'], ['GET', '/api/sales?from=2026-01-01&to=2026-01-31'],
  ['GET', '/api/moves/report?from=2026-01-01&to=2026-01-31'], ['GET', '/api/sales.xlsx?from=2026-01-01&to=2026-01-31'],
  ['GET', '/api/moves.xlsx?from=2026-01-01&to=2026-01-31'], ['POST', '/api/labels'], ['POST', '/api/import/preview'],
  ['POST', '/api/import/apply'], ['GET', '/api/export.xlsx'], ['GET', '/api/nonexistent'],
];

describe('A-01 авторизация', () => {
  test('все адреса API без входа отвечают 401', async () => {
    const a = anon(), bad: string[] = [];
    for (const [m, p] of PROTECTED) {
      const r = await a.req(m, p, m === 'GET' || m === 'DELETE' ? undefined : {});
      if (r.status !== 401) bad.push(`${m} ${p} → ${r.status}`);
    }
    expect(bad).toEqual([]);
  });
  test('/healthz и файлы приложения открыты, любой путь не из /api отдаёт приложение', async () => {
    const a = anon();
    expect((await a.get('/healthz')).status).toBe(200);
    const idx = await a.get('/');
    expect(idx.status).toBe(200);
    const html = idx.data.toString();
    expect(html).toMatch(/<title>Канавка/);
    expect((await a.get('/scan')).status).toBe(200);
    const assets = html.match(/assets\/[^"]+/g) || [];
    expect(assets.length).toBeGreaterThan(1);
    for (const asset of assets) {
      const r = await a.get('/' + asset);
      expect(r.status, asset).toBe(200);
      expect(r.headers.get('cache-control')).toMatch(/immutable/);
    }
    expect((await a.get('/sw.js')).headers.get('cache-control')).toBe('no-cache');
    expect((await a.get('/assets/nope.js')).status).toBe(404);
    expect((await a.get('/../../etc/passwd')).status).not.toBe(500);
  });
  test('неверный пароль — 401, неизвестный логин — 401 с тем же текстом', async () => {
    const r1 = await new Client(env, '10.9.0.1').post('/api/login', { login: 'roman', password: 'nope' });
    const r2 = await new Client(env, '10.9.0.2').post('/api/login', { login: 'nobody', password: 'nope' });
    expect(r1.status).toBe(401); expect(r2.status).toBe(401);
    expect(r1.data.error).toBe(r2.data.error);
  });
  test('cookie: HttpOnly, SameSite=Lax, Secure', async () => {
    const r = await anon().post('/api/login', { login: 'masha', password: 'secret123' });
    const sc = r.headers.getSetCookie().join(';');
    expect(sc).toMatch(/HttpOnly/i); expect(sc).toMatch(/SameSite=Lax/i); expect(sc).toMatch(/Secure/i);
  });
  test('после выхода сессия недействительна; в базе хранится только хеш токена', async () => {
    const a = anon(); await a.login('masha');
    const token = a.cookie.split('=')[1];
    const sessions = await env.db.scanAll(T.sessions);
    expect(JSON.stringify(sessions)).not.toContain(token);
    const saved = a.cookie;
    expect((await a.post('/api/logout')).status).toBe(200);
    a.cookie = saved;
    expect((await a.get('/api/me')).status).toBe(401);
  });
  test('логин регистронезависимый, пробелы обрезаются', async () => {
    expect((await anon().post('/api/login', { login: '  MASHA ', password: 'secret123' })).status).toBe(200);
  });
  test('запрос записи с чужого сайта (Origin) отклоняется', async () => {
    const r = await c.post('/api/records', { artist: 'X', album: 'A', price: 100, condition: 'VG/VG' }, { origin: 'https://evil.example' });
    expect(r.status).toBe(403);
    expect(hasCyr(r.data.error)).toBe(true);
    expect((await c.post('/api/stats', {}, { origin: 'https://kanavka.test' })).status).toBe(404);
  });
});

describe('A-02 защита входа', () => {
  test('после 10 неудачных попыток — 429, и на правильный пароль тоже', async () => {
    const a = new Client(env, '203.0.113.7');
    let last;
    for (let i = 0; i < 11; i++) last = await a.post('/api/login', { login: 'masha', password: 'bad' });
    expect(last!.status).toBe(429);
    expect(hasCyr(last!.data.error)).toBe(true);
    expect((await new Client(env, '203.0.113.8').post('/api/login', { login: 'masha', password: 'secret123' })).status, 'счётчик по логину').toBe(429);
    env.clock.advance(16 * 60e3);
    expect((await new Client(env, '203.0.113.8').post('/api/login', { login: 'masha', password: 'secret123' })).status, 'через 15 минут снова можно').toBe(200);
  });
  test('ограничение нельзя обойти подменой X-Forwarded-For', async () => {
    const a = new Client(env, '198.51.100.77');
    let last;
    for (let i = 0; i < 31; i++) last = await a.post('/api/login', { login: 'user' + i, password: 'bad' }, { 'x-forwarded-for': `198.51.100.${i}, 203.0.113.50` });
    expect(last!.status, 'адрес берётся от шлюза, а не из заголовка').toBe(429);
  });
  test('время ответа не выдаёт, существует ли логин', async () => {
    const time = async (login: string, i: number) => {
      const t = process.hrtime.bigint();
      await new Client(env, `192.0.2.${i}`).post('/api/login', { login, password: 'wrong-password' });
      return Number(process.hrtime.bigint() - t) / 1e6;
    };
    const avg = async (l: string, base: number) => { let s = 0; for (let i = 0; i < 5; i++) s += await time(l, base + i); return s / 5; };
    const known = await avg('roman', 10), unknown = await avg('no-such-user', 20);
    expect(known / Math.max(unknown, 0.1), `существующий ${known.toFixed(1)} мс, несуществующий ${unknown.toFixed(1)} мс`).toBeLessThan(3);
    expect(unknown / Math.max(known, 0.1)).toBeLessThan(3);
  });
});

describe('A-03 сотрудники, пароли, роли', () => {
  test('создание: проверки логина, пароля (от 8 символов), дубля', async () => {
    expect((await c.post('/api/users', { login: 'Ы', password: 'secret123' })).status).toBe(400);
    expect((await c.post('/api/users', { login: 'petya', password: '1234567' })).status).toBe(400);
    expect((await c.post('/api/users', { login: 'petya', name: 'Петя', password: 'secret123' })).status).toBe(200);
    expect((await c.post('/api/users', { login: 'PETYA', password: 'secret123' })).status).toBe(409);
    const list = (await c.get('/api/users')).data;
    expect(list.some((u: any) => u.login === 'petya' && u.name === 'Петя' && u.role === 'seller')).toBe(true);
    expect(JSON.stringify(list)).not.toContain('pass_hash');
  });
  test('отключение: себя нельзя, другой сразу теряет доступ', async () => {
    expect((await c.post('/api/users/roman', { disabled: true })).status).toBe(400);
    const p = anon(); await p.login('petya');
    expect((await c.post('/api/users/petya', { disabled: true })).status).toBe(200);
    expect((await p.get('/api/me')).status).toBe(401);
    expect((await new Client(env, '10.1.1.1').post('/api/login', { login: 'petya', password: 'secret123' })).status).toBe(401);
    expect((await c.post('/api/users/petya', { disabled: false })).status).toBe(200);
    expect((await c.post('/api/users/nobody', { disabled: true })).status).toBe(404);
  });
  test('новый пароль другому: от 8 символов; свой — только через «Сменить пароль»', async () => {
    expect((await c.post('/api/users/petya', { password: '123' })).status).toBe(400);
    expect((await c.post('/api/users/roman', { password: 'newpass12' })).status).toBe(400);
    expect((await c.post('/api/users/petya', { password: 'newpass12' })).status).toBe(200);
    expect((await new Client(env, '10.1.1.2').post('/api/login', { login: 'petya', password: 'newpass12' })).status).toBe(200);
  });
  test('смена своего пароля: проверка текущего и длины', async () => {
    const m = anon(); await m.login('masha');
    expect((await m.post('/api/me/password', { current: 'bad', next: 'newpass12' })).status).toBe(400);
    expect((await m.post('/api/me/password', { current: 'secret123', next: '1' })).status).toBe(400);
    expect((await m.post('/api/me/password', { current: 'secret123', next: 'secret456' })).status).toBe(200);
    expect((await m.get('/api/me')).status, 'текущий телефон остаётся в приложении').toBe(200);
  });
  test('после смены пароля другие входы этого сотрудника сбрасываются', async () => {
    const phone1 = anon(), phone2 = anon();
    await phone1.login('masha', 'secret456'); await phone2.login('masha', 'secret456');
    expect((await phone1.post('/api/me/password', { current: 'secret456', next: 'secret789' })).status).toBe(200);
    expect((await phone2.get('/api/me')).status).toBe(401);
  });
  test('R-01 продавец не управляет сотрудниками, не загружает Excel, не применяет ревизию', async () => {
    const s = anon(); await s.login('masha', 'secret789');
    expect((await s.get('/api/me')).data.role).toBe('seller');
    expect((await s.get('/api/users')).status).toBe(403);
    expect((await s.post('/api/users', { login: 'vasya', password: 'secret123' })).status).toBe(403);
    expect((await s.post('/api/users/petya', { disabled: true })).status).toBe(403);
    const st = (await s.post('/api/stocktakes', {})).data;
    expect((await s.post(`/api/stocktakes/${st.id}/scan`, { code: 'KN1' })).status, 'сканировать может').toBe(200);
    expect((await s.post(`/api/stocktakes/${st.id}/apply`, {})).status).toBe(403);
    expect((await s.post(`/api/stocktakes/${st.id}/cancel`, {})).status).toBe(403);
    const fd = new FormData(); fd.append('file', new Blob(['x']), 'x.xlsx');
    expect((await s.req('POST', '/api/import/apply', fd)).status).toBe(403);
    expect((await c.post(`/api/stocktakes/${st.id}/cancel`, {})).status).toBe(200);
  });
  test('R-02 смена роли: владелец назначает владельца; последнего владельца не убрать', async () => {
    expect((await c.post('/api/users/roman', { role: 'seller' })).status).toBe(400);
    const p = anon(); await p.login('petya', 'newpass12');
    expect((await c.post('/api/users/petya', { role: 'owner' })).status).toBe(200);
    expect((await p.get('/api/me')).status, 'после смены роли нужно войти заново').toBe(401);
    await p.login('petya', 'newpass12');
    expect((await p.get('/api/users')).status).toBe(200);
    expect((await p.post('/api/users/petya', { role: 'seller' })).status).toBe(400);
    expect((await c.post('/api/users/petya', { role: 'seller' })).status).toBe(200);
  });
});

describe('A-04 пластинки: создание, правка, поиск', () => {
  test('создание: исполнитель обязателен, код по серии, ручной код — только KN/SD', async () => {
    expect((await c.post('/api/records', { album: 'X' })).status).toBe(400);
    const a = await newRecord(c, { artist: 'Björk', album: 'Debut', qty: 2, box: '1', price: 1500 });
    expect(a.id).toBe('KN000001'); expect(a.qty).toBe(2); expect(a.owner).toBe('KN');
    const b = await newRecord(c, { artist: 'Кино', album: 'Группа крови', series: 'SD', box: '2', price: 3000, barcodes: '4600317000012' });
    expect(b.id).toBe('SD000001'); expect(b.owner).toBe('SD');
    expect((await c.post('/api/records', { artist: 'X', id: '123', album: 'A', price: 100, condition: 'VG/VG' })).status).toBe(400);
    expect((await c.post('/api/records', { artist: 'X', id: 'КН000001', album: 'A', price: 100, condition: 'VG/VG' })).status, 'кириллический дубль кода').toBe(409);
    // при создании обязательны исполнитель, альбом и цена
    expect((await c.post('/api/records', { artist: 'NoAlbum', price: 100, condition: 'VG/VG' })).data.error).toMatch(/альбом/);
    expect((await c.post('/api/records', { artist: 'NoPrice', album: 'A', condition: 'VG/VG' })).data.error).toMatch(/цену/);
    expect((await c.post('/api/records', { artist: 'NoPrice', album: 'A', price: '', condition: 'VG/VG' })).status).toBe(400);
    expect((await c.post('/api/records', { artist: 'NoCond', album: 'A', price: 100 })).data.error).toMatch(/состояние/);
    expect((await c.post('/api/records', { artist: 'HalfCond', album: 'A', price: 100, condition: 'NM' })).data.error, 'нужны обе оценки').toMatch(/конверта/);
    expect((await c.post('/api/records', { artist: 'BadCond', album: 'A', price: 100, condition: 'хорошее/VG' })).status).toBe(400);
    // пластинка без цены (цену стёрли правкой) — продавать нельзя, см. ниже
    const z0 = await newRecord(c, { artist: 'Zero', qty: 0, price: 100 });
    const z = (await c.patch('/api/records/' + z0.id, { price: '' })).data;
    expect(z.qty).toBe(0);
    expect(z.price).toBeNull();
  });
  test('правка не меняет остаток; пустой исполнитель — 400', async () => {
    expect((await c.patch('/api/records/KN000001', { artist: '' })).status).toBe(400);
    expect((await c.patch('/api/records/KN000001', { qty: 99, price: 1600 })).data.qty).toBe(2);
    expect((await c.patch('/api/records/KN000001', { price: 'abc' })).status).toBe(400);
    expect((await c.patch('/api/records/NOPE', { price: 1 })).status).toBe(404);
  });
  test('правка: цена и год в разумных пределах', async () => {
    const v = await newRecord(c, { artist: 'Validation', qty: 0, box: 'V' });
    expect((await c.patch(`/api/records/${v.id}`, { price: -500 })).status).toBe(400);
    expect((await c.patch(`/api/records/${v.id}`, { year: 99999 })).status).toBe(400);
    expect((await c.patch(`/api/records/${v.id}`, { artist: 'x'.repeat(301) })).status).toBe(400);
  });
  test('поиск: код, русская К, штрихкод, текст, фильтры', async () => {
    const q = async (s: string) => (await c.get('/api/records?stock=all&q=' + encodeURIComponent(s))).data.items.map((r: any) => r.id);
    expect(await q('KN000001')).toEqual(['KN000001']);
    expect(await q('кн000001')).toEqual(['KN000001']);
    expect(await q('4600317000012')).toEqual(['SD000001']);
    expect(await q('björk')).toEqual(['KN000001']);
    expect((await c.get('/api/records?stock=all&owner=SD')).data.items.map((r: any) => r.id)).toEqual(['SD000001']);
    expect((await c.get('/api/records?stock=out')).data.items.some((r: any) => r.id === 'KN000002')).toBe(true);
    expect((await c.get('/api/records?stock=all&price=none')).data.items.every((r: any) => r.price == null)).toBe(true);
    expect((await c.get('/api/records?stock=all&box=2')).data.items.map((r: any) => r.id)).toEqual(['SD000001']);
    const page = (await c.get('/api/records?stock=all&box=1&limit=1&offset=0')).data;
    expect(page.items.length).toBe(1); expect(page.total).toBe(1);
  });
  test('карточка, lookup, scan', async () => {
    const r = (await c.get('/api/records/KN000001')).data;
    expect(r.movements.length).toBe(1); expect(r.movements[0].kind).toBe('receipt'); expect(r.movements[0].qty_after).toBe(2);
    expect((await c.get('/api/records/kn000001')).status).toBe(200);
    expect((await c.get('/api/records/KN999999')).status).toBe(404);
    expect((await c.get('/api/lookup/4600317000012')).data.id).toBe('SD000001');
    expect((await c.get('/api/lookup/KN999999')).status).toBe(404);
    expect((await c.get('/api/scan/' + encodeURIComponent('ЛТ000001'))).data.kind).toBe('record');
    expect((await c.get('/api/scan/4600317000012')).data.kind).toBe('record');
    const none = (await c.get('/api/scan/5099902987613')).data;
    expect(none.kind).toBe('none'); expect(hasCyr(none.reason)).toBe(true);
    expect((await c.get('/api/scan/XX1')).data.kind).toBe('none');
  });
  test('каталог для телефона: всё сразу, потом только изменённое', async () => {
    const full = (await c.get('/api/catalog?since=0')).data;
    expect(full.full).toBe(true);
    expect(full.records.length).toBeGreaterThanOrEqual(4);
    env.clock.advance(10 * 60e3);
    const t = env.clock.now();
    await c.patch('/api/records/SD000001', { notes: 'изменено' });
    const inc = (await c.get('/api/catalog?since=' + t)).data;
    expect(inc.full).toBe(false);
    expect(inc.records.map((r: any) => r.id)).toEqual(['SD000001']);
    expect(inc.now).toBeGreaterThanOrEqual(t);
  });
});

describe('A-05 операции с остатком', () => {
  test('продажа: цена обязательна, остаток не уходит в минус', async () => {
    const z = (await c.get('/api/records?stock=all&q=Zero')).data.items[0];
    await c.post(`/api/records/${z.id}/move`, { kind: 'receipt', count: 1 });
    expect((await c.post(`/api/records/${z.id}/move`, { kind: 'sale' })).status).toBe(400);
    expect((await c.post('/api/records/KN000001/move', { kind: 'sale', count: 5 })).status).toBe(409);
    const ok = await c.post('/api/records/KN000001/move', { kind: 'sale', price: 1400, source: 'avito' });
    expect(ok.status).toBe(200); expect(ok.data.qty).toBe(1); expect(ok.data.receipt).toBeTruthy();
    expect((await c.post('/api/records/KN000001/move', { kind: 'fly' })).status).toBe(400);
  });
  test('приход, списание, исправление количества', async () => {
    expect((await c.post('/api/records/KN000001/move', { kind: 'receipt', count: 2 })).data.qty).toBe(3);
    expect((await c.post('/api/records/KN000001/move', { kind: 'writeoff', note: 'брак' })).data.qty).toBe(2);
    expect((await c.post('/api/records/KN000001/move', { kind: 'adjust', setQty: 5 })).data.qty).toBe(5);
    expect((await c.post('/api/records/KN000001/move', { kind: 'adjust', setQty: 5 })).data.mid, 'без изменения — без записи').toBeNull();
    expect((await c.post('/api/records/KN000001/move', { kind: 'adjust', setQty: -1 })).status).toBe(400);
    expect((await c.post('/api/records/KN000001/move', { kind: 'adjust', setQty: 'x' })).status).toBe(400);
  });
  test('количество в операции ограничено разумным числом', async () => {
    const v = await newRecord(c, { artist: 'Huge', qty: 0, box: 'V' });
    expect((await c.post(`/api/records/${v.id}/move`, { kind: 'receipt', count: 1e9 })).status).toBe(400);
    expect((await c.post(`/api/records/${v.id}/move`, { kind: 'receipt', count: 1.5 })).status).toBe(200);
  });
  test('накопитель: проверки и «всё или ничего»', async () => {
    expect((await c.post('/api/moves', { kind: 'fly', items: [{ id: 'KN000001' }] })).status).toBe(400);
    expect((await c.post('/api/moves', { kind: 'sale', items: [] })).status).toBe(400);
    expect((await c.post('/api/moves', { kind: 'sale', items: Array(301).fill({ id: 'KN000001', price: 1 }) })).status).toBe(400);
    expect((await c.post('/api/moves', { kind: 'sale', items: [{ id: 'NOPE', price: 1 }] })).status).toBe(404);
    const before = (await c.get('/api/records/SD000001')).data.qty;
    const r = await c.post('/api/moves', { kind: 'sale', items: [{ id: 'SD000001', price: 3000 }, { id: 'KN000001', count: 500, price: 1 }] });
    expect(r.status).toBe(409);
    expect((await c.get('/api/records/SD000001')).data.qty).toBe(before);
    const ok = await c.post('/api/moves', { kind: 'sale', source: 'fair', items: [{ id: 'KN000001', price: 1500 }, { id: 'kn000001', price: 1500 }] });
    expect(ok.status).toBe(200); expect(ok.data.positions).toBe(1); expect(ok.data.copies).toBe(2);
  });
  test('журнал, чек, возврат, отмена', async () => {
    const sales = (await c.get('/api/movements?kind=sale')).data;
    expect(sales.length).toBeGreaterThanOrEqual(2);
    const key = sales[0].rkey;
    const rc = (await c.get('/api/receipts/' + key)).data;
    expect(rc.source_name).toBe('Ярмарка'); expect(rc.total.count).toBe(2);
    expect((await c.post('/api/records/KN000001/move', { kind: 'return', receipt: key, count: 3 })).status).toBe(409);
    expect((await c.post('/api/records/KN000001/move', { kind: 'return', receipt: key, count: 1, note: 'царапина' })).status).toBe(200);
    const undo1 = await c.post(`/api/receipts/${key}/undo`);
    expect(undo1.status, 'после возврата чек не отменяется').toBe(400);
    expect(undo1.data.error).toMatch(/возврат/);
    expect((await c.get('/api/receipts/999')).status).toBe(404);
    const ret = (await c.get('/api/movements?kind=return')).data[0];
    expect((await c.del('/api/movements/' + ret.id)).status).toBe(200);
    expect((await c.del('/api/movements/' + ret.id)).status, 'второй раз — уже отменено').toBe(409);
    expect((await c.post(`/api/receipts/${key}/undo`)).status).toBe(200);
    expect((await c.post(`/api/receipts/${key}/undo`)).status).toBe(409);
    const after = (await c.get('/api/receipts/' + key)).data;
    expect(after.status).toBe('cancelled'); expect(after.canUndo).toBe(false);
    expect((await c.del('/api/movements/123')).status).toBe(404);
    expect((await c.get('/api/records/KN000001')).data.movements.find((m: any) => m.kind === 'receipt')).toBeTruthy();
  });
  test('отмена — только за последние сутки', async () => {
    const r = await newRecord(c, { artist: 'Old', qty: 1, price: 10 });
    const sale = (await c.post(`/api/records/${r.id}/move`, { kind: 'sale' })).data;
    env.clock.advance(25 * 3600e3);
    const u = await c.post(`/api/receipts/${sale.receipt}/undo`);
    expect(u.status).toBe(400); expect(u.data.error).toMatch(/последние сутки/);
    expect((await c.get(`/api/receipts/${sale.receipt}`)).data.canUndo).toBe(false);
    expect((await c.post(`/api/records/${r.id}/move`, { kind: 'return' })).status, 'возврат можно и позже').toBe(200);
  });
  test('архив: только без остатка; скрыт из каталога; приход возвращает', async () => {
    expect((await c.post('/api/records/KN000001/archive', { archived: true })).status).toBe(400);
    const z = (await c.get('/api/records?stock=all&q=Zero')).data.items[0];
    await c.post(`/api/records/${z.id}/move`, { kind: 'writeoff' });
    expect((await c.post(`/api/records/${z.id}/archive`, { archived: true })).data.archived).toBe(true);
    expect((await c.get('/api/records?stock=all')).data.items.some((r: any) => r.id === z.id)).toBe(false);
    expect((await c.get('/api/records?stock=archived')).data.items.some((r: any) => r.id === z.id)).toBe(true);
    await c.post(`/api/records/${z.id}/move`, { kind: 'receipt' });
    expect((await c.get('/api/records?stock=all')).data.items.some((r: any) => r.id === z.id)).toBe(true);
    expect((await c.post(`/api/records/${z.id}/archive`, { archived: false })).data.archived).toBe(false);
  });
  test('после всех операций остаток сходится с журналом', async () => {
    expect(await journalMismatches(env.db)).toEqual([]);
  });
});

describe('A-11 повтор операции с тем же номером', () => {
  test('одна и та же продажа дважды — одна запись; другой запрос с тем же номером — 409', async () => {
    const r = await newRecord(c, { artist: 'Idem', qty: 5, price: 100 });
    const h = { 'idempotency-key': '9b2e8c1e-1111-4a5a-9d0e-000000000001' };
    const a = await c.post(`/api/records/${r.id}/move`, { kind: 'sale' }, h);
    const b = await c.post(`/api/records/${r.id}/move`, { kind: 'sale' }, h);
    expect(a.status).toBe(200); expect(b.status).toBe(200);
    expect(b.data).toEqual(a.data);
    expect((await dbRecord(env.db, r.id)).qty).toBe(4);
    const x = await c.post(`/api/records/${r.id}/move`, { kind: 'sale', count: 2 }, h);
    expect(x.status).toBe(409); expect(x.data.error).toMatch(/с другими данными/);
    expect((await c.post('/api/moves', { kind: 'sale', items: [{ id: r.id }] }, { 'idempotency-key': 'bad key' })).status).toBe(400);
  });
});

describe('A-06 Discogs без токена', () => {
  test('поиск и привязка отвечают понятной ошибкой 503', async () => {
    expect((await c.get('/api/discogs/search')).status).toBe(400);
    const s = await c.get('/api/discogs/search?q=bjork');
    expect(s.status).toBe(503); expect(hasCyr(s.data.error)).toBe(true);
    expect((await c.post('/api/records/KN000001/discogs', { releaseId: 1 })).status).toBe(503);
    expect((await c.post('/api/records/from-discogs', { releaseId: 1, price: 100, condition: 'VG/VG' })).status).toBe(503);
    expect((await c.get('/api/discogs/barcode/abc')).status).toBe(400);
    expect((await c.del('/api/records/KN000001/discogs')).status).toBe(200);
    const q = (await c.get('/api/discogs/queue')).data;
    expect(q.left).toBeGreaterThanOrEqual(1); expect(q.next).toBeTruthy();
    expect((await c.get('/api/discogs/stale')).status, 'мёртвый адрес версии 1 убран').toBe(404);
  });
});

describe('A-07 ревизия', () => {
  test('создание, сканы, проверки, отчёт, применение', async () => {
    const st = (await c.post('/api/stocktakes', { box: '1' })).data;
    expect(st.status).toBe('open');
    expect((await c.post(`/api/stocktakes/${st.id}/scan`, { code: '' })).status).toBe(400);
    const s1 = (await c.post(`/api/stocktakes/${st.id}/scan`, { code: 'лт000001' })).data;
    expect(s1.code).toBe('KN000001'); expect(s1.warnings).toEqual([]);
    const s2 = (await c.post(`/api/stocktakes/${st.id}/scan`, { code: 'XX999' })).data;
    expect(s2.warnings.join()).toMatch(/не найден/);
    expect((await c.del(`/api/stocktakes/${st.id}/scans/${s2.scanId}`)).status).toBe(200);
    expect((await c.del(`/api/stocktakes/${st.id}/scans/${s2.scanId}`)).status).toBe(404);
    const one = (await c.get(`/api/stocktakes/${st.id}`)).data;
    expect(one.total).toBe(1); expect(one.recent.map((x: any) => x.code)).toEqual(['KN000001']);
    expect((await c.get(`/api/stocktakes/${st.id}?since=${s1.scanId}`)).data.recent).toEqual([]);
    const rep = (await c.get(`/api/stocktakes/${st.id}/report`)).data;
    expect('missing' in rep && 'surplus' in rep && 'partial' in rep).toBe(true);
    expect((await c.post(`/api/stocktakes/${st.id}/apply`, {})).status).toBe(200);
    expect((await c.post(`/api/stocktakes/${st.id}/apply`, {})).status).toBe(400);
    expect((await c.post(`/api/stocktakes/${st.id}/scan`, { code: 'KN000001' })).status).toBe(400);
    expect((await c.post(`/api/stocktakes/${st.id}/cancel`)).status).toBe(400);
    expect((await c.get('/api/stocktakes/1')).status).toBe(404);
    const list = (await c.get('/api/stocktakes')).data;
    expect(list.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(list)).not.toContain('"codes"');
    const st2 = (await c.post('/api/stocktakes', {})).data;
    expect(st2.name).toMatch(/Весь магазин/);
    expect((await c.post(`/api/stocktakes/${st2.id}/cancel`)).status).toBe(200);
    expect(await journalMismatches(env.db)).toEqual([]);
  });
});

describe('A-08 отчёты и выгрузки', () => {
  const d = today();
  test('проверки периода', async () => {
    for (const q of ['from=2026-13-01&to=2026-13-02', 'from=2026-02-30&to=2026-03-01', 'from=2026-03-02&to=2026-03-01', 'from=2024-01-01&to=2026-01-01', '']) {
      const r = await c.get('/api/sales?' + q);
      expect(r.status, q).toBe(400);
      expect(hasCyr(r.data.error)).toBe(true);
    }
  });
  test('продажи и движение за сегодня', async () => {
    env.clock.offset = 0;
    const s = (await c.get(`/api/sales?from=${d}&to=${d}`)).data;
    expect(s.total.count).toBeGreaterThanOrEqual(1);
    expect(s.items.reduce((a: number, x: any) => a + x.sum, 0)).toBe(s.total.sum);
    const m = (await c.get(`/api/moves/report?from=${d}&to=${d}`)).data;
    const t = m.totals;
    expect(t.start + t.receipt - t.sold - t.writeoff + t.adjust).toBe(t.end);
    expect((await c.get(`/api/moves/report?from=${d}&to=${d}&kind=sale`)).data.items.every((x: any) => ['sale', 'return'].includes(x.kind))).toBe(true);
  });
  test('Excel-файлы открываются', async () => {
    for (const u of [`/api/sales.xlsx?from=${d}&to=${d}`, `/api/moves.xlsx?from=${d}&to=${d}`, '/api/export.xlsx']) {
      const r = await c.get(u);
      expect(r.status, u).toBe(200);
      expect(r.headers.get('content-disposition')).toMatch(/attachment; filename="kanavka-/);
      const wb = new ExcelJS.Workbook(); await wb.xlsx.load(r.data);
      expect(wb.worksheets.length, u).toBeGreaterThanOrEqual(2);
    }
  });
  test('сводка, ящики, этикетки', async () => {
    const st = (await c.get('/api/stats')).data;
    expect(st.titles).toBeGreaterThanOrEqual(3); expect(st.copies).toBeGreaterThanOrEqual(1);
    expect(st.sales.today).toBeGreaterThanOrEqual(1);
    expect((await c.get('/api/stats?catalog=0')).data.titles).toBeUndefined();
    expect((await c.get('/api/boxes')).data.some((b: any) => b.box === '1')).toBe(true);
    const l = (await c.post('/api/labels', { ids: ['KN000001', 'лт000001', 'NOPE'] })).data;
    expect(l.length).toBe(2); expect(l[0].id).toBe('KN000001');
  });
});

describe('A-09 импорт: проверки файла', () => {
  test('без файла, не xlsx, слишком большой', async () => {
    expect((await c.req('POST', '/api/import/preview', new FormData())).status).toBe(400);
    const fd1 = new FormData(); fd1.append('file', new Blob(['hello']), 'x.xlsx');
    const r1 = await c.req('POST', '/api/import/preview', fd1);
    expect(r1.status).toBe(400); expect(hasCyr(r1.data.error)).toBe(true);
    const fd2 = new FormData(); fd2.append('file', new Blob([Buffer.alloc(4 * 1024 * 1024)]), 'big.xlsx');
    const r2 = await c.req('POST', '/api/import/preview', fd2);
    expect(r2.status).toBe(400);
    expect(hasCyr(r2.data.error), `сообщение «${r2.data.error}»`).toBe(true);
  });
});

describe('A-10 ошибки и заголовки', () => {
  test('неизвестный адрес API — 404 JSON', async () => {
    const r = await c.get('/api/nope');
    expect(r.status).toBe(404); expect(hasCyr(r.data.error)).toBe(true);
  });
  test('битый JSON — 400 с русским сообщением', async () => {
    const r = await c.req('POST', '/api/records', '{"artist":', {});
    expect(r.status).toBe(400);
    expect(hasCyr(r.data.error), `сообщение «${r.data.error}»`).toBe(true);
    expect((await c.req('POST', '/api/records', '[1,2]', {})).status).toBe(400);
  });
  test('заголовки безопасности: CSP без inline-скриптов, запрет фреймов, nosniff, no-store для API', async () => {
    const r = await anon().get('/');
    const h = Object.fromEntries(r.headers);
    expect(h['x-frame-options']).toBe('DENY');
    expect(h['content-security-policy']).toMatch(/frame-ancestors 'none'/);
    expect(h['content-security-policy']).toMatch(/script-src 'self'(;|$)/);
    expect(h['x-content-type-options']).toBe('nosniff');
    expect(h['strict-transport-security']).toBeTruthy();
    expect((await c.get('/api/me')).headers.get('cache-control')).toBe('no-store');
    const html = r.data.toString();
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).not.toMatch(/<script>(?!<\/)/);
  });
  test('ошибка базы — 503 с понятным текстом, а не 500', async () => {
    const orig = env.db.get;
    (env.db as any).get = async () => { throw new Error('14 UNAVAILABLE: No connection established'); };
    const r = await c.get('/api/records/KN000001');
    (env.db as any).get = orig;
    expect(r.status).toBe(503);
    expect(r.headers.get('retry-after')).toBe('5');
    expect(hasCyr(r.data.error)).toBe(true);
  });
});
