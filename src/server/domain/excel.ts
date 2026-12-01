// Выгрузки в Excel: продажи, движение товара, весь каталог с журналом.
import ExcelJS from 'exceljs';
import { KIND_RU, MONEY_KINDS, OWNERS, SOURCES, ownerOf, type Kind } from '../../shared/codes.js';
import { ruDay, tzOffsetMin } from '../../shared/time.js';
import type { Ctx } from './context.js';
import { allRecs } from './records.js';
import { movementsBetween, salesReport, movesReport, sourceOf, kindName } from './reports.js';

const XL_MONEY = '#,##0 "₽"';
type Col = Partial<ExcelJS.Column> & { header: string; key: string; width: number };

/** Excel не знает часовых поясов: показываем местное время магазина. */
const xlDate = (s: string, tz: string) => { const ms = Date.parse(s); return new Date(ms + tzOffsetMin(ms, tz) * 60000); };

function tableSheet(wb: ExcelJS.Workbook, name: string, columns: Col[], rows: Record<string, unknown>[], { money = [] as string[], date = [] as string[] } = {}) {
  const ws = wb.addWorksheet(name);
  ws.columns = columns;
  rows.forEach(r => ws.addRow(r));
  for (const k of money) ws.getColumn(k).numFmt = XL_MONEY;
  for (const k of date) ws.getColumn(k).numFmt = 'dd.mm.yyyy hh:mm';
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  if (rows.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
  return ws;
}

const releaseCols: Col[] = [
  { header: 'Код', key: 'record_id', width: 11 }, { header: 'Чьё', key: 'owner_name', width: 12 },
  { header: 'Исполнитель', key: 'artist', width: 26 }, { header: 'Альбом', key: 'album', width: 30 },
  { header: 'Лейбл', key: 'label', width: 18 }, { header: 'Кат. номер', key: 'catno', width: 14 }, { header: 'Год', key: 'year', width: 7 },
  { header: 'Состояние', key: 'condition', width: 10 },
];
const discogsLink = (x: { discogs_id: number | null }) => (x.discogs_id ? `https://www.discogs.com/release/${x.discogs_id}` : '');

export interface XlsxFile { name: string; body: Uint8Array }
const toBytes = async (wb: ExcelJS.Workbook) => new Uint8Array(await wb.xlsx.writeBuffer() as ArrayBuffer);

export async function salesXlsx(ctx: Ctx, q: Record<string, unknown>): Promise<XlsxFile> {
  const rep = await salesReport(ctx, q);
  const tz = ctx.cfg.tz;
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Итоги');
  ws.columns = [{ width: 28 }, { width: 12 }, { width: 16 }];
  ws.addRow([`Продажи с ${ruDay(rep.from)} по ${ruDay(rep.to)}${rep.owner ? ', ' + OWNERS[rep.owner] : ''}`]).font = { bold: true, size: 14 };
  ws.addRow([]);
  const head = (...t: string[]) => { const r = ws.addRow(t); r.font = { bold: true }; r.eachCell(c => { c.border = { bottom: { style: 'thin' } }; }); };
  head('', 'Штук', 'Сумма');
  ws.addRow(['Всего', rep.total.count, rep.total.sum]).font = { bold: true };
  ws.addRow(['Продаж (чеков)', rep.total.receipts]);
  if (rep.total.returns.count) ws.addRow(['Возвраты (уже вычтены)', rep.total.returns.count, rep.total.returns.sum]);
  ws.addRow(['Средний чек', null, rep.total.receipts ? Math.round(rep.total.sum / rep.total.receipts) : 0]);
  if (rep.total.profit_sum) {
    ws.addRow(['Закупка проданного', null, rep.total.cost]);
    ws.addRow(['Прибыль', null, rep.total.profit]).font = { bold: true };
    if (rep.total.no_cost) ws.addRow([`Без закупки ${rep.total.no_cost} шт. — в прибыль не вошли`]).font = { italic: true, color: { argb: 'FF666666' } };
  }
  ws.addRow([]);
  head('Чьи пластинки', 'Штук', 'Сумма');
  rep.byOwner.forEach(x => ws.addRow([x.name, x.count, x.sum]));
  ws.addRow([]);
  head('Где продали', 'Штук', 'Сумма');
  rep.bySource.forEach(x => ws.addRow([x.name, x.count, x.sum]));
  ws.addRow([]);
  head('Кто продал', 'Штук', 'Сумма');
  rep.byUser.forEach(x => ws.addRow([x.user, x.count, x.sum]));
  ws.addRow([]);
  head('По дням', 'Штук', 'Сумма');
  rep.byDay.forEach(x => ws.addRow([ruDay(x.day), x.count, x.sum]));
  ws.getColumn(3).numFmt = XL_MONEY;
  tableSheet(wb, 'Продажи', [
    { header: 'Дата', key: 'date', width: 17 }, { header: 'Операция', key: 'kind_name', width: 10 }, ...releaseCols,
    { header: 'Штук', key: 'count', width: 7 }, { header: 'Цена', key: 'price', width: 10 }, { header: 'Сумма', key: 'sum', width: 11 },
    { header: 'Закупка', key: 'cost', width: 10 }, { header: 'Прибыль', key: 'profit', width: 11 },
    { header: 'Где', key: 'source_name', width: 11 }, { header: 'Кто', key: 'user', width: 16 }, { header: 'Комментарий', key: 'note', width: 26 },
    { header: 'Discogs', key: 'discogs', width: 38 },
  ], rep.items.map(it => ({ ...it, date: xlDate(it.date, tz), discogs: discogsLink(it) })), { money: ['price', 'sum', 'cost', 'profit'], date: ['date'] });
  return { name: `kanavka-sales-${rep.from}_${rep.to}${rep.owner ? '-' + rep.owner : ''}.xlsx`, body: await toBytes(wb) };
}

export async function movesXlsx(ctx: Ctx, q: Record<string, unknown>): Promise<XlsxFile> {
  const rep = await movesReport(ctx, q);
  const tz = ctx.cfg.tz;
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Итоги');
  ws.columns = [{ width: 22 }, { width: 12 }, { width: 10 }, { width: 10 }, { width: 14 }, { width: 10 }, { width: 13 }, { width: 12 }];
  ws.addRow([`Движение товара с ${ruDay(rep.from)} по ${ruDay(rep.to)}${rep.owner ? ', ' + OWNERS[rep.owner] : ''}`]).font = { bold: true, size: 14 };
  ws.addRow([]);
  ws.addRow(['', 'На начало', 'Приход', 'Продано', 'Выручка', 'Списано', 'Корректировки', 'На конец']).font = { bold: true };
  rep.byOwner.forEach(x => ws.addRow([x.name, x.start, x.receipt, x.sold, x.revenue, x.writeoff, x.adjust, x.end]));
  const t = rep.totals;
  ws.addRow(['Всего', t.start, t.receipt, t.sold, t.revenue, t.writeoff, t.adjust, t.end]).font = { bold: true };
  ws.getColumn(5).numFmt = XL_MONEY;
  ws.addRow([]);
  ws.addRow(['Остатки — в экземплярах. Продано — за вычетом возвратов. Корректировки — исправления количества и ревизии, со знаком.']).font = { italic: true, color: { argb: 'FF666666' } };
  tableSheet(wb, 'Движения', [
    { header: 'Дата', key: 'date', width: 17 }, ...releaseCols,
    { header: 'Операция', key: 'kind_name', width: 14 }, { header: 'Изменение', key: 'delta', width: 10 }, { header: 'Остаток после', key: 'balance', width: 13 },
    { header: 'Цена', key: 'price', width: 10 }, { header: 'Сумма', key: 'sum', width: 11 }, { header: 'Где продали', key: 'source_name', width: 12 },
    { header: 'Кто', key: 'user', width: 16 }, { header: 'Комментарий', key: 'note', width: 26 }, { header: 'Discogs', key: 'discogs', width: 38 },
  ], rep.items.map(it => ({ ...it, date: xlDate(it.date, tz), discogs: discogsLink(it) })), { money: ['price', 'sum'], date: ['date'] });
  tableSheet(wb, 'Оборот по пластинкам', [
    { header: 'Код', key: 'id', width: 11 }, { header: 'Чьё', key: 'owner_name', width: 12 }, { header: 'Исполнитель', key: 'artist', width: 26 },
    { header: 'Альбом', key: 'album', width: 30 }, { header: 'Лейбл', key: 'label', width: 24 }, { header: 'Год', key: 'year', width: 7 },
    { header: 'На начало', key: 'start', width: 10 }, { header: 'Приход', key: 'receipt', width: 9 }, { header: 'Продано', key: 'sold', width: 9 },
    { header: 'Выручка', key: 'revenue', width: 12 }, { header: 'Списано', key: 'writeoff', width: 9 }, { header: 'Корректировки', key: 'adjust', width: 13 },
    { header: 'На конец', key: 'end', width: 10 },
  ], rep.turnover, { money: ['revenue'] });
  return { name: `kanavka-movement-${rep.from}_${rep.to}${rep.owner ? '-' + rep.owner : ''}.xlsx`, body: await toBytes(wb) };
}

/** Весь каталог и весь журнал — для бухгалтерии и как ещё одна копия данных. */
export async function exportXlsx(ctx: Ctx): Promise<XlsxFile> {
  const tz = ctx.cfg.tz;
  const [recs, moves] = await Promise.all([allRecs(ctx.db), movementsBetween(ctx.db, 0, null)]);
  const byId = new Map(recs.map(r => [r.id, r]));
  const wb = new ExcelJS.Workbook();
  tableSheet(wb, 'Пластинки', [
    { header: 'ID', key: 'id', width: 11 }, { header: 'Чьё', key: 'owner_name', width: 12 }, { header: 'Исполнитель', key: 'artist', width: 28 },
    { header: 'Альбом', key: 'album', width: 36 }, { header: 'Год', key: 'year', width: 7 },
    { header: 'Жанр', key: 'genre', width: 22 }, { header: 'Стиль', key: 'style', width: 26 }, { header: 'Страна', key: 'country', width: 12 },
    { header: 'Состояние', key: 'condition', width: 10 }, { header: 'Кол-во', key: 'qty', width: 8 },
    { header: 'Цена', key: 'price', width: 9 }, { header: 'Закупка', key: 'cost', width: 9 }, { header: 'Ящик', key: 'box', width: 7 },
    { header: 'Лейбл', key: 'label', width: 26 }, { header: 'Штрихкод', key: 'barcode', width: 16 }, { header: 'Discogs', key: 'discogs', width: 40 },
    { header: 'Заметки', key: 'notes', width: 30 }, { header: 'В архиве', key: 'arch', width: 10 }, { header: 'Формат', key: 'media', width: 8 },
  ], recs.sort((a, b) => a.id.localeCompare(b.id)).map(r => ({
    ...r, owner_name: OWNERS[ownerOf(r.id)], barcode: (r.barcodes || []).join(', '), discogs: discogsLink(r), arch: r.archived ? 'да' : '',
  })));
  tableSheet(wb, 'Движения', [
    { header: 'Дата', key: 'date', width: 17 }, { header: 'ID', key: 'record_id', width: 11 },
    { header: 'Исполнитель', key: 'artist', width: 26 }, { header: 'Альбом', key: 'album', width: 32 },
    { header: 'Операция', key: 'kind', width: 18 }, { header: 'Изменение', key: 'delta', width: 10 }, { header: 'Остаток после', key: 'qty_after', width: 13 },
    { header: 'Цена', key: 'price', width: 9 }, { header: 'Где', key: 'source', width: 10 }, { header: 'Кто', key: 'user', width: 16 },
    { header: 'Комментарий', key: 'note', width: 30 }, { header: 'Номер записи', key: 'id', width: 38 },
  ], moves.map(m => {
    const r = byId.get(m.record_id);
    return {
      ...m, date: xlDate(m.created_at, tz), artist: r?.artist ?? '', album: r?.album ?? '', kind: kindName(m),
      user: m.user_name || m.user_login || '', source: MONEY_KINDS.includes(m.kind as Kind) ? SOURCES[sourceOf(m)] : '',
    };
  }), { date: ['date'] });
  const today = new Date(ctx.clock() + tzOffsetMin(ctx.clock(), tz) * 60000).toISOString().slice(0, 10);
  return { name: `kanavka-${today}.xlsx`, body: await toBytes(wb) };
}

export { KIND_RU };
