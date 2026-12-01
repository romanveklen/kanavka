// SQLite (встроенный в Node 22 модуль node:sqlite): свой компьютер, тесты, перенос со старой версии.
// Несколько процессов на одном файле — допустимо: транзакции берут блокировку записи сразу (BEGIN IMMEDIATE).
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { ColType, TableDef } from './schema.js';
import {
  type Cond, type Db, type Row, type SelectOpts, type Tx, type Val, WriteBuffer, DbError, buildSelect, colType, keyRow,
  newStats, pagedScan, singleSession,
} from './db.js';

const SQLTYPE: Record<ColType, string> = { text: 'TEXT', int: 'INTEGER' };

export function openSqlite(file: string): Db {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(file);
  } catch (e) {
    throw new DbError(`Не открывается файл базы ${file}: ${(e as Error).message}`, 'unavailable');
  }
  db.exec('PRAGMA busy_timeout = 15000');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  const stats = newStats();
  const cache = new Map<string, StatementSync>();
  const prep = (sql: string) => {
    let s = cache.get(sql);
    if (!s) { s = db.prepare(sql); cache.set(sql, s); }
    return s;
  };
  const toParams = (b: ReturnType<typeof buildSelect>) => {
    const o: Record<string, Val> = {};
    for (const p of b.params) o[p.name] = p.value as Val;
    return o;
  };
  const norm = (r: Record<string, unknown>): Row => {
    const out: Row = {};
    for (const [k, v] of Object.entries(r)) out[k] = typeof v === 'bigint' ? Number(v) : (v as Val);
    return out;
  };

  const reader = {
    async get(table: TableDef, key: Row): Promise<Row | null> {
      const k = keyRow(table, key);
      const sql = `SELECT * FROM ${table.name} WHERE ${table.key.map(c => `${c} = $${c}`).join(' AND ')}`;
      stats.queries++;
      const r = prep(sql).get(k as Record<string, Val>) as Record<string, unknown> | undefined;
      if (r) stats.rowsRead++;
      return r ? norm(r) : null;
    },
    async getMany(table: TableDef, keys: Val[]): Promise<Row[]> {
      if (table.key.length !== 1) throw new Error('getMany: только для ключа из одной колонки');
      const uniq = [...new Set(keys.filter(k => k != null))];
      const out: Row[] = [];
      for (let i = 0; i < uniq.length; i += 500) {
        const part = uniq.slice(i, i + 500);
        out.push(...(await reader.select(table, { where: [[table.key[0], 'in', part]] })));
      }
      return out;
    },
    async select(table: TableDef, opts: SelectOpts = {}): Promise<Row[]> {
      const b = buildSelect(table, opts, 'sqlite');
      stats.queries++;
      const rows = (prep(b.text).all(toParams(b)) as Record<string, unknown>[]).map(norm);
      stats.rowsRead += rows.length;
      return rows;
    },
  };

  function flush(buf: WriteBuffer) {
    for (const [table, rows] of buf.deletes) {
      const sql = `DELETE FROM ${table.name} WHERE ${table.key.map(c => `${c} = $${c}`).join(' AND ')}`;
      for (const r of rows.values()) { prep(sql).run(r as Record<string, Val>); stats.rowsWritten++; }
    }
    for (const [table, rows] of buf.upserts) {
      const cols = Object.keys(table.cols);
      const sql = `INSERT OR REPLACE INTO ${table.name} (${cols.join(', ')}) VALUES (${cols.map(c => '$' + c).join(', ')})`;
      for (const r of rows.values()) { prep(sql).run(r as Record<string, Val>); stats.rowsWritten++; }
    }
    if (buf.size) stats.queries++;
  }

  // Внутри процесса транзакции идут по очереди: соединение одно.
  let queue: Promise<unknown> = Promise.resolve();
  let closed = false;

  const api: Db = {
    kind: 'sqlite',
    stats,
    ...reader,
    tx<R>(fn: (tx: Tx) => Promise<R>): Promise<R> {
      const run = queue.then(async () => {
        if (closed) throw new DbError('База закрыта', 'unavailable');
        stats.txs++;
        const buf = new WriteBuffer();
        const one = singleSession();   // как YDB: запросы транзакции — по одному
        const t: Tx = {
          get: (table, key) => { buf.guardKey(table, key); return one(() => reader.get(table, key)); },
          getMany: (table, keys) => { for (const k of keys) buf.guardKey(table, { [table.key[0]]: k }); return one(() => reader.getMany(table, keys)); },
          select: (table, opts) => { buf.guardTable(table); return one(() => reader.select(table, opts)); },
          upsert: (table, row) => buf.upsert(table, row),
          delete: (table, key) => buf.delete(table, key),
          afterCommit: f => { buf.after.push(f); },
        };
        try {
          db.exec('BEGIN IMMEDIATE');
        } catch (e) {
          throw new DbError('База занята другой операцией, повторите через несколько секунд: ' + (e as Error).message, 'unavailable');
        }
        try {
          const r = await fn(t);
          flush(buf);
          db.exec('COMMIT');
          for (const f of buf.after) f();
          return r;
        } catch (e) {
          try { db.exec('ROLLBACK'); } catch { /* уже откатилась */ }
          throw e;
        }
      });
      queue = run.catch(() => undefined);
      return run;
    },
    scanAll: (table: TableDef, where: Cond[] = []) => pagedScan(reader, table, where),
    async ensureSchema(tables: TableDef[]) {
      for (const t of tables) {
        const cols = Object.entries(t.cols).map(([c, ty]) => `${c} ${SQLTYPE[ty]}`).join(', ');
        db.exec(`CREATE TABLE IF NOT EXISTS ${t.name} (${cols}, PRIMARY KEY (${t.key.join(', ')}))`);
        // старые файлы: дописать недостающие колонки
        const have = new Set((db.prepare(`PRAGMA table_info(${t.name})`).all() as { name: string }[]).map(r => r.name));
        for (const [c, ty] of Object.entries(t.cols)) if (!have.has(c)) db.exec(`ALTER TABLE ${t.name} ADD COLUMN ${c} ${SQLTYPE[ty]}`);
        for (const [name, cols2] of Object.entries(t.indexes || {})) {
          cols2.forEach(c => colType(t, c));
          db.exec(`CREATE INDEX IF NOT EXISTS ${t.name}_${name} ON ${t.name} (${cols2.join(', ')})`);
        }
      }
    },
    async clearTable(table: TableDef) {
      await api.tx(async () => { db.exec(`DELETE FROM ${table.name}`); });
    },
    async hasTable(name: string) {
      return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = $n`).get({ n: name });
    },
    async readLegacy(name: string, _keyCols: string[], _types: Record<string, ColType>, where: Cond[] = []) {
      if (!/^[a-z_][a-z0-9_]*$/i.test(name)) throw new Error('Неверное имя таблицы');
      stats.queries++;
      const rows = (db.prepare(`SELECT * FROM ${name}`).all() as Record<string, unknown>[]).map(norm)
        .filter(r => where.every(([c, op, v]) => op === '=' && r[c] === v));
      stats.rowsRead += rows.length;
      return rows;
    },
    async close() {
      await queue.catch(() => undefined);
      if (!closed) { closed = true; db.close(); }
    },
  };
  return api;
}
