// Общий слой данных поверх двух баз: SQLite (свой компьютер, тесты) и YDB (Яндекс Облако).
// Правила одинаковые для обеих, чтобы код, проверенный на SQLite, так же работал в облаке:
//  • транзакция сначала читает, а все записи копятся и уходят одним запросом при фиксации;
//  • читать в транзакции строку, которую она уже собралась записать, нельзя (получили бы старое значение);
//  • запись строки — всегда целиком (не указанные колонки становятся пустыми).
import type { ColType, TableDef } from './schema.js';

export type Val = string | number | null;
export type Row = Record<string, Val>;
export type Op = '=' | '>' | '>=' | '<' | '<=' | 'in';
export type Cond = [col: string, op: Op, value: Val | Val[]];

export interface SelectOpts {
  /** вторичный индекс (в YDB — VIEW) */
  index?: string;
  where?: Cond[];
  order?: [col: string, dir: 'asc' | 'desc'][];
  limit?: number;
}

export interface Reader {
  get(table: TableDef, key: Row): Promise<Row | null>;
  /** Несколько строк по первичному ключу (только для таблиц с ключом из одной колонки). */
  getMany(table: TableDef, keys: Val[]): Promise<Row[]>;
  select(table: TableDef, opts?: SelectOpts): Promise<Row[]>;
}

export interface Tx extends Reader {
  upsert(table: TableDef, row: Row): void;
  delete(table: TableDef, key: Row): void;
  /** выполнить после успешной фиксации (один раз, даже если транзакция повторялась) */
  afterCommit(fn: () => void): void;
}

export interface DbStats {
  queries: number; rowsRead: number; rowsWritten: number; txs: number; retries: number;
}

export interface Db extends Reader {
  readonly kind: 'sqlite' | 'ydb';
  readonly stats: DbStats;
  tx<R>(fn: (tx: Tx) => Promise<R>): Promise<R>;
  /** Вся таблица (или её часть) постранично по первичному ключу. */
  scanAll(table: TableDef, where?: Cond[]): Promise<Row[]>;
  ensureSchema(tables: TableDef[]): Promise<void>;
  /** Дописать колонки, появившиеся в новой версии (YDB; при холодном старте функции). */
  ensureColumns?(tables: TableDef[]): Promise<void>;
  clearTable(table: TableDef): Promise<void>;
  /** есть ли таблица (для переноса старых данных) */
  hasTable(name: string): Promise<boolean>;
  /** чтение произвольной таблицы (старые таблицы версии 1); where — только равенство по первой колонке ключа */
  readLegacy(name: string, keyCols: string[], types: Record<string, ColType>, where?: Cond[]): Promise<Row[]>;
  close(): Promise<void>;
}

export class DbError extends Error {
  constructor(message: string, readonly code: 'unavailable' | 'internal' = 'internal') { super(message); }
}

export const PAGE = 1000;

export function newStats(): DbStats {
  return { queries: 0, rowsRead: 0, rowsWritten: 0, txs: 0, retries: 0 };
}

export const keyOf = (table: TableDef, row: Row) => JSON.stringify(table.key.map(k => row[k] ?? null));

export function colType(table: TableDef, col: string): ColType {
  const ty = table.cols[col];
  if (!ty) throw new Error(`Нет колонки ${col} в ${table.name}`);
  return ty;
}

/** Привести строку к полному виду по схеме: все колонки, лишние поля — ошибка (опечатка в коде). */
export function fullRow(table: TableDef, row: Row): Row {
  const out: Row = {};
  for (const k of Object.keys(row)) if (!(k in table.cols)) throw new Error(`Лишнее поле ${k} для ${table.name}`);
  for (const [c, ty] of Object.entries(table.cols)) {
    const v = row[c];
    if (v == null) {
      if (table.key.includes(c)) throw new Error(`Пустой ключ ${c} в ${table.name}`);
      out[c] = null;
    } else if (ty === 'int') {
      if (typeof v !== 'number' || !Number.isSafeInteger(v)) throw new Error(`${table.name}.${c}: ожидалось целое, получено ${String(v)}`);
      out[c] = v;
    } else {
      if (typeof v !== 'string') throw new Error(`${table.name}.${c}: ожидалась строка, получено ${typeof v}`);
      out[c] = v;
    }
  }
  return out;
}

export function keyRow(table: TableDef, key: Row): Row {
  const out: Row = {};
  for (const k of table.key) {
    if (key[k] == null) throw new Error(`Не указан ключ ${k} для ${table.name}`);
    out[k] = key[k];
  }
  return out;
}

/** Запрос SELECT: текст с параметрами $p0, $p1… и описание параметров. */
export interface Built {
  text: string;
  params: { name: string; type: ColType; value: Val | Val[]; list: boolean }[];
}

