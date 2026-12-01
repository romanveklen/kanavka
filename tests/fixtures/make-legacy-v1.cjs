// Генератор тестовой базы версии 1 (файл SQLite, как data/kanavka.db у работающего приложения).
// Запускается один раз КОДОМ ВЕРСИИ 1 (нужна папка с версией 1 и её node_modules):
//   node tests/fixtures/make-legacy-v1.cjs /путь/к/kanavka-v1 tests/fixtures/legacy-v1.db
// В базе: 40 пластинок (KN и SD), продажи по одной и из накопителя, места продажи, возвраты по чеку,
// списания, приходы, корректировки, импорт, три ревизии (применена, отменена, открыта) со сканами,
// данные Discogs, архив, три сотрудника (один отключён), вход. Две трети операций — в прошлом месяце.
// Плюс последствия ошибок версии 1, которые перенос должен заметить и исправить сверкой:
//   • остаток в карточке больше суммы журнала (потерянное обновление, К-2);
//   • продажа записана раньше прихода (журнал уходит в минус);
//   • возврат без чека.
const path = require('path');
const fs = require('fs');
const os = require('os');
const v1 = path.resolve(process.argv[2]);
const out = path.resolve(process.argv[3]);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-v1-'));
process.env.DATA_DIR = dir;
delete process.env.YDB_CONNECTION_STRING;
const { createStore } = require(path.join(v1, 'src/store'));
const { hashPassword } = require(path.join(v1, 'src/util'));
const Database = require(path.join(v1, 'node_modules/better-sqlite3'));

const DAY = 864e5;
const roman = { login: 'roman', name: 'Роман' }, masha = { login: 'masha', name: 'Маша' };
const ean = n => { const d = String(460000000000 + n).padStart(12, '0'); let s = 0; for (let i = 0; i < 12; i++) s += Number(d[i]) * (i % 2 ? 3 : 1); return d + ((10 - (s % 10)) % 10); };

