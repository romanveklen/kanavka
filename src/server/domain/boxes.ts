// Ящики: номер ящика хранится в карточке пластинки (поле box), здесь — названия и пустые ящики.
import { T } from '../db/schema.js';
import { bad, conflict, notFound } from '../errors.js';
import { BOX_KINDS, MAIN_BOXES, boxKindsOf, boxesOf, isBoxKind, isSovietRec, type BoxKind } from '../../shared/catalog.js';
import { requireOwner } from './users.js';
import { compareBoxes } from '../../shared/codes.js';
import type { Ctx, User } from './context.js';
import { runOp, type TxCtx } from './ops.js';
import { allRecs, getRecs, summary, writeRec } from './records.js';

export interface Box { box: string; name: string; titles: number; copies: number; kind: BoxKind; kind_set: boolean }

/** Версия списка ящиков: меняется при каждой правке — телефоны перечитывают названия только тогда. */
export const BOXES_VER = 'boxes';

export function normBoxCode(v: unknown): string {
  return String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
}

export async function boxNames(r: { scanAll: Ctx['db']['scanAll'] }) {
  return (await r.scanAll(T.boxes)).map(x => ({ box: String(x.code), name: String(x.name || ''), kind: isBoxKind(x.kind) ? x.kind : '' }));
}
/** Ящики «Оценка»: пластинки из них на сайт не попадают. */
export async function appraisalBoxes(r: { select: Ctx['db']['select'] }): Promise<Set<string>> {
  return new Set((await r.select(T.boxes)).filter(b => b.kind === 'appraisal').map(b => String(b.code)));
}

/** Все ящики: из карточек и заведённые вручную (в том числе пустые), с названиями. */
export async function listBoxes(ctx: Ctx): Promise<Box[]> {
  const recs = (await allRecs(ctx.db)).map(summary);
  const used = boxesOf(recs);
  const names = await boxNames(ctx.db);
  const kinds = boxKindsOf(recs, names.map(n => [n.box, n.kind]));
  const set = new Set(names.filter(n => n.kind).map(n => n.box));
  const by = new Map<string, Box>(used.map(b => [b.box, { ...b, name: '', kind: 'foreign', kind_set: false }]));
  for (const n of names) by.set(n.box, { ...(by.get(n.box) || { box: n.box, titles: 0, copies: 0, kind: 'foreign', kind_set: false }), name: n.name });
  for (const b of by.values()) { b.kind = kinds.get(b.box) || 'foreign'; b.kind_set = set.has(b.box); }
  return [...by.values()].sort((a, b) => compareBoxes(a.box, b.box));
}

function bump(t: TxCtx) { t.tx.upsert(T.meta, { k: BOXES_VER, v: t.now, s: t.iso }); }

/** Добавить ящик { box, kind? } или изменить { box, name?, kind? }. Без типа — тип по содержимому (на экране «Ящики» тип выбирают всегда). */
export async function saveBox(ctx: Ctx, me: User, opId: unknown, body: Record<string, unknown>, isNew: boolean) {
  const code = normBoxCode(body.box);
  if (!code) throw bad('Укажите название ящика');
  if (body.kind != null && body.kind !== '' && !isBoxKind(body.kind)) throw bad('Тип ящика: ' + Object.values(BOX_KINDS).join(', '));
  const { result } = await runOp(ctx, me, opId, isNew ? 'box.create' : 'box.update', { code, name: body.name ?? null, kind: body.kind ?? null }, async t => {
    const cur = await t.tx.get(T.boxes, { code });
    if (isNew && cur) throw conflict(`Ящик ${code} уже есть`);
    const name = body.name != null ? String(body.name).trim().replace(/\s+/g, ' ').slice(0, 60) : String(cur?.name || '');
    const kind = isBoxKind(body.kind) ? body.kind : String(cur?.kind || '');
    t.tx.upsert(T.boxes, { code, name, kind, created_at: cur?.created_at ?? t.iso, updated_at: t.iso });
    bump(t);
    return { ok: true, box: code, name, kind };
  });
  return result;
}

/** Убрать ящик из списка: только пустой. */
export async function deleteBox(ctx: Ctx, me: User, opId: unknown, codeRaw: unknown) {
  const code = normBoxCode(codeRaw);
  const inUse = (await allRecs(ctx.db)).filter(r => r.box === code && !r.archived).length;
  if (inUse) throw conflict(`В ящике ${code} лежат пластинки (${inUse}). Сначала переложите их в другой ящик.`);
  const { result } = await runOp(ctx, me, opId, 'box.delete', { code }, async t => {
    if (!(await t.tx.get(T.boxes, { code }))) throw notFound('Такого ящика нет');
    t.tx.delete(T.boxes, { code });
    bump(t);
    return { ok: true, box: code };
  });
  return result;
}

/** Переименовать ящик: у ящика одно название — оно же стоит в карточках. Все пластинки ящика переезжают на новое название
 *  в одной транзакции. Нельзя, если такое название уже занято или по ящику идёт ревизия. */
