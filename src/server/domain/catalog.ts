// Каталог: карточки, поиск, синхронизация каталога с телефоном, Discogs-привязка, архив.
import { savePop } from './popularity.js';
import { T } from '../db/schema.js';
import type { Reader } from '../db/db.js';
import { isFullCondition, isUntracked, looksLikeBarcode, mediaOf, normCode, withBarcode } from '../../shared/codes.js';
import { BOXES_VER, boxNames } from './boxes.js';
import { boxesOf, catalogStats, findByBarcode, nextUnlinked, searchCatalog, type CatalogQuery } from '../../shared/catalog.js';
import { bad, conflict, notFound } from '../errors.js';
import type { Ctx, User } from './context.js';
import { iso } from './context.js';
import {
  type Rec, allRecs, bumpSeries, byBarcode, checkManualCode, cleanFields, codeNumber, emptyRec, fromRow, getRec, mustRec,
  nextCode, seriesCounter, seriesOf, summary, writeRec,
} from './records.js';
import { applyMoves, mvFromRow, type Movement } from './stock.js';
import { runOp, type TxCtx } from './ops.js';
import { labelOf, type Release } from './discogs.js';
import { salesStats } from './reports.js';

// ---------- чтение ----------
export async function listRecords(ctx: Ctx, q: CatalogQuery & { limit?: number; offset?: number }) {
  const r = searchCatalog((await allRecs(ctx.db)).map(summary), q);
  return r;
}

/** Каталог для телефона: всё (since=0) или только изменённое с момента since (мс сервера).
 *  Окно перекрытия 2 минуты: запись, начатая раньше, а зафиксированная позже, не потеряется. */
export const SYNC_OVERLAP_MS = 120_000;
/** Метка «эпохи» каталога: меняется, когда база стирается целиком. */
export const CATALOG_EPOCH = 'catalog_epoch';
export async function catalogSync(ctx: Ctx, sinceRaw: unknown, epochRaw?: unknown, boxesRaw?: unknown) {
  const now = ctx.clock();
  const meta = await ctx.db.getMany(T.meta, [CATALOG_EPOCH, BOXES_VER, 'orders']);
  // версия заказов: телефон перечитывает «Заказы» (и значок на вкладке), только если что-то изменилось
  const ordersVer = String(meta.find(m => m.k === 'orders')?.v || '0');
  const epoch = String(meta.find(m => m.k === CATALOG_EPOCH)?.s || '');
  const boxesVer = String(meta.find(m => m.k === BOXES_VER)?.v || '0');
  // названия ящиков — только если изменились с прошлой синхронизации этого телефона
  const boxes = String(boxesRaw ?? '') === boxesVer ? undefined : await boxNames(ctx.db);
  const since = Number(sinceRaw) || 0;
  // база была стёрта (новая «эпоха»): телефон получает каталог целиком и выбрасывает старую копию
  if (since <= 0 || (epoch && String(epochRaw ?? '') !== epoch)) return { now, epoch, boxesVer, ordersVer, boxes, full: true, records: (await allRecs(ctx.db)).map(summary) };
  const rows = await ctx.db.select(T.records, { index: 'by_updated', where: [['updated_ms', '>=', since - SYNC_OVERLAP_MS]] });
  return { now, epoch, boxesVer, ordersVer, boxes, full: false, records: rows.map(fromRow).filter(r => !isUntracked(r.id)).map(summary) };
}

export async function getDiscogsData(r: Reader, releaseId: number | null): Promise<Release | null> {
  if (!releaseId) return null;
  const row = await r.get(T.discogs, { id: releaseId });
  if (!row) return null;
  try { return JSON.parse(String(row.data)) as Release; } catch { return null; }
}

export async function recordMovements(r: Reader, id: string, limit = 100): Promise<Movement[]> {
  const rows = await r.select(T.movements, { index: 'by_record', where: [['record_id', '=', id]] });
  return rows.map(mvFromRow).sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)).slice(0, limit);
}

