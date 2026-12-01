// Импорт Excel: пустые строки, дубли кодов, кривые даты, цены и количества, защита от «zip-бомбы», запись частями.
import { test, expect, beforeAll, afterAll } from 'vitest';
import ExcelJS from 'exceljs';
import zlib from 'node:zlib';
import { makeEnv, addUser, Client, journalMismatches, dbRecord, movementsOf, type Env } from './helpers.js';
import { checkZip } from '../src/server/domain/importer.js';
import { T } from '../src/server/db/schema.js';

let env: Env, c: Client;
beforeAll(async () => {
  env = await makeEnv({ db: 'sqlite' });
  await addUser(env, 'roman', { role: 'owner' });
  c = new Client(env); await c.login('roman');
});
afterAll(() => env.close());

const HEAD = ['ID', 'Исполнитель', 'Альбом', 'Год', 'Жанр', 'Страна', 'Состояние', 'Кол-во', 'Цена', 'Ящик'];
async function xlsx(rows: unknown[][], { sheet = 'БД', head = HEAD, before = [] as unknown[][], extraSheets = [] as string[] } = {}) {
  const wb = new ExcelJS.Workbook();
  for (const n of extraSheets) wb.addWorksheet(n).addRow(['что-то другое']);
  const ws = wb.addWorksheet(sheet);
  for (const b of before) ws.addRow(b);
  ws.addRow(head);
  for (const r of rows) ws.addRow(r);
  return Buffer.from(await wb.xlsx.writeBuffer() as ArrayBuffer);
}
async function send(kind: 'preview' | 'apply', buf: Buffer, setQty = false, opId?: string) {
  const fd = new FormData();
  fd.append('file', new Blob([buf]), 'db.xlsx');
  if (kind === 'apply') fd.append('setQty', setQty ? '1' : '0');
  return c.req('POST', '/api/import/' + kind, fd, opId ? { 'idempotency-key': opId } : {});
}
const rec = (id: string) => dbRecord(env.db, id);

test('X-01 пустые строки и строки из пробелов пропускаются молча', async () => {
  const buf = await xlsx([
    ['KN000001', 'Aquarium', 'Табу', 1982, 'Rock', 'USSR', 'VG+', 1, 1500, '1'],
    [], [null, null, null], ['   ', '  '],
    ['KN000002', 'Kino', 'Звезда', 1989, 'Rock', 'USSR', 'NM', 2, 2500, '1'],
  ]);
  const p = (await send('preview', buf)).data;
  expect(p.total).toBe(2); expect(p.skippedCount).toBe(0); expect(p.added).toBe(2);
  const a = (await send('apply', buf)).data;
  expect(a.added).toBe(2);
  expect((await rec('KN000002')).qty).toBe(2);
  expect((await movementsOf(env.db, 'KN000002'))[0].kind).toBe('import');
  expect(await journalMismatches(env.db)).toEqual([]);
});

test('X-02 дубли кодов в файле, в том числе с русской К и пробелами', async () => {
  const buf = await xlsx([
    ['KN000010', 'A', 'a', null, null, null, null, 1, 100],
    ['КН000010', 'B', 'b', null, null, null, null, 1, 100],
    [' kn000010 ', 'C', 'c', null, null, null, null, 1, 100],
    ['KN000011', '', 'нет исполнителя', null, null, null, null, 1, 100],
    [null, 'Нет кода', 'x', null, null, null, null, 1, 100],
  ]);
  const p = (await send('preview', buf)).data;
  expect(p.total).toBe(1);
  expect(p.skippedCount).toBe(4);
  expect(p.skipped.map((s: any) => s.reason).sort()).toEqual(['ID повторяется', 'ID повторяется', 'нет ID', 'нет исполнителя'].sort());
});

test('X-03 заголовки не в первой строке, лист «БД» среди других', async () => {
  const buf = await xlsx([['KN000020', 'Header', 'h', null, null, null, null, 1, 100]], { before: [['Каталог магазина'], []], extraSheets: ['Сводка'] });
  const p = (await send('preview', buf)).data;
  expect(p.sheet).toBe('БД'); expect(p.total).toBe(1);
});

