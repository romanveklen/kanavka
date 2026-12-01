// Проверка целостности данных: остатки = сумма журнала, остаток после каждой записи, чеки, штрихкоды,
// ревизии, итоги по дням. Запускается командой «./kanavka.sh check-data» и после переноса данных.
import { T } from '../db/schema.js';
import type { Db } from '../db/db.js';
import { MONEY_KINDS, barcodeKey, isUntracked, ownerOf, type Kind } from '../../shared/codes.js';
import { localDay, localMonth } from '../../shared/time.js';
import { fromRow as recFromRow, type Rec } from './records.js';
import { mvFromRow, type Movement } from './stock.js';
import { opFromRow, type OpRow } from './ops.js';

export interface Problem { kind: string; message: string }

/** Контрольные суммы: одинаковые до и после переноса, до и после восстановления из копии. */
export function checksums(recs: Rec[], moves: Movement[], tz: string) {
  const byMonth: Record<string, { count: number; sum: number }> = {};
  const cancelled = new Set(moves.filter(m => m.cancels).map(m => m.cancels!));
  for (const m of moves) {
    if (!MONEY_KINDS.includes(m.kind as Kind) || m.cancels || cancelled.has(m.id)) continue;
    const k = `${localMonth(m.created_at, tz)} ${ownerOf(m.record_id)}`;
    const x = byMonth[k] || (byMonth[k] = { count: 0, sum: 0 });
    x.count += -m.delta; x.sum += -m.delta * (m.price || 0);
  }
  return {
    records: recs.length,
    archived: recs.filter(r => r.archived).length,
    qty_total: recs.reduce((a, r) => a + r.qty, 0),
    value_total: recs.reduce((a, r) => a + r.qty * (r.price || 0), 0),
    linked: recs.filter(r => r.discogs_id).length,
    barcodes: recs.reduce((a, r) => a + new Set(r.barcodes.map(barcodeKey)).size, 0),
    movements: moves.length,
    revenue_by_month: Object.fromEntries(Object.entries(byMonth).sort()),
  };
}

