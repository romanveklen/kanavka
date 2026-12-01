// YDB (Яндекс Облако, serverless). Подключение создаётся один раз на копию функции и переиспользуется.
// Ошибка подключения не роняет процесс: драйвер закрывается, вызывающий получает понятную ошибку,
// следующая попытка начнётся со следующим запросом.
import { Driver } from '@ydbjs/core';
import { query, unsafe } from '@ydbjs/query';
import { Int64, Int64Type, Text, TextType } from '@ydbjs/value/primitive';
import { Optional, OptionalType } from '@ydbjs/value/optional';
import { List } from '@ydbjs/value/list';
import { Struct, StructType } from '@ydbjs/value/struct';
import type { Value } from '@ydbjs/value';
import type { CredentialsProvider } from '@ydbjs/auth';
import type { ColType, TableDef } from './schema.js';
import { ADDED_COLUMNS } from './schema.js';
import {
  type Built, type Cond, type Db, type Row, type SelectOpts, type Tx, type Val, WriteBuffer, DbError, buildSelect,
  colType, keyRow, newStats, oneAtATime, pagedScan,
} from './db.js';

type Q = ReturnType<typeof query>;
type RunQ = (strings: string | TemplateStringsArray, ...values: unknown[]) => any;

// ---------- значения ----------
export function scalar(type: ColType, v: Val): Value {
  if (v == null) throw new Error('Пустое значение там, где нужно значение');
  if (type === 'int') {
    if (typeof v !== 'number' || !Number.isSafeInteger(v)) throw new Error('Ожидалось целое: ' + String(v));
    return new Int64(BigInt(v));
  }
  return new Text(String(v));
}
const itemType = (type: ColType) => (type === 'int' ? new Int64Type() : new TextType());

const structTypes = new WeakMap<TableDef, { full: StructType; key: StructType }>();
export function structsOf(table: TableDef) {
  let s = structTypes.get(table);
  if (!s) {
    const cols = Object.entries(table.cols);
    const full = new StructType(cols.map(([c]) => c),
      cols.map(([c, ty]) => (table.key.includes(c) ? itemType(ty) : new OptionalType(itemType(ty)))));
    const key = new StructType(table.key, table.key.map(c => itemType(colType(table, c))));
    s = { full, key };
    structTypes.set(table, s);
  }
  return s;
}

/** Строка таблицы → Struct для AS_TABLE: ключ — обычные значения, остальное — Optional. */
export function rowStruct(table: TableDef, row: Row): Struct {
  const obj: Record<string, Value> = {};
  for (const [c, ty] of Object.entries(table.cols)) {
    const v = row[c];
    obj[c] = table.key.includes(c) ? scalar(ty, v) : new Optional(v == null ? null : scalar(ty, v), itemType(ty));
  }
  return new Struct(obj, structsOf(table).full);
}
export function keyStruct(table: TableDef, key: Row): Struct {
  const obj: Record<string, Value> = {};
  for (const c of table.key) obj[c] = scalar(colType(table, c), key[c]);
  return new Struct(obj, structsOf(table).key);
}

/** Строка из ответа YDB → обычные значения JS (Int64 приходит как bigint). */
export function decodeRow(r: Record<string, unknown>): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(r)) {
    if (v == null) out[k] = null;
    else if (typeof v === 'bigint') out[k] = Number(v);
    else if (typeof v === 'number' || typeof v === 'string') out[k] = v;
    else if (v instanceof Date) out[k] = v.toISOString();
    else if (v instanceof Uint8Array) out[k] = Buffer.from(v).toString('utf8');
    else out[k] = JSON.stringify(v);
  }
  return out;
}

export function paramValue(p: Built['params'][number]): Value {
  if (p.list) return new List(...(p.value as Val[]).map(v => scalar(p.type, v)));
  return scalar(p.type, p.value as Val);
}