export async function renameBox(ctx: Ctx, me: User, opId: unknown, fromRaw: unknown, toRaw: unknown) {
  const from = normBoxCode(fromRaw), to = normBoxCode(toRaw);
  if (!from) throw bad('Какой ящик переименовать?');
  if (!to) throw bad('Впишите новое название ящика');
  const all = await allRecs(ctx.db);
  const ids = all.filter(r => r.box === from).map(r => r.id);
  if (to !== from && all.some(r => r.box === to)) throw conflict(`Ящик «${to}» уже есть: выберите другое название`);
  const open = (await ctx.db.scanAll(T.stocktakes)).filter(s => s.status === 'open' && s.box === from);
  if (open.length) throw conflict(`По ящику «${from}» идёт ревизия — сначала завершите её`);
  const { result } = await runOp(ctx, me, opId, 'box.rename', { from, to }, async t => {
    const row = await t.tx.get(T.boxes, { code: from });
    if (to !== from && (await t.tx.get(T.boxes, { code: to }))) throw conflict(`Ящик «${to}» уже есть: выберите другое название`);
    if (!row && !ids.length) throw notFound('Такого ящика нет');
    const recs = await getRecs(t.tx, ids);
    for (const r of recs.values()) {
      if (r.box !== from) continue;   // переложили, пока шло переименование
      const prev = { ...r, barcodes: [...r.barcodes] };
      writeRec(t.tx, { ...r, box: to }, prev, t.now);
    }
    if (to !== from) t.tx.delete(T.boxes, { code: from });
    t.tx.upsert(T.boxes, { code: to, name: '', kind: String(row?.kind || ''), created_at: row?.created_at ?? t.iso, updated_at: t.iso });
    bump(t);
    return { ok: true, box: to, moved: recs.size };
  });
  return result;
}

// ---------- переход на три ящика: «Мелодия», «Зарубежные», «Оценка» ----------
/** Куда пластинка уходит: из ящика, отмеченного «Оценкой», — в «Оценку»; иначе по самой пластинке: советская — «Мелодия». */
function targetOf(r: { box: string; label?: string; country?: string }, appraisal: Set<string>): string {
  if (MAIN_BOXES.includes(r.box)) return r.box;
  if (r.box && appraisal.has(r.box)) return BOX_KINDS.appraisal;
  return isSovietRec(r) ? BOX_KINDS.melodiya : BOX_KINDS.foreign;
}

/** План: сколько пластинок куда уйдёт и какие старые ящики исчезнут. Ничего не меняет. */
export async function mergePlan(ctx: Ctx) {
  const recs = await allRecs(ctx.db);
  const rows = await ctx.db.select(T.boxes);
  const appraisal = new Set(rows.filter(b => b.kind === 'appraisal').map(b => String(b.code)));
  const to = new Map<string, { titles: number; copies: number }>(MAIN_BOXES.map(b => [b, { titles: 0, copies: 0 }]));
  const old = new Map<string, { titles: number; to: Set<string> }>();
  let moving = 0;
  for (const r of recs) {
    const t = targetOf(r, appraisal);
    if (!r.archived) { const x = to.get(t)!; x.titles++; x.copies += r.qty; }
    if (t === r.box) continue;
    moving++;
    if (r.box) { const o = old.get(r.box) || { titles: 0, to: new Set<string>() }; if (!r.archived) o.titles++; o.to.add(t); old.set(r.box, o); }
  }
  for (const b of rows) { const c = String(b.code); if (!MAIN_BOXES.includes(c) && !old.has(c)) old.set(c, { titles: 0, to: new Set() }); }
  const busy = (await ctx.db.scanAll(T.stocktakes)).some(s => s.status === 'open');
  return {
    moving, busy,
    targets: MAIN_BOXES.map(b => ({ box: b, ...to.get(b)! })),
    old: [...old].map(([box, o]) => ({ box, titles: o.titles, to: [...o.to] })).sort((a, b) => compareBoxes(a.box, b.box)),
  };
}

/** Перенести все пластинки (и проданные, и из архива, и без ящика) в три ящика, старые ящики удалить. Только владелец. */
export async function mergeToThree(ctx: Ctx, me: User, opId: unknown) {
  requireOwner(me);
  const open = (await ctx.db.scanAll(T.stocktakes)).filter(s => s.status === 'open');
  if (open.length) throw conflict('Идёт ревизия — сначала завершите или отмените её');
  const ids = (await allRecs(ctx.db)).filter(r => !MAIN_BOXES.includes(r.box)).map(r => r.id);
  const { result } = await runOp(ctx, me, opId, 'box.merge3', { n: ids.length }, async t => {
    const rows = await t.tx.select(T.boxes);
    const appraisal = new Set(rows.filter(b => b.kind === 'appraisal').map(b => String(b.code)));
    const recs = await getRecs(t.tx, ids);
    const moved: Record<string, number> = Object.fromEntries(MAIN_BOXES.map(b => [b, 0]));
    for (const r of recs.values()) {
      const to = targetOf(r, appraisal);
      if (to === r.box) continue;
      const prev = { ...r, barcodes: [...r.barcodes] };
      writeRec(t.tx, { ...r, box: to }, prev, t.now);
      moved[to]++;
    }
    const named = rows.map(b => String(b.code)).filter(c => !MAIN_BOXES.includes(c));
    for (const code of named) t.tx.delete(T.boxes, { code });
    const removed = new Set([...named, ...[...recs.values()].map(r => r.box).filter(b => b && !MAIN_BOXES.includes(b))]);
    for (const [kind, name] of Object.entries(BOX_KINDS)) {
      const cur = rows.find(b => String(b.code) === name);
      t.tx.upsert(T.boxes, { code: name, name: '', kind, created_at: cur?.created_at ?? t.iso, updated_at: t.iso });
    }
    bump(t);
    return { ok: true, moved, removed: removed.size };
  });
  return result;
}
