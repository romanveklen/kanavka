// Подарочные сертификаты. Покупатель выбирает номинал на сайте; после подтверждения оплаты заказа выпускается код.
// Код принимают в сканере как оплату чека: остаток по коду уменьшается, отмена чека возвращает его.
// В выручку товара сертификат не попадает: деньги пришли при продаже сертификата, товар по нему — уже без денег.
import crypto from 'node:crypto';
import { T } from '../db/schema.js';
import type { Reader, Row, Tx } from '../db/db.js';
import { fmtCert, normCert } from '../../shared/codes.js';
import { bad, conflict, forbidden, notFound } from '../errors.js';
import type { Ctx, User } from './context.js';
import { runOp } from './ops.js';
import { getSettings } from './shop.js';

interface Log { at: string; op: string; used: number; by: string; back?: boolean }
export interface Cert {
  code: string; nominal: number; balance: number; created_at: string; created_ms: number; expires_ms: number;
  order: string | null; order_number: number | null; by: string; log: Log[];
}
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // без 0/O и 1/I
export const newCode = () => Array.from(crypto.randomBytes(12), b => ALPHABET[b % 32]).join('');

function fromRow(r: Row): Cert {
  let d: Partial<Cert> = {};
  try { d = JSON.parse(String(r.data || '{}')); } catch { /* пусто */ }
  return {
    code: String(r.code), nominal: Number(r.nominal), balance: Number(r.balance), created_at: String(r.created_at), created_ms: Number(r.created_ms),
    expires_ms: Number(r.expires_ms), order: d.order ?? null, order_number: d.order_number ?? null, by: d.by || '', log: d.log || [],
  };
}
const toRow = (c: Cert): Row => ({
  code: c.code, nominal: c.nominal, balance: c.balance, created_at: c.created_at, created_ms: c.created_ms, expires_ms: c.expires_ms,
  data: JSON.stringify({ order: c.order, order_number: c.order_number, by: c.by, log: c.log }),
});
const view = (c: Cert, now: number) => ({ ...c, code_fmt: fmtCert(c.code), expired: c.expires_ms <= now, active: c.balance > 0 && c.expires_ms > now });

/** Выпустить сертификат внутри транзакции (оплата заказа или выдача в магазине). */
export function issue(tx: Tx, o: { nominal: number; days: number; now: number; iso: string; order?: string; order_number?: number; by: string }): Cert {
  const c: Cert = {
    code: newCode(), nominal: o.nominal, balance: o.nominal, created_at: o.iso, created_ms: o.now, expires_ms: o.now + o.days * 864e5,
    order: o.order ?? null, order_number: o.order_number ?? null, by: o.by, log: [],
  };
  tx.upsert(T.certs, toRow(c));
  return c;
}

async function must(r: Reader, raw: unknown): Promise<Cert> {
  const code = normCert(raw);
  const row = code.length === 12 ? await r.get(T.certs, { code }) : null;
  if (!row) throw notFound('Сертификат с таким кодом не найден');
  return fromRow(row);
}

/** Списать с сертификата в счёт чека (в транзакции продажи). Возвращает, сколько списано. */
export async function redeem(t: { tx: Tx; now: number; iso: string; opId: string; user: User | null }, raw: unknown, sum: number) {
  const c = await must(t.tx, raw);
  if (c.expires_ms <= t.now) throw conflict(`Срок сертификата ${fmtCert(c.code)} истёк`);
  if (c.balance <= 0) throw conflict(`Сертификат ${fmtCert(c.code)} уже использован полностью`);
  const used = Math.min(c.balance, Math.max(0, sum));
  c.balance -= used;
  c.log.push({ at: t.iso, op: t.opId, used, by: t.user?.name || '' });
  t.tx.upsert(T.certs, toRow(c));
  return { code: c.code, code_fmt: fmtCert(c.code), used, left: c.balance };
}
/** Вернуть списанное при отмене чека. */
export async function refund(t: { tx: Tx; iso: string; opId: string; user: User | null }, code: string, used: number) {
  const row = await t.tx.get(T.certs, { code });
  if (!row || used <= 0) return;
  const c = fromRow(row);
  c.balance = Math.min(c.nominal, c.balance + used);
  c.log.push({ at: t.iso, op: t.opId, used: -used, by: t.user?.name || '', back: true });
  t.tx.upsert(T.certs, toRow(c));
}

export async function getCert(ctx: Ctx, raw: string) { return view(await must(ctx.db, raw), ctx.clock()); }

export async function listCerts(ctx: Ctx, user: User) {
  if (user.role === 'cashier') throw forbidden('Список сертификатов видит сотрудник или владелец');
  const now = ctx.clock();
  const certs = (await ctx.db.scanAll(T.certs)).map(fromRow).sort((a, b) => b.created_ms - a.created_ms).map(c => view(c, now));
  return {
    certs,
    total: { count: certs.length, sold: certs.reduce((a, c) => a + c.nominal, 0), used: certs.reduce((a, c) => a + c.nominal - c.balance, 0), left: certs.reduce((a, c) => a + (c.active ? c.balance : 0), 0) },
  };
}

/** Выпустить сертификат в магазине (продан за наличные или переводом). */
export async function staffIssue(ctx: Ctx, user: User, opId: unknown, body: Record<string, unknown>) {
  if (user.role === 'cashier') throw forbidden('Сертификат выпускает сотрудник или владелец');
  const s = await getSettings(ctx);
  const nominal = Math.round(Number(body.nominal));
  if (!Number.isFinite(nominal) || nominal < s.cert_min || nominal % s.cert_step) throw bad(`Номинал — от ${s.cert_min} ₽ с шагом ${s.cert_step} ₽`);
  if (nominal > 1_000_000) throw bad('Слишком большой номинал');
  const { result } = await runOp(ctx, user, opId, 'cert.issue', { nominal }, async t => view(issue(t.tx, { nominal, days: s.cert_days, now: t.now, iso: t.iso, by: user.name }), t.now));
  return result;
}