/** Текст запроса записи: все UPSERT и DELETE транзакции одним запросом. */
export function buildFlush(buf: WriteBuffer): { text: string; params: Record<string, Value> } | null {
  const parts: string[] = [];
  const params: Record<string, Value> = {};
  let i = 0;
  for (const [table, rows] of buf.deletes) {
    if (!rows.size) continue;
    const name = 'd' + i++;
    params[name] = new List(...[...rows.values()].map(r => keyStruct(table, r)));
    parts.push(`DELETE FROM ${table.name} ON SELECT * FROM AS_TABLE($${name});`);
  }
  for (const [table, rows] of buf.upserts) {
    if (!rows.size) continue;
    const name = 'w' + i++;
    params[name] = new List(...[...rows.values()].map(r => rowStruct(table, r)));
    parts.push(`UPSERT INTO ${table.name} SELECT * FROM AS_TABLE($${name});`);
  }
  return parts.length ? { text: parts.join('\n'), params } : null;
}

const ydbType: Record<ColType, string> = { text: 'Utf8', int: 'Int64' };

export function createTableSql(t: TableDef): string {
  const cols = Object.entries(t.cols).map(([c, ty]) => `${c} ${ydbType[ty]}${t.key.includes(c) ? ' NOT NULL' : ''}`);
  const idx = Object.entries(t.indexes || {}).map(([n, cs]) => `INDEX ${n} GLOBAL SYNC ON (${cs.join(', ')})`);
  return `CREATE TABLE IF NOT EXISTS ${t.name} (${[...cols, `PRIMARY KEY (${t.key.join(', ')})`, ...idx].join(', ')});`;
}

// ---------- подключение ----------
export interface YdbOptions {
  credentials: CredentialsProvider;
  /** сколько ждать подключения, мс */
  connectTimeoutMs?: number;
  /** предел на транзакцию вместе с повторами, мс */
  txTimeoutMs?: number;
}

export function describeYdbError(e: unknown): string {
  const m = String((e as Error)?.message || e);
  if (/UNAUTHORIZED|Unauthenticated|PERMISSION|access denied|AccessDenied/i.test(m)) return 'нет доступа к базе: проверьте права сервисного аккаунта (роль ydb.editor)';
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|UNAVAILABLE|timeout|aborted/i.test(m)) return 'база не отвечает: проверьте адрес базы YDB_CONNECTION_STRING и сеть';
  if (/SCHEME_ERROR|not found|does not exist/i.test(m)) return 'база или таблица не найдена: ' + m.slice(0, 200);
  return m.slice(0, 300);
}