export async function getCard(ctx: Ctx, rawId: string) {
  const rec = await mustRec(ctx.db, rawId);
  const [all, d] = await Promise.all([recordMovements(ctx.db, rec.id, 100000), getDiscogsData(ctx.db, rec.discogs_id)]);
  const cancelled = new Set(all.filter(m => m.cancels).map(m => m.cancels!));
  return {
    ...summary(rec), discogs: d,
    movements: all.slice(0, 100).map(m => ({ ...m, cancelled: cancelled.has(m.id) })),
  };
}

export async function lookup(ctx: Ctx, raw: string) {
  const code = normCode(raw);
  let r = code ? await getRec(ctx.db, code) : null;
  if (!r && looksLikeBarcode(raw)) { const m = await byBarcode(ctx.db, raw); if (m.length === 1) r = m[0]; }
  if (!r) return null;
  return summary(r);
}

/** Что бы ни отсканировали: наклейку KN/SD, заводской штрихкод пластинки из базы или новой пластинки. */
export async function scanCode(ctx: Ctx, raw: string, opts: { discogs?: boolean } = {}) {
  const code = normCode(raw);
  let r = code && !isUntracked(code) ? await getRec(ctx.db, code) : null;
  // старая наклейка переведённой пластинки (Канавка ↔ Стереодело) — ведём на новую карточку
  if (r?.archived && r.moved_to) {
    const to = await getRec(ctx.db, r.moved_to);
    if (to) return { kind: 'record' as const, record: summary(to), moved_from: r.id };
  }
  if (r) return { kind: 'record' as const, record: summary(r) };
  if (looksLikeBarcode(raw)) {
    const barcode = raw.replace(/\D/g, '');
    const local = await byBarcode(ctx.db, barcode);
    if (local.length === 1) return { kind: 'record' as const, record: summary(local[0]), by: 'barcode' };
    if (local.length > 1) return { kind: 'records' as const, barcode, records: local.map(summary) };
    if (opts.discogs !== false && ctx.discogs.enabled()) return { kind: 'discogs' as const, barcode, candidates: await ctx.discogs.searchBarcode(barcode) };
    return { kind: 'none' as const, code: barcode, reason: opts.discogs === false ? 'Штрихкода нет в базе' : 'Штрихкода нет в базе, а Discogs не подключён' };
  }
  return { kind: 'none' as const, code, reason: `Код ${code} не найден` };
}

export async function boxes(ctx: Ctx) { return boxesOf((await allRecs(ctx.db)).map(summary)); }

export async function stats(ctx: Ctx, withCatalog = true) {
  const sales = await salesStats(ctx);
  if (!withCatalog) return { sales };
  return { ...catalogStats((await allRecs(ctx.db)).map(summary)), sales };
}

export async function discogsQueue(ctx: Ctx, skip: string[]) {
  const q = nextUnlinked((await allRecs(ctx.db)).map(summary), skip);
  return { left: q.left, next: q.next };
}

export async function recordsByBarcode(ctx: Ctx, code: string) {
  return findByBarcode((await allRecs(ctx.db)).map(summary), code);
}

// ---------- запись ----------
function cleanQty(v: unknown, def: number, min: number) {
  if (v == null || v === '') return def;
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < min || n > 10000) throw bad(`Количество — целое число от ${min} до 10000`);
  return n;
}

