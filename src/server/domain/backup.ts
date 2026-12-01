// Резервные копии: все таблицы версии 2 в один файл JSON (сжатый gzip) с контрольными суммами.
// В облаке копия кладётся в бакет Object Storage каждый день (триггер-таймер) и по команде;
// хранятся последние BACKUP_KEEP копий. На своём компьютере — в папку data/backups.
import zlib from 'node:zlib';
import { ALL_TABLES, SCHEMA_VERSION, T } from '../db/schema.js';
import type { Db, Row } from '../db/db.js';
import { bad } from '../errors.js';
import type { Ctx } from './context.js';
import { iso } from './context.js';
import { fromRow as recFromRow } from './records.js';
import { mvFromRow } from './stock.js';
import { checksums } from './check.js';

export interface Dump {
  format: 'kanavka-backup'; version: 2; schema: number; created_at: string;
  tables: Record<string, Row[]>;
  counts: Record<string, number>;
  checksums: ReturnType<typeof checksums>;
}

// служебные таблицы, которые в копию не нужны: входы (после восстановления все входят заново) и попытки входа
// входы и телефоны для уведомлений в копию не попадают: после восстановления входят и включают уведомления заново
const SKIP = new Set([T.sessions.name, T.login_attempts.name, T.push.name]);

export async function dump(db: Db, nowMs: number, tz: string): Promise<Dump> {
  const tables: Record<string, Row[]> = {};
  for (const t of ALL_TABLES) if (!SKIP.has(t.name)) tables[t.name] = await db.scanAll(t);
  const counts = Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, v.length]));
  const cs = checksums(tables[T.records.name].map(recFromRow), tables[T.movements.name].map(mvFromRow), tz);
  return { format: 'kanavka-backup', version: 2, schema: SCHEMA_VERSION, created_at: iso(nowMs), tables, counts, checksums: cs };
}

export const pack = (d: Dump) => zlib.gzipSync(Buffer.from(JSON.stringify(d)), { level: 9 });
export function unpack(buf: Uint8Array): Dump {
  let text: string;
  try { text = (buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf) : Buffer.from(buf)).toString('utf8'); }
  catch { throw bad('Файл копии повреждён (не распаковывается)'); }
  let d: Dump;
  try { d = JSON.parse(text); } catch { throw bad('Файл копии повреждён (не JSON)'); }
  if (d?.format !== 'kanavka-backup' || d.version !== 2 || !d.tables) throw bad('Это не резервная копия Канавки версии 2');
  if (d.schema > SCHEMA_VERSION) throw bad('Копия сделана более новой версией приложения: сначала обновите приложение');
  for (const [name, n] of Object.entries(d.counts || {})) {
    if ((d.tables[name] || []).length !== n) throw bad(`Копия неполная: в таблице ${name} ${d.tables[name]?.length ?? 0} строк вместо ${n}`);
  }
  return d;
}

/** Восстановить всё из копии: таблицы очищаются и заполняются заново, затем сверяются контрольные суммы. */
export async function restore(db: Db, d: Dump, tz: string) {
  await db.ensureSchema(ALL_TABLES);
  const known = new Map(ALL_TABLES.map(t => [t.name, t]));
  for (const name of Object.keys(d.tables)) if (!known.has(name)) throw bad(`В копии неизвестная таблица ${name}`);
  for (const t of ALL_TABLES) {
    if (SKIP.has(t.name) && !(t.name in d.tables)) { await db.clearTable(t); continue; }
    await db.clearTable(t);
    const rows = d.tables[t.name] || [];
    for (let i = 0; i < rows.length; i += 400) {
      const part = rows.slice(i, i + 400);
      await db.tx(async tx => { for (const r of part) tx.upsert(t, r); });
    }
  }
  const after = await dump(db, Date.now(), tz);
  const a = JSON.stringify(d.checksums), b = JSON.stringify(after.checksums);
  const countsOk = Object.entries(d.counts).every(([k, n]) => after.counts[k] === n);
  if (a !== b || !countsOk) throw new Error('После восстановления контрольные суммы не совпали с копией. Повторите восстановление.');
  return { ok: true, counts: after.counts, checksums: after.checksums };
}