export async function openYdb(connectionString: string, opts: YdbOptions): Promise<Db> {
  const driver = new Driver(connectionString, {
    credentialsProvider: opts.credentials,
    'ydb.sdk.ready_timeout_ms': opts.connectTimeoutMs ?? 10000,
  });
  try {
    await driver.ready(AbortSignal.timeout(opts.connectTimeoutMs ?? 10000));
  } catch (e) {
    try { driver.close(); } catch { /* ignore */ }
    throw new DbError('Не удалось подключиться к базе: ' + describeYdbError(e), 'unavailable');
  }
  const sql: Q = query(driver);
  const stats = newStats();
  const txTimeout = opts.txTimeoutMs ?? 25000;

  async function run(q: RunQ, text: string, params: Record<string, Value>, readOnly = false): Promise<Row[][]> {
    let x = q`${unsafe(text)}`;
    for (const [k, v] of Object.entries(params)) x = x.parameter(k, v);
    if (readOnly && q === (sql as unknown as RunQ)) x = x.idempotent(true).timeout(15000);
    stats.queries++;
    const res = (await x) as Record<string, unknown>[][];
    return (res || []).map(rs => (rs || []).map(decodeRow));
  }
  /** Таблица создана раньше, а колонка появилась в новой версии — дописать (ALTER TABLE). */
  async function ensureColumns(tables: TableDef[]) {
    for (const t of tables) for (const c of ADDED_COLUMNS[t.name] || []) {
      const has = async () => { try { await run(sql as unknown as RunQ, `SELECT ${c} FROM ${t.name} LIMIT 0;`, {}, true); return true; } catch { return false; } };
      if (await has()) continue;
      try { await run(sql as unknown as RunQ, `ALTER TABLE ${t.name} ADD COLUMN ${c} ${ydbType[t.cols[c]]};`, {}); } catch (e) { if (!(await has())) throw e; }
    }
  }
  const runBuilt = async (q: RunQ, b: Built, readOnly: boolean) => {
    const params: Record<string, Value> = {};
    for (const p of b.params) params[p.name] = paramValue(p);
    const [rows = []] = await run(q, b.text, params, readOnly);
    stats.rowsRead += rows.length;
    return rows;
  };

  const makeReader = (q: RunQ, readOnly: boolean) => {
    const r = {
      async get(table: TableDef, key: Row): Promise<Row | null> {
        const k = keyRow(table, key);
        const rows = await runBuilt(q, buildSelect(table, { where: table.key.map(c => [c, '=', k[c]] as Cond) }, 'ydb'), readOnly);
        return rows[0] || null;
      },
      async getMany(table: TableDef, keys: Val[]): Promise<Row[]> {
        if (table.key.length !== 1) throw new Error('getMany: только для ключа из одной колонки');
        const uniq = [...new Set(keys.filter(k => k != null))];
        const out: Row[] = [];
        for (let i = 0; i < uniq.length; i += 1000) {
          out.push(...(await runBuilt(q, buildSelect(table, { where: [[table.key[0], 'in', uniq.slice(i, i + 1000)]] }, 'ydb'), readOnly)));
        }
        return out;
      },
      select: (table: TableDef, o: SelectOpts = {}) => runBuilt(q, buildSelect(table, o, 'ydb'), readOnly),
    };
    return r;
  };
  const base = makeReader(sql as unknown as RunQ, true);

  const api: Db = {
    kind: 'ydb',
    stats,
    ...base,
    async tx<R>(fn: (tx: Tx) => Promise<R>): Promise<R> {
      stats.txs++;
      let attempt = 0;
      let after: (() => void)[] = [];
      const result = await sql.begin({ isolation: 'serializableReadWrite', idempotent: true, signal: AbortSignal.timeout(txTimeout) }, async (tq) => {
        if (attempt++) stats.retries++;
        const buf = new WriteBuffer();
        const rd = makeReader(tq as unknown as RunQ, false);
        const q1 = oneAtATime();   // сессия транзакции однопоточная — запросы по очереди
        const t: Tx = {
          get: (table, key) => { buf.guardKey(table, key); return q1(() => rd.get(table, key)); },
          getMany: (table, keys) => { for (const k of keys) buf.guardKey(table, { [table.key[0]]: k }); return q1(() => rd.getMany(table, keys)); },
          select: (table, o) => { buf.guardTable(table); return q1(() => rd.select(table, o)); },
          upsert: (table, row) => buf.upsert(table, row),
          delete: (table, key) => buf.delete(table, key),
          afterCommit: f => { buf.after.push(f); },
        };
        const r = await fn(t);
        const w = buildFlush(buf);
        if (w) {
          await run(tq as unknown as RunQ, w.text, w.params);
          stats.rowsWritten += buf.size;
        }
        after = buf.after;
        return r;
      });
      for (const f of after) f();
      return result;
    },
    scanAll: (table: TableDef, where: Cond[] = []) => pagedScan(base, table, where),
    async ensureSchema(tables: TableDef[]) {
      for (const t of tables) await run(sql as unknown as RunQ, createTableSql(t), {});
      await ensureColumns(tables);
    },
    ensureColumns,
    async clearTable(table: TableDef) {
      await run(sql as unknown as RunQ, `DELETE FROM ${table.name};`, {});
    },
    async hasTable(name: string) {
      if (!/^[a-z_][a-z0-9_]*$/i.test(name)) return false;
      try {
        await run(sql as unknown as RunQ, `SELECT * FROM ${name} LIMIT 0;`, {}, true);
        return true;
      } catch (e) {
        if (/SCHEME_ERROR|not found|Cannot find table|does not exist/i.test(String((e as Error).message))) return false;
        throw e;
      }
    },
    async readLegacy(name: string, keyCols: string[], types: Record<string, ColType>, where: Cond[] = []) {
      if (!/^[a-z_][a-z0-9_]*$/i.test(name)) throw new Error('Неверное имя таблицы');
      const def: TableDef = { name, key: keyCols, cols: types };
      return pagedScan(base, def, where);
    },
    async close() {
      try { await (sql as unknown as { [Symbol.asyncDispose]?: () => Promise<void> })[Symbol.asyncDispose]?.(); } catch { /* ignore */ }
      try { driver.close(); } catch { /* ignore */ }
    },
  };
  return api;
}