/** Новая пластинка (с приходом, если qty > 0). Код — следующий в серии или введённый вручную. */
export async function createRecord(ctx: Ctx, user: User, opId: unknown, body: Record<string, unknown>) {
  const f = cleanFields(body);
  // релиз Discogs, выбранный в форме: обложка, лейбл и номер релиза — из Discogs, остальное — как в форме
  const rel = body.releaseId != null && body.releaseId !== '' ? await ctx.discogs.release(Number(body.releaseId)) : null;
  // обязательные при создании: исполнитель, альбом, цена (остальное можно заполнить потом)
  if (!f.artist && !rel?.artists) throw bad('Укажите исполнителя');
  if (!f.album && !rel?.title) throw bad('Укажите альбом');
  if (f.price == null) throw bad('Укажите цену');
  if (!isFullCondition(f.condition)) throw bad('Выберите состояние пластинки и конверта');
  const qty = cleanQty(body.qty, 1, 0);
  const manual = body.id != null && body.id !== '' ? checkManualCode(body.id) : null;
  const series = manual ? seriesOf(manual.slice(0, 2)) : seriesOf(body.series);
  const { result } = await runOp(ctx, user, opId, 'record.create', { ...body, qty, id: manual, series, releaseId: rel?.id ?? null }, async t => {
    let id: string, n: number, cur: number;
    if (manual) {
      if (await t.tx.get(T.records, { id: manual })) throw conflict(`Код ${manual} уже занят`);
      id = manual; n = codeNumber(manual) || 0;
      cur = await seriesCounter(t.tx, series);
    } else ({ id, n, cur } = await nextCode(t.tx, series));
    let rec: Rec = { ...emptyRec(id, t.now), ...f };
    if (rel) {
      const fromRel: Partial<Rec> = {
        artist: rel.artists || '—', album: rel.title || '', year: rel.year || null, genre: rel.genres.join(', '),
        style: rel.styles.join(', '), country: rel.country || '',
      };
      // пустое поле формы не стирает данные Discogs
      for (const [k, v] of Object.entries(fromRel)) {
        const have = (rec as unknown as Record<string, unknown>)[k];
        if (have === '' || have == null) (rec as unknown as Record<string, unknown>)[k] = v;
      }
      rec = { ...rec, discogs_id: rel.id, cover: rel.image || null, thumb: rel.thumb || rel.image || null, label: labelOf(rel), media: rec.media || mediaOf(rel.formats),
        barcodes: rel.barcodes.reduce((acc, b) => withBarcode(acc, b), f.barcodes || []) };
      saveRelease(t, rel);
    }
    finishCreate(t, rec, qty, rel ? 'Новая пластинка (Discogs)' : 'Новая пластинка');
    bumpSeries(t.tx, series, n, cur);
    return summary(rec);
  });
  return result;
}

/** Общая часть создания: карточка, приход и строка чека. */
function finishCreate(t: TxCtx, rec: Rec, qty: number, note: string) {
  if (qty > 0) {
    const recs = new Map([[rec.id, rec]]);
    const { opLines } = applyMoves(t, recs, [{ recordId: rec.id, kind: 'receipt', delta: qty, note }], { prev: new Map([[rec.id, null]]) });
    t.op = { kind: 'receipt', receipt: true, lines: opLines, note };
  }
  writeRec(t.tx, rec, null, t.now);
}

export async function updateRecord(ctx: Ctx, user: User, opId: unknown, rawId: string, body: Record<string, unknown>) {
  const id = normCode(rawId);
  const f = cleanFields(body);
  if ('artist' in f && !f.artist) throw bad('Исполнитель не может быть пустым');
  const { result } = await runOp(ctx, user, opId, 'record.update', { id, ...f }, async t => {
    const prev = await mustRec(t.tx, id);
    if (!Object.keys(f).length) return summary(prev);
    const rec: Rec = { ...prev, ...f };
    writeRec(t.tx, rec, prev, t.now);
    return summary(rec);
  });
  return result;
}

export async function archiveRecord(ctx: Ctx, user: User, opId: unknown, rawId: string, on: boolean) {
  const id = normCode(rawId);
  const { result } = await runOp(ctx, user, opId, 'record.archive', { id, on }, async t => {
    const prev = await mustRec(t.tx, id);
    if (on && prev.qty > 0) throw bad(`В наличии ${prev.qty} шт. В архив можно убрать только пластинку без остатка: сначала продайте или спишите.`);
    const rec: Rec = { ...prev };
    if (on) { rec.archived = true; rec.archived_at = t.iso; rec.archived_by = user.name; }
    else { rec.archived = false; rec.archived_at = null; rec.archived_by = null; }
    writeRec(t.tx, rec, prev, t.now);
    return summary(rec);
  });
  return result;
}