async function phase1() {
  const s = await createStore();
  await s.saveUser({ login: 'roman', name: 'Роман', pass_hash: hashPassword('secret123'), created_at: '2026-01-10T10:00:00.000Z' });
  await s.saveUser({ login: 'old', name: 'Бывший', pass_hash: hashPassword('oldpass12'), created_at: '2026-01-15T10:00:00.000Z', disabled: true });
  await s.saveUser({ login: 'masha', name: 'Маша', pass_hash: hashPassword('masha1234'), created_at: '2026-02-01T10:00:00.000Z' });
  await s.createSession('a'.repeat(64), 'roman');
  const genres = ['Rock', 'Jazz', 'Electronic', 'Pop', 'Soul'];
  for (let i = 1; i <= 30; i++) {
    const id = 'KN' + String(i).padStart(6, '0');
    await s.createRecord({
      id, artist: ['Аквариум', 'Кино', 'The Beatles', 'Miles Davis', 'Björk', 'Наутилус'][i % 6] + (i > 6 ? ' ' + i : ''), album: 'Альбом ' + i,
      year: 1960 + i, genre: genres[i % 5], style: i % 3 ? 'Classic Rock' : '', country: i % 2 ? 'USSR' : 'UK', condition: i % 2 ? 'VG+/VG' : 'NM',
      price: 1000 + i * 100, box: String(1 + (i % 4)), notes: i === 3 ? 'подписана' : '', discogs_id: i % 7 === 0 ? 1000 + i : null,
      cover: i % 7 === 0 ? `https://i.discogs.com/${i}.jpg` : null, thumb: i % 7 === 0 ? `https://i.discogs.com/${i}-150.jpg` : null,
      label: i % 7 === 0 ? `Мелодия, С60 ${1000 + i}` : '', barcodes: i % 5 === 0 ? [ean(i)] : [],
    }, 2 + (i % 3), roman);
  }
  for (let i = 1; i <= 10; i++) {
    await s.createRecord({ id: 'SD' + String(i).padStart(6, '0'), artist: 'Стереодело ' + i, album: 'LP ' + i, year: 1980 + i, price: 2000 + i * 50, box: 'SD', barcodes: [] }, 1 + (i % 2), masha);
  }
  for (let i = 1; i <= 7; i++) await s.saveDiscogs('KN' + String(i * 7).padStart(6, '0').slice(-8), null);
  for (const i of [7, 14, 21, 28]) {
    const id = 'KN' + String(i).padStart(6, '0');
    await s.saveDiscogs(id, { id: 1000 + i, uri: `https://www.discogs.com/release/${1000 + i}`, title: 'Альбом ' + i, artists: 'Кино', year: 1987, released: '1987', country: 'USSR',
      labels: [{ name: 'Мелодия', catno: 'С60 ' + (1000 + i) }], formats: ['Vinyl LP'], genres: ['Rock'], styles: ['New Wave'], barcodes: [], tracklist: [{ pos: 'A1', title: 'Трек', dur: '3:00' }],
      master_id: null, image: '', thumb: '', lowest_price: 10, num_for_sale: 3, fetched_at: '2026-01-20T10:00:00.000Z' });
  }
  // продажи по одной: магазин, Авито, ярмарка; цена со скидкой
  await s.move('KN000001', -1, 'sale', { price: 1100, user: roman, source: 'shop' });
  await s.move('KN000002', -1, 'sale', { price: 1150, user: masha, source: 'avito' });
  await s.move('SD000001', -1, 'sale', { price: 2050, user: masha, source: 'fair' });
  // чеки из накопителя
  const b1 = await s.moveMany([{ recordId: 'KN000004', delta: -1, price: 1400 }, { recordId: 'KN000005', delta: -2, price: 1500 }, { recordId: 'SD000002', delta: -1, price: 2100 }], 'sale', { user: roman, source: 'shop', note: 'постоянный покупатель' });
  const b2 = await s.moveMany([{ recordId: 'KN000008', delta: -1, price: 1800 }, { recordId: 'KN000009', delta: -1, price: 1900 }], 'sale', { user: masha, source: 'avito' });
  await s.moveMany([{ recordId: 'KN000010', delta: 3 }, { recordId: 'KN000011', delta: 1 }], 'receipt', { user: roman, note: 'закупка' });
  await s.moveMany([{ recordId: 'KN000012', delta: -1 }], 'writeoff', { user: roman, note: 'брак' });
  // возврат по чеку накопителя и по одиночной продаже
  await s.move('KN000005', 1, 'return', { price: 1500, source: 'shop', user: roman, receipt: String(b1.batch), note: 'царапина' });
  const single = (await s.movementsByRecord('KN000002')).find(m => m.kind === 'sale');
  await s.move('KN000002', 1, 'return', { price: 1150, source: 'avito', user: masha, receipt: 'm' + single.id });
  await s.move('KN000013', 3, 'adjust', { note: 'Исправлено вручную', user: roman });
  await s.move('KN000014', -1, 'writeoff', { note: 'потеря', user: masha });
  // импорт
  await s.bulk([{ id: 'KN000031', artist: 'Импорт', album: 'Из Excel', year: 1990, genre: '', country: '', condition: '', price: 900, box: '5', notes: '', qty: 4, discogs_id: null, cover: null, thumb: null, label: '', barcodes: [] }],
    [{ recordId: 'KN000031', delta: 4, kind: 'import', note: 'Импорт из Excel', user: roman }]);
  // ревизия ящика 2 — применена (у KN000001 нашлось на одну больше)
  const st1 = { id: Date.now(), name: 'Ящик 2, 20.01.2026', box: '2', status: 'open', started_by: 'roman', started_by_name: 'Роман', started_at: new Date().toISOString(), finished_at: null };
  await s.saveStocktake(st1);
  for (const code of ['KN000001', 'KN000001', 'KN000005', 'KN000009', 'KN000013', 'KN000017']) await s.addScan(st1.id, { code, box: '2', user: 'roman', user_name: 'Роман' });
  const r1 = s.records.get('KN000001');
  await s.claimStocktake({ ...st1, status: 'applied', finished_at: new Date().toISOString(), codes: ['KN000001', 'KN000005', 'KN000009', 'KN000013', 'KN000017'], scan_count: 6 });
  await s.bulk([{ ...r1, qty: r1.qty + 1 }], [{ recordId: 'KN000001', delta: 1, kind: 'stocktake', note: st1.name, user: roman, stocktakeId: st1.id }]);
  // отменённая ревизия
  await new Promise(r => setTimeout(r, 5));
  const st2 = { id: Date.now(), name: 'Весь магазин, 25.01.2026', box: null, status: 'open', started_by: 'masha', started_by_name: 'Маша', started_at: new Date().toISOString(), finished_at: null };
  await s.saveStocktake(st2);
  await s.addScan(st2.id, { code: 'KN000020', box: null, user: 'masha', user_name: 'Маша' });
  await s.saveStocktake({ ...st2, status: 'cancelled', finished_at: new Date().toISOString(), scan_count: 1 });
  // архив: пластинка без остатка
  const r16 = s.records.get('KN000016');
  await s.move('KN000016', -r16.qty, 'writeoff', { note: 'испорчена', user: roman });
  await s.saveRecord({ ...s.records.get('KN000016'), archived: true, archived_at: new Date().toISOString(), archived_by: 'Роман' });
  await s.close();
}