export async function checkData(db: Db, tz: string) {
  const problems: Problem[] = [];
  const add = (kind: string, message: string) => { if (problems.length < 500) problems.push({ kind, message }); };
  const [recRows, mvRows, opRows, bcRows, stRows, scanRows, countRows, dailyRows, userRows] = await Promise.all([
    db.scanAll(T.records), db.scanAll(T.movements), db.scanAll(T.ops), db.scanAll(T.barcodes), db.scanAll(T.stocktakes),
    db.scanAll(T.scans), db.scanAll(T.counts), db.scanAll(T.daily), db.scanAll(T.users),
  ]);
  const recs = recRows.map(recFromRow);
  const moves = mvRows.map(mvFromRow).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const ops = new Map<string, OpRow>(opRows.map(r => { const o = opFromRow(r); return [o.id, o]; }));
  const recById = new Map(recs.map(r => [r.id, r]));
  const mvById = new Map(moves.map(m => [m.id, m]));

  // 1–3. остатки и журнал
  const run = new Map<string, number>(), lastMv = new Map<string, string>();
  for (const m of moves) {
    if (!recById.has(m.record_id)) add('журнал', `Запись ${m.id}: пластинки ${m.record_id} нет в каталоге`);
    const q = isUntracked(m.record_id) ? 0 : (run.get(m.record_id) || 0) + m.delta;   // «Мелодия» без остатка
    run.set(m.record_id, q);
    lastMv.set(m.record_id, m.id);
    if (q !== m.qty_after) add('журнал', `${m.record_id}: после записи ${m.id} остаток по журналу ${q}, а записано ${m.qty_after}`);
    // перенесённая история версии 1 могла уходить в минус (об этом сказано в отчёте переноса); новые записи — нет
    if (q < 0 && m.legacy_id == null) add('журнал', `${m.record_id}: остаток уходит в минус (${q}) после записи ${m.id}`);
  }
  for (const r of recs) {
    if (!Number.isSafeInteger(r.qty) || r.qty < 0) add('остаток', `${r.id}: неверный остаток ${r.qty}`);
    const j = run.get(r.id) || 0;
    if (j !== r.qty) add('остаток', `${r.id}: в карточке ${r.qty} шт., по журналу ${j} шт.`);
    if ((lastMv.get(r.id) || null) !== (r.last_mv || null)) add('остаток', `${r.id}: последняя запись журнала не совпадает с карточкой`);
  }
  // 4–6. чеки и отмены
  for (const m of moves) {
    const op = ops.get(m.op_id);
    if (!op) { add('чеки', `Запись ${m.id}: нет операции ${m.op_id}`); continue; }
    if (!op.lines.some(l => l.mid === m.id)) add('чеки', `Запись ${m.id} не входит в строки операции ${m.op_id}`);
    if (m.cancels) {
      const orig = mvById.get(m.cancels);
      if (!orig) add('отмены', `Запись ${m.id} отменяет несуществующую ${m.cancels}`);
      else if (orig.delta !== -m.delta || orig.record_id !== m.record_id) add('отмены', `Запись ${m.id} не зеркальна отменённой ${m.cancels}`);
    }
  }
  for (const op of ops.values()) {
    for (const l of op.lines) {
      const m = mvById.get(l.mid);
      if (!m) { add('чеки', `Операция ${op.id}: строки ${l.mid} нет в журнале`); continue; }
      if (m.op_id !== op.id) add('чеки', `Операция ${op.id}: строка ${l.mid} записана с другой операцией`);
      if (l.cancelled_by) {
        const c = mvById.get(l.cancelled_by);
        if (!c || c.cancels !== l.mid) add('отмены', `Операция ${op.id}: отмена строки ${l.mid} не найдена в журнале`);
      }
    }
    if (op.kind === 'sale') {
      const sold = new Map<string, number>(), back = new Map<string, number>();
      for (const l of op.lines) if (!l.cancelled_by) sold.set(l.record_id, (sold.get(l.record_id) || 0) - l.delta);
      for (const r of op.returns) if (!r.cancelled_by) back.set(r.record_id, (back.get(r.record_id) || 0) + r.count);
      for (const [id, n] of back) if (n > (sold.get(id) || 0)) add('возвраты', `Чек ${op.id}: по ${id} вернули ${n}, а продали ${sold.get(id) || 0}`);
    }
  }
  // 7. штрихкоды
  const want = new Set<string>();
  for (const r of recs) for (const b of r.barcodes) { const k = barcodeKey(b); if (k) want.add(k + ' ' + r.id); }
  const have = new Set(bcRows.map(b => `${b.code} ${b.record_id}`));
  for (const k of want) if (!have.has(k)) add('штрихкоды', `Нет строки поиска для штрихкода ${k}`);
  for (const k of have) if (!want.has(k)) add('штрихкоды', `Лишняя строка поиска штрихкода ${k}`);
  // 8. ревизии
  const scansBy = new Map<string, number>(), totalBy = new Map<string, number>();
  for (const s of scanRows) {
    scansBy.set(`${s.stocktake_id} ${s.code}`, (scansBy.get(`${s.stocktake_id} ${s.code}`) || 0) + 1);
    totalBy.set(String(s.stocktake_id), (totalBy.get(String(s.stocktake_id)) || 0) + 1);
  }
  for (const c of countRows) {
    const n = scansBy.get(`${c.stocktake_id} ${c.code}`) || 0;
    if (n !== Number(c.count)) add('ревизии', `Ревизия ${c.stocktake_id}, код ${c.code}: счётчик ${c.count}, сканов ${n}`);
  }
  for (const s of stRows) {
    const n = totalBy.get(String(s.id)) || 0;
    if (n !== Number(s.scan_total)) add('ревизии', `Ревизия ${s.id}: сканов ${n}, а в счётчике ${s.scan_total}`);
  }
  // 9. итоги по дням
  const daily = new Map<string, { count: number; sum: number }>();
  for (const m of moves) {
    if (!MONEY_KINDS.includes(m.kind as Kind)) continue;
    const at = m.cancels ? mvById.get(m.cancels)?.created_at || m.created_at : m.created_at;
    const d = localDay(at, tz);
    const x = daily.get(d) || { count: 0, sum: 0 };
    x.count += -m.delta; x.sum += -m.delta * (m.price || 0);
    daily.set(d, x);
  }
  const dRows = new Map(dailyRows.map(r => [String(r.day), { count: Number(r.count), sum: Number(r.sum) }]));
  for (const [d, x] of daily) {
    const y = dRows.get(d) || { count: 0, sum: 0 };
    if (x.count !== y.count || x.sum !== y.sum) add('итоги по дням', `${d}: по журналу ${x.count} шт. на ${x.sum} ₽, в итогах ${y.count} шт. на ${y.sum} ₽`);
  }
  for (const [d, y] of dRows) if (!daily.has(d) && (y.count || y.sum)) add('итоги по дням', `${d}: в итогах ${y.count} шт., а в журнале продаж нет`);
  // 10. сотрудники
  if (!userRows.some(u => u.role === 'owner' && !u.disabled)) add('сотрудники', 'Нет ни одного действующего владельца: создайте командой «./kanavka.sh owner»');

  return {
    ok: problems.length === 0, problems,
    counts: { records: recs.length, movements: moves.length, ops: ops.size, stocktakes: stRows.length, scans: scanRows.length, users: userRows.length },
    checksums: checksums(recs, moves, tz),
  };
}
