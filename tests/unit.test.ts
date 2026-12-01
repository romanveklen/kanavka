// Unit: разбор кодов, штрихкоды, нумерация серий, пароли, остатки, время, номера UUIDv7,
// кодирование значений для YDB (проверяется без самой базы), поиск по каталогу.
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { normCode, barcodeKey, looksLikeBarcode, ownerOf, parseBarcodes, withBarcode, barcodeChecksumOk, upcEtoA, compareBoxes } from '../src/shared/codes.js';
import { hashPassword, checkPassword } from '../src/server/domain/users.js';
import { uuidv7, uuidv7Floor, uuidv7Time, uuidv7FromBytes, isUuid } from '../src/shared/uuid.js';
import { addDays, dayStartMs, localDay, parseDay, tzOffsetMin, ruDateTime, isValidTz } from '../src/shared/time.js';
import { rowStruct, keyStruct, buildFlush, createTableSql, decodeRow, paramValue, describeYdbError } from '../src/server/db/ydb.js';
import { WriteBuffer, buildSelect, fullRow } from '../src/server/db/db.js';
import { T } from '../src/server/db/schema.js';
import { typeToString } from '@ydbjs/value/print';
import { searchCatalog, filterRecords, boxesOf, catalogStats, nextUnlinked, findByBarcode, type CatRec } from '../src/shared/catalog.js';
import { trimRelease, labelOf } from '../src/server/domain/discogs.js';
import { makeEnv, Client, journalMismatches, dbRecord, newRecord, type Env } from './helpers.js';

describe('коды и штрихкоды', () => {
  test('U-01 коды KN/SD: латиница, регистр, пробелы', () => {
    expect(normCode('KN000123')).toBe('KN000123');
    expect(normCode('kn000123')).toBe('KN000123');
    expect(normCode(' KN 000 123 ')).toBe('KN000123');
    expect(normCode('SD000001')).toBe('SD000001');
    expect(normCode('sd000001')).toBe('SD000001');
  });
  test('U-02 русская «К» и «Н» вместо латиницы', () => {
    expect(normCode('КN000123')).toBe('KN000123');
    expect(normCode('КН000123')).toBe('KN000123');
    expect(normCode('кн000123')).toBe('KN000123');
    expect(normCode('KН000123')).toBe('KN000123');
  });
  test('U-03 USB-сканер в русской раскладке', () => {
    expect(normCode('лт000123')).toBe('KN000123');
    expect(normCode('ЛТ000123')).toBe('KN000123');
    expect(normCode('ыв000001')).toBe('SD000001');
    expect(normCode('ЫВ000001')).toBe('SD000001');
  });
  test('U-04 мусор не превращается в чужой код', () => {
    for (const v of ['', null, undefined, '   ']) expect(normCode(v)).toBe('');
    for (const junk of ['<script>', 'XX000001', 'лт', 'KN', 'K-N000123', '12345', 'KN 12 34 5x', 'ЛТ-000123']) {
      expect(normCode(junk), `«${junk}»`).not.toMatch(/^(KN|SD)\d+$/);
    }
  });
  test('U-05 штрихкоды EAN-13 / UPC-A / EAN-8', () => {
    expect(looksLikeBarcode('5099902987613')).toBe(true);
    expect(looksLikeBarcode('724384260910')).toBe(true);
    expect(looksLikeBarcode('96385074')).toBe(true);
    expect(looksLikeBarcode('5099 9029 87613')).toBe(true);
    expect(looksLikeBarcode('KN000123')).toBe(false);
    expect(looksLikeBarcode('1234567')).toBe(false);
    expect(looksLikeBarcode('123456789012345')).toBe(false);
    expect(looksLikeBarcode('')).toBe(false);
    expect(barcodeKey('0724384260910')).toBe(barcodeKey('724384260910'));
  });
  test('U-06 штрихкод с неверной контрольной цифрой отвергается', () => {
    expect(looksLikeBarcode('5099902987614')).toBe(false);
    expect(barcodeChecksumOk('4600317000012')).toBe(true);
    expect(upcEtoA('01234565')).toBe('012345000065');
    expect(looksLikeBarcode('01234565'), 'UPC-E').toBe(true);
    expect(looksLikeBarcode('12345678901')).toBe(false);
  });
  test('U-07 владелец по серии кода', () => {
    expect(ownerOf('KN000001')).toBe('KN');
    expect(ownerOf('SD000001')).toBe('SD');
    expect(ownerOf('sd000001')).toBe('SD');
    expect(ownerOf('123')).toBe('KN');
  });
  test('U-08 пароли: scrypt с солью, сравнение', () => {
    const h = hashPassword('secret123');
    expect(h).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(hashPassword('secret123')).not.toBe(h);
    expect(checkPassword('secret123', h)).toBe(true);
    expect(checkPassword('secret124', h)).toBe(false);
    expect(checkPassword('secret123', 'мусор')).toBe(false);
    expect(checkPassword('secret123', '')).toBe(false);
  });
  test('штрихкоды из формы: разделители, повторы, длина', () => {
    expect(parseBarcodes('5099902987613, 0724384260910;724384260910\n123')).toEqual(['5099902987613', '0724384260910']);
    expect(parseBarcodes(['4600317000012', 4600317000012])).toEqual(['4600317000012']);
    expect(withBarcode(['5099902987613'], '5099902987613')).toEqual(['5099902987613']);
    expect(withBarcode([], '0724384260910')).toEqual(['0724384260910']);
    expect(withBarcode(['1'], 'abc')).toEqual(['1']);
    expect(['10', '2', 'Б', 'А'].sort(compareBoxes)).toEqual(['2', '10', 'А', 'Б']);
  });
});

