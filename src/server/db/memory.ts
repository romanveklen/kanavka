// База в памяти с теми же правилами, что SQLite и YDB.
//  • проверка переноса «насухо» (в облачной функции нет файловой базы) и быстрые тесты;
//  • режим occ — как в YDB: транзакции идут одновременно, при фиксации проверяется, не изменил ли кто-то
//    прочитанные строки; если изменил — транзакция повторяется с начала (так тесты ловят ошибки,
//    которые на SQLite не видны, потому что там транзакции идут строго по очереди).
import type { ColType, TableDef } from './schema.js';
import {
  type Cond, type Db, type Row, type SelectOpts, type Tx, type Val, WriteBuffer, colType, fullRow, keyOf, keyRow, newStats, pagedScan, singleSession,
} from './db.js';

function cmp(a: Val, b: Val): number {
  if (a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface MemoryOptions {
  /** оптимистичные транзакции с повтором, как в YDB */
  occ?: boolean;
  maxRetries?: number;
  /** для тестов: вызывается после чтений транзакции, перед фиксацией (можно бросить ошибку или сделать «чужую» запись) */
  beforeCommit?: (info: { attempt: number; tables: string[] }) => Promise<void> | void;
  legacy?: Record<string, Row[]>;
}

export class ConflictError extends Error {
  constructor() { super('ABORTED: строки изменены другой транзакцией'); }
}

export function openMemory(opts: MemoryOptions | Record<string, Row[]> = {}): Db & { opts: MemoryOptions } {
  const o: MemoryOptions = 'occ' in opts || 'beforeCommit' in opts || 'maxRetries' in opts || 'legacy' in opts
    ? (opts as MemoryOptions) : { legacy: opts as Record<string, Row[]> };
  const legacy = o.legacy || {};
  const tables = new Map<string, Map<string, { row: Row; ver: number }>>();
  const tableVer = new Map<string, number>();
  let clock = 0;
  const stats = newStats();
  const tab = (t: TableDef) => {
    let m = tables.get(t.name);
    if (!m) { m = new Map(); tables.set(t.name, m); tableVer.set(t.name, 0); }
    return m;
  };
  const match = (row: Row, where: Cond[]) => where.every(([c, op, v]) => {
    const x = row[c];
    if (op === 'in') return (v as Val[]).some(y => cmp(x, y) === 0);
    if (x == null) return false;
    const r = cmp(x, v as Val);
    return op === '=' ? r === 0 : op === '>' ? r > 0 : op === '>=' ? r >= 0 : op === '<' ? r < 0 : r <= 0;
  });

  // чтение с записью версий прочитанного (для проверки при фиксации)
  type ReadLog = { rows: Map<string, number>; scans: Map<string, number> };
  const makeReader = (log: ReadLog | null) => {
    const r = {
      async get(t: TableDef, key: Row) {
        stats.queries++;
        const k = keyOf(t, keyRow(t, key));
        const e = tab(t).get(k);
        log?.rows.set(t.name + '\u0000' + k, e?.ver ?? 0);
        if (e) stats.rowsRead++;
        await Promise.resolve();
        return e ? { ...e.row } : null;
      },
      async getMany(t: TableDef, keys: Val[]) {
        if (t.key.length !== 1) throw new Error('getMany: только для ключа из одной колонки');
        stats.queries++;
        const out: Row[] = [];
        for (const kv of new Set(keys.filter(x => x != null))) {
          const k = keyOf(t, { [t.key[0]]: kv });
          const e = tab(t).get(k);
          log?.rows.set(t.name + '\u0000' + k, e?.ver ?? 0);
          if (e) out.push({ ...e.row });
        }
        stats.rowsRead += out.length;
        await Promise.resolve();
        return out;
      },
      async select(t: TableDef, s: SelectOpts = {}) {
        stats.queries++;
        for (const [c] of s.where || []) colType(t, c);
        if (s.index && !t.indexes?.[s.index]) throw new Error(`Нет индекса ${s.index} в ${t.name}`);
        tab(t);
        log?.scans.set(t.name, tableVer.get(t.name) || 0);
        let rows = [...tab(t).values()].map(e => e.row).filter(row => match(row, s.where || []));
        const order = s.order?.length ? s.order : t.key.map(k => [k, 'asc'] as [string, 'asc']);
        rows.sort((a, b) => { for (const [c, d] of order) { const x = cmp(a[c], b[c]); if (x) return d === 'desc' ? -x : x; } return 0; });
        if (s.limit != null) rows = rows.slice(0, s.limit);
        stats.rowsRead += rows.length;
        await Promise.resolve();
        return rows.map(x => ({ ...x }));
      },
    };
    return r;
  };
  const base = makeReader(null);

  function apply(buf: WriteBuffer) {
    clock++;
    for (const [tb, rows] of buf.deletes) {
      for (const k of rows.keys()) { if (tab(tb).delete(k)) stats.rowsWritten++; }
      tableVer.set(tb.name, clock);
    }
    for (const [tb, rows] of buf.upserts) {
      for (const [k, row] of rows) { tab(tb).set(k, { row: fullRow(tb, row), ver: clock }); stats.rowsWritten++; }
      tableVer.set(tb.name, clock);
    }
  }
  function valid(log: ReadLog) {
    for (const [key, ver] of log.rows) {
      const [tn, k] = key.split('\u0000');
      if ((tables.get(tn)?.get(k)?.ver ?? 0) !== ver) return false;
    }
    for (const [tn, ver] of log.scans) if ((tableVer.get(tn) || 0) !== ver) return false;
    return true;
  }

  let queue: Promise<unknown> = Promise.resolve();
  async function attemptTx<R>(fn: (tx: Tx) => Promise<R>, attempt: number): Promise<{ ok: true; r: R; after: (() => void)[] } | { ok: false }> {
    const log: ReadLog = { rows: new Map(), scans: new Map() };
    const rd = makeReader(o.occ ? log : null);
    const buf = new WriteBuffer();
    const one = singleSession();   // как YDB: запросы транзакции — по одному
    const t: Tx = {
      get: (tb, key) => { buf.guardKey(tb, key); return one(() => rd.get(tb, key)); },
      getMany: (tb, keys) => { for (const k of keys) buf.guardKey(tb, { [tb.key[0]]: k }); return one(() => rd.getMany(tb, keys)); },
      select: (tb, s) => { buf.guardTable(tb); return one(() => rd.select(tb, s)); },
      upsert: (tb, row) => buf.upsert(tb, row),
      delete: (tb, key) => buf.delete(tb, key),
      afterCommit: f => { buf.after.push(f); },
    };
    const r = await fn(t);
    if (o.beforeCommit) await o.beforeCommit({ attempt, tables: [...buf.touched].map(x => x.name) });
    if (o.occ && !valid(log)) return { ok: false };
    apply(buf);       // проверка и запись — без await между ними: атомарно
    return { ok: true, r, after: buf.after };
  }

  const api: Db & { opts: MemoryOptions } = {
    kind: 'sqlite',
    stats,
    opts: o,
    ...base,
    tx<R>(fn: (tx: Tx) => Promise<R>): Promise<R> {
      stats.txs++;
      const run = async () => {
        const max = o.maxRetries ?? 50;
        for (let attempt = 0; attempt <= max; attempt++) {
          if (attempt) stats.retries++;
          const res = await attemptTx(fn, attempt);
          if (res.ok) { for (const f of res.after) f(); return res.r; }
          await new Promise(r => setTimeout(r, Math.random() * 3));
        }
        throw new ConflictError();
      };
      if (o.occ) return run();
      const p = queue.then(run);
      queue = p.catch(() => undefined);
      return p;
    },
    scanAll: (t: TableDef, where: Cond[] = []) => pagedScan(base, t, where),
    async ensureSchema(ts: TableDef[]) { for (const t of ts) tab(t); },
    async clearTable(t: TableDef) { tab(t).clear(); clock++; tableVer.set(t.name, clock); },
    async hasTable(name: string) { return tables.has(name) || name in legacy; },
    async readLegacy(name: string, _k: string[], _ty: Record<string, ColType>, where: Cond[] = []) {
      return (legacy[name] || []).filter(r => match(r, where)).map(r => ({ ...r }));
    },
    async close() { /* нечего закрывать */ },
  };
  return api;
}