export function buildSelect(table: TableDef, opts: SelectOpts, dialect: 'sqlite' | 'ydb'): Built {
  const params: Built['params'] = [];
  const conds: string[] = [];
  for (const [col, op, value] of opts.where || []) {
    const type = colType(table, col);
    if (op === 'in') {
      const list = (value as Val[]) || [];
      if (!list.length) { conds.push('1 = 0'); continue; }
      if (dialect === 'ydb') {
        const name = 'p' + params.length;
        params.push({ name, type, value: list, list: true });
        conds.push(`${col} IN $${name}`);
      } else {
        const names = list.map(v => { const name = 'p' + params.length; params.push({ name, type, value: v, list: false }); return '$' + name; });
        conds.push(`${col} IN (${names.join(', ')})`);
      }
    } else {
      if (value == null) throw new Error('Сравнение с пустым значением: ' + col);
      const name = 'p' + params.length;
      params.push({ name, type, value: value as Val, list: false });
      conds.push(`${col} ${op} $${name}`);
    }
  }
  if (opts.index && !table.indexes?.[opts.index]) throw new Error(`Нет индекса ${opts.index} в ${table.name}`);
  const from = dialect === 'ydb' && opts.index ? `${table.name} VIEW ${opts.index}` : table.name;
  let text = `SELECT * FROM ${from}`;
  if (conds.length) text += ' WHERE ' + conds.join(' AND ');
  if (opts.order?.length) {
    for (const [c] of opts.order) colType(table, c);
    text += ' ORDER BY ' + opts.order.map(([c, d]) => `${c} ${d === 'desc' ? 'DESC' : 'ASC'}`).join(', ');
  }
  if (opts.limit != null) text += ` LIMIT ${Math.max(0, Math.floor(opts.limit))}`;
  return { text, params };
}

/** Буфер записей транзакции и проверка «чтение после записи». */
export class WriteBuffer {
  readonly upserts = new Map<TableDef, Map<string, Row>>();
  readonly deletes = new Map<TableDef, Map<string, Row>>();
  readonly touched = new Set<TableDef>();
  readonly after: (() => void)[] = [];

  upsert(table: TableDef, row: Row) {
    const full = fullRow(table, row);
    const k = keyOf(table, full);
    this.deletes.get(table)?.delete(k);
    let m = this.upserts.get(table);
    if (!m) this.upserts.set(table, (m = new Map()));
    m.set(k, full);
    this.touched.add(table);
  }
  delete(table: TableDef, key: Row) {
    const kr = keyRow(table, key);
    const k = keyOf(table, kr);
    this.upserts.get(table)?.delete(k);
    let m = this.deletes.get(table);
    if (!m) this.deletes.set(table, (m = new Map()));
    m.set(k, kr);
    this.touched.add(table);
  }
  guardKey(table: TableDef, key: Row) {
    if (!this.touched.has(table)) return;
    const k = keyOf(table, keyRow(table, key));
    if (this.upserts.get(table)?.has(k) || this.deletes.get(table)?.has(k)) {
      throw new Error(`Чтение строки ${table.name} ${k} после её записи в той же транзакции`);
    }
  }
  guardTable(table: TableDef) {
    if (this.touched.has(table)) throw new Error(`Выборка из ${table.name} после записи в неё в той же транзакции`);
  }
  get size() {
    let n = 0;
    for (const m of this.upserts.values()) n += m.size;
    for (const m of this.deletes.values()) n += m.size;
    return n;
  }
}

/** Склеить страницы первичного ключа: выборка «всё по порядку ключа» без огромных ответов. */
export async function pagedScan(reader: Reader, table: TableDef, where: Cond[] = []): Promise<Row[]> {
  const fixed = new Set(where.filter(c => c[1] === '=').map(c => c[0]));
  const free = table.key.filter(k => !fixed.has(k));
  const out: Row[] = [];
  if (!free.length) return reader.select(table, { where });
  // составной ключ без условия (штрихкоды, сканы, счётчики — небольшие таблицы): одним запросом по порядку ключа
  if (free.length > 1) return reader.select(table, { where, order: free.map(k => [k, 'asc'] as [string, 'asc']) });
  const k = free[0];
  let last: Val = null;
  for (;;) {
    const w: Cond[] = [...where];
    if (last != null) w.push([k, '>', last]);
    const rows = await reader.select(table, { where: w, order: [[k, 'asc']], limit: PAGE });
    out.push(...rows);
    if (rows.length < PAGE) break;
    last = rows[rows.length - 1][k];
  }
  return out;
}

// ---------- запросы внутри транзакции — строго по очереди ----------
// В YDB транзакция живёт на одной сессии, а сессия выполняет запросы по одному: Promise.all из двух чтений
// в одной транзакции SDK отвергает (SessionBusyError, без повтора) — так в 2.9–2.16 падало оформление заказа.
/** YDB: выстроить запросы транзакции в очередь (страховка, если где-то читают параллельно). */
export function oneAtATime() {
  let chain: Promise<unknown> = Promise.resolve();
  return <T>(f: () => Promise<T>): Promise<T> => {
    const p = chain.then(f, f);
    chain = p.catch(() => undefined);
    return p;
  };
}
export const PARALLEL_IN_TX = 'Параллельные запросы в одной транзакции: в YDB так нельзя (SessionBusyError). Читайте по очереди, без Promise.all.';
/** Тестовые базы: параллельное чтение в транзакции — ошибка, как в YDB без очереди. Так тесты ловят такие места. */
export function singleSession() {
  let busy = false;
  return async <T>(f: () => Promise<T>): Promise<T> => {
    if (busy) throw new Error(PARALLEL_IN_TX);
    busy = true;
    try { return await f(); } finally { busy = false; }
  };
}