test('X-04 цены: пробелы, ₽, запятая, формула', async () => {
  const buf = await xlsx([
    ['KN000030', 'P1', '', null, null, null, null, 1, '1 500 ₽'],
    ['KN000031', 'P2', '', null, null, null, null, 1, '2 000р.'],
    ['KN000032', 'P3', '', null, null, null, null, 1, '1500,50'],
    ['KN000033', 'P4', '', null, null, null, null, 1, { formula: '1000+500', result: 1500 }],
    ['KN000034', 'P5', '', null, null, null, null, 1, 'бесплатно'],
  ]);
  const p = (await send('preview', buf)).data;
  expect(p.warningsCount).toBe(1);
  expect(p.warnings[0].id).toBe('KN000034');
  await send('apply', buf);
  expect((await rec('KN000030')).price).toBe(1500);
  expect((await rec('KN000031')).price).toBe(2000);
  expect([1500, 1501]).toContain((await rec('KN000032')).price);
  expect((await rec('KN000033')).price).toBe(1500);
  expect((await rec('KN000034')).price).toBeNull();
});

test('X-05 отрицательная цена и дата вместо цены не принимаются молча', async () => {
  const buf = await xlsx([
    ['KN000040', 'Neg', '', null, null, null, null, 1, -300],
    ['KN000041', 'Date', '', null, null, null, null, 1, new Date('2020-05-01T00:00:00Z')],
  ]);
  const p = (await send('preview', buf)).data;
  await send('apply', buf);
  expect((await rec('KN000040')).price).toBeNull();
  expect((await rec('KN000041')).price).toBeNull();
  expect(p.warningsCount, 'предпросмотр предупреждает о кривых ценах').toBe(2);
  expect(p.warnings.map((w: any) => w.reason).join()).toMatch(/-300/);
});

test('X-06 годы: дата, «1975 г.», мусор', async () => {
  const buf = await xlsx([
    ['KN000050', 'Y1', '', new Date('1975-01-01T00:00:00Z'), null, null, null, 1, 100],
    ['KN000051', 'Y2', '', '1975 г.', null, null, null, 1, 100],
    ['KN000052', 'Y3', '', '19-75', null, null, null, 1, 100],
    ['KN000053', 'Y4', '', 'н/д', null, null, null, 1, 100],
  ]);
  await send('apply', buf);
  expect((await rec('KN000050')).year).toBe(1975);
  expect((await rec('KN000051')).year).toBe(1975);
  expect((await rec('KN000052')).year).toBeNull();
  expect((await rec('KN000053')).year).toBeNull();
});

test('X-07 количество: пусто → 1 с предупреждением; «нет» и «−2» не становятся остатком молча', async () => {
  const buf = await xlsx([
    ['KN000060', 'Q1', '', null, null, null, null, null, 100],
    ['KN000061', 'Q2', '', null, null, null, null, 'нет', 100],
    ['KN000062', 'Q3', '', null, null, null, null, -2, 100],
  ]);
  const p = (await send('preview', buf)).data;
  await send('apply', buf);
  expect((await rec('KN000060')).qty).toBe(1);
  expect(p.qtyDefaulted).toBeGreaterThanOrEqual(1);
  expect(p.skipped.map((s: any) => s.reason)).toEqual(['количество — не число', 'отрицательное количество']);
  expect(await env.db.get(T.records, { id: 'KN000061' })).toBeNull();
});

test('X-08 код не из серий KN/SD в файле отвергается, как при ручном вводе', async () => {
  const buf = await xlsx([[123, 'Numeric', '', null, null, null, null, 1, 100]]);
  const p = (await send('preview', buf)).data;
  expect(p.added).toBe(0);
  expect(p.skipped[0].reason).toMatch(/KN или SD/);
});

test('X-09 файл без нужных столбцов и не-Excel — понятная ошибка', async () => {
  const r1 = await send('preview', await xlsx([['x']], { head: ['Название', 'Цена'] }));
  expect(r1.status).toBe(400); expect(r1.data.error).toMatch(/ID.*Исполнитель/);
  const r2 = await send('preview', Buffer.from('PK\u0003\u0004 не настоящий zip'));
  expect(r2.status).toBe(400);
  const p = (await send('preview', await xlsx([['KN000070', 'Few']], { head: ['ID', 'Исполнитель'] }))).data;
  expect(p.missingColumns).toContain('Цена');
});