// ---------- Object Storage (S3 API, авторизация IAM-токеном функции) ----------
export interface Storage { put(key: string, body: Uint8Array, type?: string): Promise<void>; get(key: string): Promise<Uint8Array>; list(prefix: string): Promise<{ key: string; size: number; modified: string }[]>; del(key: string): Promise<void> }

export function objectStorage(api: string, bucket: string, token: () => string, f: typeof fetch = fetch): Storage {
  if (!bucket) throw new Error('Не задан бакет для резервных копий (BACKUP_BUCKET)');
  const url = (key: string) => `${api}/${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;
  const h = () => ({ Authorization: `Bearer ${token()}` });
  const fail = async (res: Response, what: string) => {
    const text = await res.text().catch(() => '');
    const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1] || String(res.status);
    const hint = res.status === 403 ? ' (у сервисного аккаунта функции нет роли storage.editor на бакет)' : res.status === 404 ? ' (нет такого бакета или файла)' : '';
    return new Error(`Object Storage: ${what} — ошибка ${code}${hint}`);
  };
  return {
    async put(key, body, type = 'application/gzip') {
      const res = await f(url(key), { method: 'PUT', headers: { ...h(), 'Content-Type': type }, body, signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw await fail(res, 'не удалось записать файл');
    },
    async get(key) {
      const res = await f(url(key), { headers: h(), signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw await fail(res, 'не удалось прочитать копию ' + key);
      return new Uint8Array(await res.arrayBuffer());
    },
    async list(prefix) {
      const out: { key: string; size: number; modified: string }[] = [];
      let token2 = '';
      for (let i = 0; i < 20; i++) {
        const q = new URLSearchParams({ 'list-type': '2', prefix, ...(token2 ? { 'continuation-token': token2 } : {}) });
        const res = await f(`${api}/${bucket}?${q}`, { headers: h(), signal: AbortSignal.timeout(30000) });
        if (!res.ok) throw await fail(res, 'не удалось получить список копий');
        const xml = await res.text();
        for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const g = (tag: string) => new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(m[1])?.[1] || '';
          out.push({ key: g('Key').replace(/&amp;/g, '&'), size: Number(g('Size')), modified: g('LastModified') });
        }
        token2 = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1] || '';
        if (!/<IsTruncated>true<\/IsTruncated>/.test(xml) || !token2) break;
      }
      return out.sort((a, b) => a.key.localeCompare(b.key));
    },
    async del(key) {
      const res = await f(url(key), { method: 'DELETE', headers: h(), signal: AbortSignal.timeout(30000) });
      if (!res.ok && res.status !== 404) throw await fail(res, 'не удалось удалить старую копию');
    },
  };
}

export const PREFIX = 'backups/';
const stamp = (ms: number) => iso(ms).replace(/[-:]/g, '').replace('T', '-').slice(0, 15);   // 20261027-140512 (UTC)

export async function backupTo(ctx: Ctx, st: Storage, label = 'daily') {
  const d = await dump(ctx.db, ctx.clock(), ctx.cfg.tz);
  const body = pack(d);
  const key = `${PREFIX}kanavka-${stamp(ctx.clock())}-${label}.json.gz`;
  await st.put(key, body);
  // старые копии: храним последние N ежедневных; копии «перед восстановлением» и ручные — тоже не больше N
  const all = (await st.list(PREFIX)).filter(x => /\.json\.gz$/.test(x.key));
  const old = all.slice(0, Math.max(0, all.length - ctx.cfg.backupKeep));
  for (const x of old) await st.del(x.key);
  return { key, size: body.length, counts: d.counts, removed: old.length };
}

export async function restoreFrom(ctx: Ctx, st: Storage, key: string) {
  if (!key || !key.startsWith(PREFIX) || key.includes('..')) throw bad('Укажите имя копии из списка (backups/…)');
  const d = unpack(await st.get(key));
  const safety = await backupTo(ctx, st, 'before-restore');
  const r = await restore(ctx.db, d, ctx.cfg.tz);
  return { ...r, restored: key, safety: safety.key };
}