function saveRelease(t: TxCtx, rel: Release) {
  t.tx.upsert(T.discogs, { id: rel.id, data: JSON.stringify(rel), fetched_at: rel.fetched_at });
  savePop(t.tx, rel, t.now);
}

/** Привязать релиз Discogs. Данные релиза запрашиваются до транзакции, карточка читается заново внутри неё:
 *  продажа, сделанная пока ждали Discogs, не затирается (в версии 1 затиралась). */
export async function linkDiscogs(ctx: Ctx, user: User, opId: unknown, rawId: string, releaseId: unknown, barcode: unknown) {
  const id = normCode(rawId);
  await mustRec(ctx.db, id);
  const rel = await ctx.discogs.release(Number(releaseId));
  const { result } = await runOp(ctx, user, opId, 'discogs.link', { id, releaseId: rel.id, barcode: barcode ?? null }, async t => {
    const prev = await mustRec(t.tx, id);
    const rec: Rec = {
      ...prev,
      discogs_id: rel.id, cover: rel.image || null, thumb: rel.thumb || rel.image || null, label: labelOf(rel),
      barcodes: withBarcode([...new Set([...(prev.barcodes || []), ...rel.barcodes])], barcode),
      // пустые поля дополняем данными Discogs, заполненные не трогаем; стиль всегда из Discogs
      year: prev.year || rel.year || null,
      country: prev.country || rel.country || '',
      media: prev.media || mediaOf(rel.formats),
      genre: prev.genre || rel.genres.join(', '),
      style: rel.styles.join(', '),
    };
    saveRelease(t, rel);
    writeRec(t.tx, rec, prev, t.now);
    return summary(rec);
  });
  return result;
}

export async function unlinkDiscogs(ctx: Ctx, user: User, opId: unknown, rawId: string) {
  const id = normCode(rawId);
  const { result } = await runOp(ctx, user, opId, 'discogs.unlink', { id }, async t => {
    const prev = await mustRec(t.tx, id);
    const rec: Rec = { ...prev, discogs_id: null, cover: null, thumb: null, label: '', style: '', barcodes: [] };
    writeRec(t.tx, rec, prev, t.now);
    return { ok: true, record: summary(rec) };
  });
  return result;
}

/** Новая пластинка прямо из релиза Discogs: приход с заполненной карточкой и следующим кодом серии. */
export async function createFromDiscogs(ctx: Ctx, user: User, opId: unknown, body: Record<string, unknown>) {
  const f = cleanFields(body);
  if (f.price == null) throw bad('Укажите цену');
  if (!isFullCondition(f.condition)) throw bad('Выберите состояние пластинки и конверта');
  const rel = await ctx.discogs.release(Number(body.releaseId));
  const qty = cleanQty(body.qty, 1, 1);
  const series = seriesOf(body.series);
  const { result } = await runOp(ctx, user, opId, 'record.fromDiscogs', { ...body, releaseId: rel.id, qty, series }, async t => {
    const { id, n, cur } = await nextCode(t.tx, series);
    const rec: Rec = {
      ...emptyRec(id, t.now),
      artist: rel.artists || '—', album: rel.title || '', year: rel.year || null, genre: rel.genres.join(', '),
      style: rel.styles.join(', '), country: rel.country || '', media: mediaOf(rel.formats),
      ...f,
      discogs_id: rel.id, cover: rel.image || null, thumb: rel.thumb || rel.image || null, label: labelOf(rel),
      barcodes: withBarcode(rel.barcodes, body.barcode),
    };
    if (!rec.artist) rec.artist = rel.artists || '—';
    if (!rec.media) rec.media = mediaOf(rel.formats);
    saveRelease(t, rel);
    finishCreate(t, rec, qty, 'Новая пластинка (Discogs)');
    bumpSeries(t.tx, series, n, cur);
    return summary(rec);
  });
  return result;
}

export const notFoundRecord = (id: string) => notFound(`Пластинка ${id} не найдена`);
export { iso };