test('X-10 повторный импорт того же файла ничего не меняет', async () => {
  const rows = [['KN000080', 'Same', 'S', 1990, 'Jazz', 'US', 'NM', 3, 900, '5']];
  await send('apply', await xlsx(rows));
  const before = (await movementsOf(env.db, 'KN000080')).length;
  const p = (await send('preview', await xlsx(rows))).data;
  expect(p.updated).toBe(0); expect(p.qtyDiffCount).toBe(0);
  const a = (await send('apply', await xlsx(rows))).data;
  expect(a.updated).toBe(0);
  expect((await movementsOf(env.db, 'KN000080')).length).toBe(before);
});

test('X-11 «Заменить количество» пишет корректировку в журнал', async () => {
  await send('apply', await xlsx([['KN000080', 'Same', 'S', 1990, 'Jazz', 'US', 'NM', 5, 900, '5']]), true);
  expect((await rec('KN000080')).qty).toBe(5);
  const ms = await movementsOf(env.db, 'KN000080');
  expect(ms[0].kind).toBe('adjust'); expect(ms[0].delta).toBe(2); expect(ms[0].qty_after).toBe(5);
  expect(await journalMismatches(env.db)).toEqual([]);
});

test('X-12 2000 строк импортируются быстро, частями; повтор той же записи не задваивает', async () => {
  const rows = Array.from({ length: 2000 }, (_, i) => [`SD${String(i + 1).padStart(6, '0')}`, 'Bulk ' + i, 'Album', 1980, 'Rock', 'RU', 'VG', 1, 1000, String(i % 20)]);
  const buf = await xlsx(rows);
  const t0 = Date.now();
  const op = '0f0f0f0f-0000-4000-8000-000000000012';
  const a = (await send('apply', buf, false, op)).data;
  const ms = Date.now() - t0;
  expect(a.added).toBe(2000);
  expect(a.chunks).toBe(10);
  expect(ms, `${ms} мс`).toBeLessThan(10000);
  const again = (await send('apply', buf, false, op)).data;
  expect(again.replayed, 'та же операция: все части уже записаны').toBe(10);
  expect((await movementsOf(env.db, 'SD000001')).length).toBe(1);
  expect((await c.post('/api/records', { artist: 'Next', series: 'SD', qty: 0, album: 'A', price: 100, condition: 'VG/VG' })).data.id, 'счётчик серии учёл импорт').toBe('SD002001');
  expect(await journalMismatches(env.db)).toEqual([]);
});

test('X-13 значение «=формула» из базы не становится формулой в выгрузке', async () => {
  await send('apply', await xlsx([['KN000090', '=HYPERLINK("http://evil.example","клик")', 'F', null, null, null, null, 1, 100]]));
  const r = await c.get('/api/export.xlsx');
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(r.data);
  const ws = wb.getWorksheet('Пластинки')!;
  let cell: ExcelJS.Cell | null = null;
  ws.eachRow(row => { if (row.getCell(1).value === 'KN000090') cell = row.getCell(3); });
  expect(cell).toBeTruthy();
  expect(cell!.type).toBe(ExcelJS.ValueType.String);
});

test('X-14 «zip-бомба» и слишком большой файл отвергаются до распаковки', async () => {
  // архив с одним файлом, который распаковывается в 100 МБ нулей
  const data = zlib.deflateRawSync(Buffer.alloc(100 * 1024 * 1024));
  const name = Buffer.from('xl/workbook.xml');
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(100 * 1024 * 1024, 22); local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(100 * 1024 * 1024, 24); central.writeUInt16LE(name.length, 28);
  const cdOffset = 30 + name.length + data.length;
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(46 + name.length, 12); eocd.writeUInt32LE(cdOffset, 16);
  const bomb = Buffer.concat([local, name, data, central, name, eocd]);
  expect(bomb.length).toBeLessThan(2 * 1024 * 1024);
  expect(() => checkZip(bomb)).toThrow(/слишком большая после распаковки/);
  const r = await send('preview', bomb);
  expect(r.status).toBe(400);
});

test('X-15 импорт доступен только владельцу (предпросмотр — всем)', async () => {
  await addUser(env, 'seller1');
  const s = new Client(env); await s.login('seller1');
  const buf = await xlsx([['KN000100', 'Seller', '', null, null, null, null, 1, 100]]);
  const fd = new FormData(); fd.append('file', new Blob([buf]), 'x.xlsx');
  expect((await s.req('POST', '/api/import/preview', fd)).status).toBe(200);
  const fd2 = new FormData(); fd2.append('file', new Blob([buf]), 'x.xlsx');
  expect((await s.req('POST', '/api/import/apply', fd2)).status).toBe(403);
});