describe('время и номера', () => {
  test('T-01 местный день магазина не зависит от пояса сервера', () => {
    expect(new Date(dayStartMs('2026-10-27', 'Asia/Tomsk')).toISOString()).toBe('2026-10-26T17:00:00.000Z');
    expect(localDay(Date.parse('2026-10-26T17:30:00Z'), 'Asia/Tomsk')).toBe('2026-10-27');
    expect(localDay('2026-10-26T16:59:59Z', 'Asia/Tomsk')).toBe('2026-10-26');
    expect(tzOffsetMin(Date.parse('2026-01-01T00:00:00Z'), 'Asia/Tomsk')).toBe(420);
    expect(new Date(dayStartMs('2026-03-29', 'Europe/Berlin')).toISOString()).toBe('2026-03-28T23:00:00.000Z');
    expect(addDays('2026-02-28', 1)).toBe('2026-03-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(parseDay('2026-02-30')).toBeNull();
    expect(parseDay('2026-13-01')).toBeNull();
    expect(() => dayStartMs('x')).toThrow();
    expect(ruDateTime('2026-10-26T17:05:00Z', 'Asia/Tomsk')).toBe('27.10.2026, 00:05');
    expect(isValidTz('Nowhere/City')).toBe(false);
  });
  test('T-02 UUIDv7: уникальны, растут, время читается', () => {
    const now = Date.parse('2026-10-27T10:00:00Z');
    const ids = Array.from({ length: 5000 }, () => uuidv7(now));
    expect(new Set(ids).size).toBe(5000);
    expect([...ids].sort()).toEqual(ids);
    expect(ids.every(isUuid)).toBe(true);
    expect(uuidv7Time(ids[0])).toBe(now);
    const later = uuidv7(now + 1000);
    expect(uuidv7Floor(now + 1000) < later).toBe(true);
    expect(uuidv7Floor(now + 1000) > ids[ids.length - 1]).toBe(true);
    const det = uuidv7FromBytes(now, new Uint8Array(10).fill(7));
    expect(det).toBe(uuidv7FromBytes(now, new Uint8Array(10).fill(7)));
    expect(isUuid(det)).toBe(true);
    expect(uuidv7Time('мусор')).toBeNaN();
  });
});

describe('слой базы без самой базы', () => {
  test('V-01 строка → Struct для YDB: ключ обычный, остальное Optional, пустые — NULL', () => {
    const row = fullRow(T.records, { id: 'KN000001', artist: 'A', qty: 3, updated_ms: 5, price: null });
    const s = rowStruct(T.records, row);
    const type = typeToString(s.type);
    expect(type).toMatch(/^Struct</);
    expect(type).toMatch(/\bid:Utf8/);
    expect(type).toMatch(/qty:Optional<Int64>/);
    expect(type).toMatch(/price:Optional<Int64>/);
    const k = keyStruct(T.counts, { stocktake_id: 's', code: 'KN1' });
    expect(typeToString(k.type)).toBe('Struct<code:Utf8,stocktake_id:Utf8>');
    expect(() => rowStruct(T.records, { ...row, qty: 1.5 })).toThrow();
  });
  test('V-02 запись транзакции — один запрос: DELETE … ON и UPSERT … AS_TABLE', () => {
    const buf = new WriteBuffer();
    buf.upsert(T.barcodes, { code: '123', record_id: 'KN1' });
    buf.delete(T.barcodes, { code: '999', record_id: 'KN1' });
    buf.upsert(T.meta, { k: 'x', v: 1 });
    const f = buildFlush(buf)!;
    expect(f.text).toContain('DELETE FROM k2_barcodes ON SELECT * FROM AS_TABLE($d0);');
    expect(f.text).toContain('UPSERT INTO k2_barcodes SELECT * FROM AS_TABLE($w1);');
    expect(f.text).toContain('UPSERT INTO k2_meta SELECT * FROM AS_TABLE($w2);');
    expect(typeToString((f.params.w2 as any).type)).toBe('List<Struct<k:Utf8,s:Optional<Utf8>,v:Optional<Int64>>>');
    expect(buildFlush(new WriteBuffer())).toBeNull();
  });
  test('V-03 схема таблиц YDB и выборки', () => {
    const sql = createTableSql(T.movements);
    expect(sql).toMatch(/^CREATE TABLE IF NOT EXISTS k2_movements \(id Utf8 NOT NULL, /);
    expect(sql).toContain('delta Int64');
    expect(sql).toContain('PRIMARY KEY (id), INDEX by_record GLOBAL SYNC ON (record_id));');
    const b = buildSelect(T.movements, { index: 'by_record', where: [['record_id', '=', 'KN1'], ['id', 'in', ['a', 'b']]], order: [['id', 'desc']], limit: 5 }, 'ydb');
    expect(b.text).toBe('SELECT * FROM k2_movements VIEW by_record WHERE record_id = $p0 AND id IN $p1 ORDER BY id DESC LIMIT 5');
    expect(typeToString(paramValue(b.params[1]).type)).toBe('List<Utf8>');
    const s = buildSelect(T.movements, { index: 'by_record', where: [['id', 'in', ['a', 'b']]] }, 'sqlite');
    expect(s.text).toBe('SELECT * FROM k2_movements WHERE id IN ($p0, $p1)');
    expect(buildSelect(T.records, { where: [['id', 'in', []]] }, 'ydb').text).toContain('1 = 0');
    expect(() => buildSelect(T.records, { index: 'nope' }, 'ydb')).toThrow();
    expect(() => buildSelect(T.records, { where: [['nope', '=', 1]] }, 'ydb')).toThrow();
    expect(decodeRow({ a: 5n, b: null, c: 'x', d: new Date(0) })).toEqual({ a: 5, b: null, c: 'x', d: '1970-01-01T00:00:00.000Z' });
    expect(describeYdbError(new Error('14 UNAVAILABLE: ECONNREFUSED'))).toMatch(/не отвечает/);
    expect(describeYdbError(new Error('UNAUTHORIZED'))).toMatch(/нет доступа/);
  });
  test('V-04 чтение строки после её записи в той же транзакции — ошибка программы', () => {
    const buf = new WriteBuffer();
    buf.upsert(T.records, fullRow(T.records, { id: 'KN1', qty: 1, updated_ms: 1 }));
    expect(() => buf.guardKey(T.records, { id: 'KN1' })).toThrow(/после её записи/);
    expect(() => buf.guardKey(T.records, { id: 'KN2' })).not.toThrow();
    expect(() => buf.guardTable(T.records)).toThrow(/после записи/);
    expect(() => fullRow(T.records, { id: 'KN1', bogus: 1 } as any)).toThrow(/Лишнее поле/);
    expect(() => fullRow(T.records, { qty: 1 })).toThrow(/Пустой ключ/);
  });
});

describe('поиск по каталогу (одинаковый на сервере и в телефоне)', () => {
  const rec = (id: string, x: Partial<CatRec> = {}): CatRec => ({ id, artist: 'A', album: 'B', year: null, genre: '', style: '', label: '', box: '', qty: 1, price: 100, discogs_id: null, barcodes: [], archived: false, updated_at: '', ...x });
  const list = [
    rec('KN000001', { artist: 'The Beatles', year: 1969, box: '1' }), rec('KN000002', { artist: 'Аквариум', qty: 0, box: '2' }),
    rec('SD000001', { artist: 'Björk', barcodes: ['5016958997021'], price: null }), rec('KN000003', { artist: 'Zappa', archived: true, qty: 0, discogs_id: 5 }),
  ];
  test('K-01 код, штрихкод, текст, фильтры, архив по точному коду', () => {
    const ids = (q: object) => searchCatalog(list, q).items.map(r => r.id);
    expect(ids({ q: 'лт000001' })).toEqual(['KN000001']);
    expect(ids({ q: '5016958997021', stock: 'all' })).toEqual(['SD000001']);
    expect(ids({ q: 'beat' })).toEqual(['KN000001']);
    expect(ids({ stock: 'out' })).toEqual(['KN000002']);
    expect(ids({ stock: 'archived' })).toEqual(['KN000003']);
    expect(ids({ q: 'KN000003', stock: 'all' })).toEqual(['KN000003']);
    expect(ids({ stock: 'all', owner: 'SD' })).toEqual(['SD000001']);
    expect(ids({ stock: 'all', price: 'none' })).toEqual(['SD000001']);
    expect(ids({ stock: 'all', discogs: 'linked' })).toEqual([]);
    expect(ids({ stock: 'all', sort: 'artist' }), 'кириллица раньше латиницы, «The» не учитывается').toEqual(['KN000002', 'KN000001', 'SD000001']);
    expect(filterRecords(list, { box: '2', stock: 'all' }).length).toBe(1);
    expect(boxesOf(list)).toEqual([{ box: '1', titles: 1, copies: 1 }, { box: '2', titles: 1, copies: 0 }]);
    expect(catalogStats(list)).toEqual({ titles: 3, in_stock: 2, copies: 2, value: 100, linked: 0 });
    expect(nextUnlinked(list, ['KN000001']).next!.id).toBe('SD000001');
    expect(findByBarcode(list, '5016958997021').length).toBe(1);
    expect(searchCatalog(list, { stock: 'all', limit: 1, offset: 1 }).items.length).toBe(1);
  });
  test('K-02 релиз Discogs: обрезка данных, лейбл, штрихкоды', () => {
    const rel = trimRelease({ id: 1, title: 'X', artists: [{ name: 'Nobody (2)' }], labels: [{ name: 'Lbl (3)', catno: 'none' }], identifiers: [{ type: 'Barcode', value: '5 016958 997021' }, { type: 'Matrix', value: 'Z' }], formats: [{ name: 'Vinyl', qty: '2', descriptions: ['LP'] }] }, 'now');
    expect(rel.artists).toBe('Nobody');
    expect(rel.barcodes).toEqual(['5016958997021']);
    expect(rel.formats).toEqual(['2× Vinyl LP']);
    expect(labelOf(rel)).toBe('Lbl');
  });
});

describe('остатки через API', () => {
  let env: Env, c: Client;
  beforeAll(async () => {
    env = await makeEnv({ db: 'memory' });
    const { addUser } = await import('./helpers.js');
    await addUser(env, 'roman', { role: 'owner' });
    c = new Client(env); await c.login('roman');
  });
  afterAll(() => env.close());

  test('U-09 нумерация следующего кода в серии', async () => {
    expect((await newRecord(c, { qty: 0 })).id).toBe('KN000001');
    expect((await newRecord(c, { qty: 0, series: 'SD' })).id).toBe('SD000001');
    expect((await newRecord(c, { qty: 0, series: 'XX' })).id, 'неизвестная серия → KN').toBe('KN000002');
    for (const id of ['KN000186', 'SD000041', 'KN000009']) await newRecord(c, { id, qty: 0 });
    expect((await newRecord(c, { qty: 0, series: 'KN' })).id).toBe('KN000187');
    expect((await newRecord(c, { qty: 0, series: 'SD' })).id).toBe('SD000042');
    await newRecord(c, { id: 'KN999999', qty: 0 });
    expect((await newRecord(c, { qty: 0 })).id, 'после KN999999 — семь цифр').toBe('KN1000000');
    expect((await newRecord(c, { qty: 0, series: 'sd' })).id, 'серия строчными').toBe('SD000043');
  });

  test('U-10 остаток: каждая операция сходится с журналом', async () => {
    const a = await newRecord(c, { artist: 'A', album: 'B', price: 100, qty: 3 });
    const mv = (body: object) => c.post(`/api/records/${a.id}/move`, body);
    expect((await mv({ kind: 'sale', price: 100 })).data.qty).toBe(2);
    expect((await mv({ kind: 'receipt', count: 2 })).data.qty).toBe(4);
    expect((await mv({ kind: 'writeoff' })).data.qty).toBe(3);
    const over = await mv({ kind: 'sale', count: 10, price: 100 });
    expect(over.status).toBe(409);
    expect(over.data.error).toMatch(/в наличии только 3/);
    const b = await newRecord(c, { artist: 'C', album: 'D', price: 50, qty: 1 });
    const out = (await c.post('/api/moves', { kind: 'sale', items: [{ id: a.id, count: 2, price: 100 }, { id: b.id, price: 50 }] })).data;
    expect(out.copies).toBe(3);
    expect(out.sum).toBe(250);
    // всё или ничего: второй позиции не хватает — первая тоже не списывается
    const fail = await c.post('/api/moves', { kind: 'sale', items: [{ id: a.id, price: 1 }, { id: b.id, price: 1 }] });
    expect(fail.status).toBe(409);
    expect(fail.data.error).toMatch(/нет в наличии/);
    expect((await dbRecord(env.db, a.id)).qty).toBe(1);
    const card = (await c.get('/api/records/' + a.id)).data;
    expect((await c.post(`/api/movements/${card.movements[0].id}/undo`, {})).status).toBe(200);
    expect((await dbRecord(env.db, a.id)).qty).toBe(3);
    expect(await journalMismatches(env.db)).toEqual([]);
  });
});

import { mediaOf } from '../src/shared/codes.js';
describe('формат для этикетки', () => {
  test('U-20 из форматов Discogs: LP, 2LP, EP, 7"', () => {
    expect(mediaOf(['Vinyl LP Album'])).toBe('LP');
    expect(mediaOf(['2× Vinyl LP Album, Reissue'])).toBe('2LP');
    expect(mediaOf(['CD Album', '3× Vinyl LP Box Set'])).toBe('3LP');
    expect(mediaOf(['4× Vinyl LP Compilation'])).toBe('4LP');
    expect(mediaOf(['Vinyl 7" 45 RPM Single'])).toBe('7"');
    expect(mediaOf(['Vinyl 12" EP'])).toBe('EP');
    expect(mediaOf(['Vinyl 12" 33 ⅓ RPM Maxi-Single'])).toBe('12"');
    expect(mediaOf(['CD Album'])).toBe('');
    expect(mediaOf(undefined)).toBe('');
  });
});

import { countryEn, rankResults } from '../src/server/domain/discogs.js';
describe('порядок изданий Discogs', () => {
  test('U-21 год и страна из формы: ближе по году и та же страна — выше; USA = US, СССР = USSR', () => {
    expect(countryEn('USA')).toBe('US'); expect(countryEn('сша')).toBe('US'); expect(countryEn('СССР')).toBe('USSR'); expect(countryEn('England')).toBe('UK');
    const r = (id: number, year: number | null, country: string) => ({ id, title: 't', year, country, label: '', catno: '', format: 'Vinyl', thumb: '', master_id: null });
    const list = [r(1, 1975, 'Australia'), r(2, 1975, 'UK'), r(3, null, 'US'), r(4, 1983, 'UK'), r(5, 1983, 'US'), r(6, 1984, 'US')];
    expect(rankResults(list, 1983, 'USA').map(x => x.id)).toEqual([5, 6, 4, 1, 2, 3]);
    expect(rankResults(list, null, '').map(x => x.id)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});

// Имена таблиц и колонок попадают в запросы YDB без кавычек: служебные слова YQL там ломают создание таблиц (key — можно, проверено в облаке)
// (так было с колонкой list в 2.9.0: «no viable alternative at input ', list'»).
import { ALL_TABLES as _ALL } from '../src/server/db/schema.js';
import { test as _t, expect as _e } from 'vitest';
const YQL_RESERVED = new Set(['list', 'dict', 'set', 'tuple', 'struct', 'variant', 'enum', 'optional', 'stream', 'callable', 'resource', 'tagged',
  'value', 'values', 'columns', 'column', 'table', 'select', 'from', 'where', 'order', 'group', 'by', 'limit', 'offset', 'as', 'on', 'join', 'union',
  'insert', 'update', 'upsert', 'delete', 'replace', 'into', 'and', 'or', 'not', 'null', 'in', 'is', 'case', 'when', 'then', 'else', 'end', 'cast',
  'exists', 'between', 'like', 'ilike', 'asc', 'desc', 'all', 'any', 'distinct', 'having', 'window', 'partition', 'range', 'rows', 'flatten', 'over',
  'primary', 'index', 'global', 'sync', 'async', 'create', 'drop', 'alter', 'add', 'with', 'without', 'define', 'do', 'evaluate', 'process', 'reduce',
  'empty', 'true', 'false', 'bool', 'action', 'begin', 'commit', 'rollback', 'pragma', 'declare', 'import', 'export', 'use', 'return', 'schema', 'type',
  'user', 'group_by', 'assume', 'compact', 'discard', 'presort', 'sample', 'tablesample', 'erase', 'xor', 'escape', 'collect', 'export_type']);
_t('U-YQL имена колонок и таблиц — не служебные слова YQL', () => {
  const bad: string[] = [];
  for (const t of _ALL) for (const c of [t.name, ...Object.keys(t.cols), ...Object.keys(t.indexes || {})]) if (YQL_RESERVED.has(c.toLowerCase())) bad.push(`${t.name}.${c}`);
  _e(bad).toEqual([]);
});

describe('Поисковики: тексты и разметка', async () => {
  const { parseHours, street, fullAddress, recordTitle, recordDescription, isSoviet, pageByPath } = await import('../src/shared/seo.js');
  const { cleanMetrika, cleanYandexVerify, cleanGoogleVerify, cleanGoogleTag } = await import('../src/server/domain/shop.js');
  const { ymlQuality } = await import('../src/server/http/feed.js');
  const h = (t: string) => parseHours(t).map(x => [x.dayOfWeek.map(d => d.slice(0, 2)).join(','), x.opens, x.closes]);
  test('U-SEO-1 часы работы из свободного текста → Schema.org; непонятное — пусто', () => {
    expect(h('Среда-Воскресенье с 14.00 до 20.00')).toEqual([['We,Th,Fr,Sa,Su', '14:00', '20:00']]);
    expect(h('Ср–Вс 14–20')).toEqual([['We,Th,Fr,Sa,Su', '14:00', '20:00']]);
    expect(h('Ежедневно 12:00–20:00')).toEqual([['Mo,Tu,We,Th,Fr,Sa,Su', '12:00', '20:00']]);
    expect(h('Пн-Пт 10-19, Сб 11-17')).toEqual([['Mo,Tu,We,Th,Fr', '10:00', '19:00'], ['Sa', '11:00', '17:00']]);
    expect(h('Ср, Пт 10-19; Вс 12-16')).toEqual([['We,Fr', '10:00', '19:00'], ['Su', '12:00', '16:00']]);
    expect(h('Пт-Пн 12-22')).toEqual([['Fr,Sa,Su,Mo', '12:00', '22:00']]);
    expect(h('Пн-Пт 10-19, перерыв 13-14')).toEqual([['Mo,Tu,We,Th,Fr', '10:00', '19:00']]);
    expect(h('по договорённости')).toEqual([]);
    expect(h('Пн 25-30')).toEqual([]);
  });
  test('U-SEO-2 адрес: улица без города и индекса; для карты — с городом', () => {
    expect(street('Томск, ул. Гагарина, 39/2')).toBe('ул. Гагарина, 39/2');
    expect(street('634050, г. Томск, ул. Гагарина 39/2')).toBe('ул. Гагарина 39/2');
    expect(fullAddress('ул. Гагарина, 39/2')).toBe('Томск, ул. Гагарина, 39/2');
    expect(fullAddress('Томск, ул. Гагарина, 39/2')).toBe('Томск, ул. Гагарина, 39/2');
  });
  test('U-SEO-3 заголовок и описание пластинки; советские — по лейблу или стране; страницы по адресу', () => {
    const r = { id: 'KN000123', artist: 'Pink Floyd', album: 'The Wall', year: 1979, country: 'UK', label: 'Harvest, SHDW 411', media: '2LP', condition: 'VG+/VG', price: 7800 };
    const s = { address: 'Томск, ул. Гагарина, 39/2', hours: '', phone: '', telegram: '' };
    expect(recordTitle(r)).toBe('Pink Floyd — The Wall (1979, 2LP), виниловая пластинка — купить в Томске | Канавка');
    expect(recordTitle({ ...r, year: null, media: 'LP' })).toBe('Pink Floyd — The Wall, виниловая пластинка — купить в Томске | Канавка');
    expect(recordDescription(r, s)).toMatch(/^Виниловая пластинка Pink Floyd «The Wall», 1979, UK, Harvest, состояние VG\+\/VG\. 7\s800\s₽, в наличии в Томске — самовывоз с Гагарина, 39\/2, бронь на 24 часа\.$/);
    expect(recordDescription({ ...r, sold: true }, s)).toMatch(/Продана/);
    expect([isSoviet({ label: 'Мелодия, С60-12345', country: '' }), isSoviet({ label: '', country: 'USSR' }), isSoviet({ label: 'Melodiya', country: 'Russia' }), isSoviet({ label: 'EMI', country: 'UK' })]).toEqual([true, true, true, false]);
    expect([pageByPath('/melodiya'), pageByPath('/podarok/'), pageByPath('/kontakty'), pageByPath('/'), pageByPath('/r/1')]).toEqual(['melodiya', 'podarok', 'kontakty', null, null]);
  });
  test('U-SEO-4 настройки: номер Метрики и коды подтверждения — из вставленного кода или тега', () => {
    expect(cleanMetrika('98765432')).toBe('98765432');
    expect(cleanMetrika(' <script>ym(98765432, "init", {clickmap:true});</script>')).toBe('98765432');
    expect(cleanMetrika('<img src="https://mc.yandex.ru/watch/98765432" />')).toBe('98765432');
    // код счётчика целиком, как его выдаёт Метрика в 2026 году
    const code = `<!-- Yandex.Metrika counter -->
<script type="text/javascript">
    (function(m,e,t,r,i,k,a){
        m[i]=m[i]||function(){(m[i].a=m[i].a||[]).push(arguments)};
        m[i].l=1*new Date();
        for (var j = 0; j < document.scripts.length; j++) {if (document.scripts[j].src === r) { return; }}
        k=e.createElement(t),a=e.getElementsByTagName(t)[0],k.async=1,k.src=r,a.parentNode.insertBefore(k,a)
    })(window, document,'script','https://mc.yandex.ru/metrika/tag.js?id=114146086', 'ym');

    ym(114146086, 'init', {ssr:true, webvisor:true, clickmap:true, ecommerce:"dataLayer", referrer: document.referrer, url: location.href, accurateTrackBounce:true, trackLinks:true});
</script>
<noscript><div><img src="https://mc.yandex.ru/watch/114146086" style="position:absolute; left:-9999px;" alt="" /></div></noscript>
<!-- /Yandex.Metrika counter -->`;
    expect(code.length, 'помещается в поле').toBeLessThan(2000);
    expect(cleanMetrika(code)).toBe('114146086');
    expect(cleanMetrika('')).toBe('');
    expect(() => cleanMetrika('счётчик')).toThrow(/только цифры/);
    // Яндекс: тег, имя файла, содержимое файла, сам код — один и тот же код
    expect(cleanYandexVerify('<meta name="yandex-verification" content="0a1b2c3d4e5f6789" />')).toBe('0a1b2c3d4e5f6789');
    expect(cleanYandexVerify('yandex_9f3f134bdd34b7b4.html')).toBe('9f3f134bdd34b7b4');
    expect(cleanYandexVerify('<html>\n <head>\n <meta http-equiv="Content-Type" content="text/html; charset=UTF-8">\n </head>\n <body>Verification: 9f3f134bdd34b7b4</body>\n</html>')).toBe('9f3f134bdd34b7b4');
    expect(cleanYandexVerify('9f3f134bdd34b7b4')).toBe('9f3f134bdd34b7b4');
    expect(() => cleanYandexVerify('мой код')).toThrow(/Яндекс Вебмастер/);
    // Google: тег → код; HTML-файл (имя или содержимое) → имя файла
    expect(cleanGoogleVerify("<meta name='google-site-verification' content='Ab-12_cdEFgh' />")).toBe('Ab-12_cdEFgh');
    expect(cleanGoogleVerify('Ab-12_cdEFgh')).toBe('Ab-12_cdEFgh');
    expect(cleanGoogleVerify('google1a2b3c4d5e6f7a8b.html')).toBe('google1a2b3c4d5e6f7a8b.html');
    expect(cleanGoogleVerify('google-site-verification: google1a2b3c4d5e6f7a8b.html')).toBe('google1a2b3c4d5e6f7a8b.html');
    expect(() => cleanGoogleVerify('<meta content="x y">')).toThrow(/Google Search Console/);
    // Google Tag Manager / Analytics: номер из кода Google
    expect(cleanGoogleTag(`<script async src="https://www.googletagmanager.com/gtm.js?id=GTM-P7D2FGCM"></script>
<script>
  window.dataLayer = window.dataLayer || [];
  function gtag(){dataLayer.push(arguments);}
  gtag('js', new Date());
</script>`)).toBe('GTM-P7D2FGCM');
    expect(cleanGoogleTag('g-abc123def4')).toBe('G-ABC123DEF4');
    expect(cleanGoogleTag('')).toBe('');
    expect(() => cleanGoogleTag('UA-12345-1')).toThrow(/GTM-… \(Tag Manager\) или G-…/);
  });
  test('U-SEO-5 фид: оценка диска → качество б/у; новая — без пометки', () => {
    expect([ymlQuality('M/M'), ymlQuality('NM/VG+'), ymlQuality('VG+/VG'), ymlQuality('VG/G'), ymlQuality('G+/F'), ymlQuality('')]).toEqual([null, 'perfect', 'excellent', 'good', 'good', null]);
  });
});