// сдвиг всего, что уже записано, на 40 дней назад: получится «прошлый месяц»
function shiftBack(file, days) {
  const db = new Database(file);
  const us = days * DAY * 1000, ms = days * DAY;
  const back = iso => (iso ? new Date(Date.parse(iso) - ms).toISOString() : iso);
  const mv = db.prepare('SELECT * FROM movements').all();
  db.prepare('DELETE FROM movements').run();
  const ins = db.prepare('INSERT INTO movements (id, record_id, data) VALUES (?, ?, ?)');
  for (const m of mv) {
    const d = JSON.parse(m.data);
    d.id -= us; d.created_at = back(d.created_at);
    if (d.batch) d.batch -= us;
    if (d.receipt) d.receipt = /^m\d+$/.test(d.receipt) ? 'm' + (Number(d.receipt.slice(1)) - us) : String(Number(d.receipt) - us);
    if (d.stocktake_id) d.stocktake_id -= ms;
    ins.run(d.id, m.record_id, JSON.stringify(d));
  }
  const st = db.prepare('SELECT * FROM stocktakes').all();
  db.prepare('DELETE FROM stocktakes').run();
  for (const r of st) {
    const d = JSON.parse(r.data);
    d.id -= ms; d.started_at = back(d.started_at); d.finished_at = back(d.finished_at);
    db.prepare('INSERT INTO stocktakes (id, data) VALUES (?, ?)').run(d.id, JSON.stringify(d));
  }
  const sc = db.prepare('SELECT * FROM scans').all();
  db.prepare('DELETE FROM scans').run();
  for (const r of sc) {
    const d = JSON.parse(r.data);
    d.id -= us; d.created_at = back(d.created_at);
    db.prepare('INSERT INTO scans (st, id, data) VALUES (?, ?, ?)').run(r.st - ms, r.id - us, JSON.stringify(d));
  }
  for (const r of db.prepare('SELECT * FROM records').all()) {
    const d = JSON.parse(r.data);
    d.created_at = back(d.created_at); d.updated_at = back(d.updated_at);
    if (d.archived_at) d.archived_at = back(d.archived_at);
    db.prepare('UPDATE records SET data = ? WHERE id = ?').run(JSON.stringify(d), r.id);
  }
  db.close();
}

async function phase2() {
  const s = await createStore();
  // этот месяц: продажи, возврат по старому чеку прошлого месяца, открытая ревизия со сканами
  await s.move('KN000003', -1, 'sale', { price: 1300, user: roman, source: 'shop' });
  await s.move('KN000006', -2, 'sale', { price: 1600, user: masha, source: 'fair' });
  const old = (await s.movementsByRecord('KN000008')).find(m => m.kind === 'sale');
  await s.move('KN000008', 1, 'return', { price: 1800, source: 'avito', user: masha, receipt: String(old.batch), note: 'не подошла' });
  await s.moveMany([{ recordId: 'SD000003', delta: -1, price: 2150 }, { recordId: 'KN000007', delta: -1, price: 1700 }], 'sale', { user: roman, source: 'avito' });
  const st3 = { id: Date.now(), name: 'Ящик 3, сейчас', box: '3', status: 'open', started_by: 'masha', started_by_name: 'Маша', started_at: new Date().toISOString(), finished_at: null };
  await s.saveStocktake(st3);
  for (const code of ['KN000002', 'KN000006', 'KN000006', 'KN999999']) await s.addScan(st3.id, { code, box: '3', user: 'masha', user_name: 'Маша' });
  await s.close();
}

// последствия ошибок версии 1
function breakIt(file) {
  const db = new Database(file);
  const set = (id, f) => { const r = db.prepare('SELECT data FROM records WHERE id = ?').get(id); const d = JSON.parse(r.data); f(d); db.prepare('UPDATE records SET data = ? WHERE id = ?').run(JSON.stringify(d), id); };
  set('KN000020', d => { d.qty += 2; });            // остаток больше журнала на 2
  set('KN000021', d => { d.qty -= 1; });            // меньше на 1
  // продажа KN000022 записана раньше прихода
  const first = db.prepare("SELECT min(id) AS id FROM movements WHERE record_id = 'KN000022'").get().id;
  const sid = first - 5000000;
  db.prepare('INSERT INTO movements (id, record_id, data) VALUES (?, ?, ?)').run(sid, 'KN000022', JSON.stringify({ id: sid, record_id: 'KN000022', delta: -1, kind: 'sale', note: '', price: 3200, user: 'roman', user_name: 'Роман', stocktake_id: null, created_at: new Date(sid / 1000).toISOString(), source: 'shop' }));
  set('KN000022', d => { d.qty -= 1; });
  // возврат без чека
  const rid = Date.now() * 1000 - 1000;
  db.prepare('INSERT INTO movements (id, record_id, data) VALUES (?, ?, ?)').run(rid, 'KN000023', JSON.stringify({ id: rid, record_id: 'KN000023', delta: 1, kind: 'return', note: 'старый возврат', price: 3300, user: 'masha', user_name: 'Маша', stocktake_id: null, created_at: new Date(rid / 1000).toISOString(), source: 'shop' }));
  set('KN000023', d => { d.qty += 1; });
  db.prepare("UPDATE meta SET v = v + 1 WHERE k = 'rev'").run();
  db.close();
}

(async () => {
  await phase1();
  const file = path.join(dir, 'kanavka.db');
  shiftBack(file, 40);
  await phase2();
  breakIt(file);
  const db = new Database(file);
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.exec('VACUUM');
  db.close();
  fs.copyFileSync(file, out);
  console.log('Готово:', out, fs.statSync(out).size, 'байт');
})();
