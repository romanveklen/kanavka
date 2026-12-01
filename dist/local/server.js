var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};
var __export = (target, all) => {
  for (var name2 in all)
    __defProp(target, name2, { get: all[name2], enumerable: true });
};

// src/server/db/db.ts
function newStats() {
  return { queries: 0, rowsRead: 0, rowsWritten: 0, txs: 0, retries: 0 };
}
function colType(table, col) {
  const ty = table.cols[col];
  if (!ty) throw new Error(`\u041D\u0435\u0442 \u043A\u043E\u043B\u043E\u043D\u043A\u0438 ${col} \u0432 ${table.name}`);
  return ty;
}
function fullRow(table, row) {
  const out = {};
  for (const k of Object.keys(row)) if (!(k in table.cols)) throw new Error(`\u041B\u0438\u0448\u043D\u0435\u0435 \u043F\u043E\u043B\u0435 ${k} \u0434\u043B\u044F ${table.name}`);
  for (const [c, ty] of Object.entries(table.cols)) {
    const v = row[c];
    if (v == null) {
      if (table.key.includes(c)) throw new Error(`\u041F\u0443\u0441\u0442\u043E\u0439 \u043A\u043B\u044E\u0447 ${c} \u0432 ${table.name}`);
      out[c] = null;
    } else if (ty === "int") {
      if (typeof v !== "number" || !Number.isSafeInteger(v)) throw new Error(`${table.name}.${c}: \u043E\u0436\u0438\u0434\u0430\u043B\u043E\u0441\u044C \u0446\u0435\u043B\u043E\u0435, \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u043E ${String(v)}`);
      out[c] = v;
    } else {
      if (typeof v !== "string") throw new Error(`${table.name}.${c}: \u043E\u0436\u0438\u0434\u0430\u043B\u0430\u0441\u044C \u0441\u0442\u0440\u043E\u043A\u0430, \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u043E ${typeof v}`);
      out[c] = v;
    }
  }
  return out;
}
function keyRow(table, key) {
  const out = {};
  for (const k of table.key) {
    if (key[k] == null) throw new Error(`\u041D\u0435 \u0443\u043A\u0430\u0437\u0430\u043D \u043A\u043B\u044E\u0447 ${k} \u0434\u043B\u044F ${table.name}`);
    out[k] = key[k];
  }
  return out;
}
function buildSelect(table, opts, dialect) {
  const params = [];
  const conds = [];
  for (const [col, op, value] of opts.where || []) {
    const type = colType(table, col);
    if (op === "in") {
      const list2 = value || [];
      if (!list2.length) {
        conds.push("1 = 0");
        continue;
      }
      if (dialect === "ydb") {
        const name2 = "p" + params.length;
        params.push({ name: name2, type, value: list2, list: true });
        conds.push(`${col} IN $${name2}`);
      } else {
        const names = list2.map((v) => {
          const name2 = "p" + params.length;
          params.push({ name: name2, type, value: v, list: false });
          return "$" + name2;
        });
        conds.push(`${col} IN (${names.join(", ")})`);
      }
    } else {
      if (value == null) throw new Error("\u0421\u0440\u0430\u0432\u043D\u0435\u043D\u0438\u0435 \u0441 \u043F\u0443\u0441\u0442\u044B\u043C \u0437\u043D\u0430\u0447\u0435\u043D\u0438\u0435\u043C: " + col);
      const name2 = "p" + params.length;
      params.push({ name: name2, type, value, list: false });
      conds.push(`${col} ${op} $${name2}`);
    }
  }
  if (opts.index && !table.indexes?.[opts.index]) throw new Error(`\u041D\u0435\u0442 \u0438\u043D\u0434\u0435\u043A\u0441\u0430 ${opts.index} \u0432 ${table.name}`);
  const from = dialect === "ydb" && opts.index ? `${table.name} VIEW ${opts.index}` : table.name;
  let text = `SELECT * FROM ${from}`;
  if (conds.length) text += " WHERE " + conds.join(" AND ");
  if (opts.order?.length) {
    for (const [c] of opts.order) colType(table, c);
    text += " ORDER BY " + opts.order.map(([c, d]) => `${c} ${d === "desc" ? "DESC" : "ASC"}`).join(", ");
  }
  if (opts.limit != null) text += ` LIMIT ${Math.max(0, Math.floor(opts.limit))}`;
  return { text, params };
}
async function pagedScan(reader, table, where = []) {
  const fixed = new Set(where.filter((c) => c[1] === "=").map((c) => c[0]));
  const free = table.key.filter((k2) => !fixed.has(k2));
  const out = [];
  if (!free.length) return reader.select(table, { where });
  if (free.length > 1) return reader.select(table, { where, order: free.map((k2) => [k2, "asc"]) });
  const k = free[0];
  let last = null;
  for (; ; ) {
    const w = [...where];
    if (last != null) w.push([k, ">", last]);
    const rows = await reader.select(table, { where: w, order: [[k, "asc"]], limit: PAGE });
    out.push(...rows);
    if (rows.length < PAGE) break;
    last = rows[rows.length - 1][k];
  }
  return out;
}
function oneAtATime() {
  let chain = Promise.resolve();
  return (f) => {
    const p = chain.then(f, f);
    chain = p.catch(() => void 0);
    return p;
  };
}
function singleSession() {
  let busy = false;
  return async (f) => {
    if (busy) throw new Error(PARALLEL_IN_TX);
    busy = true;
    try {
      return await f();
    } finally {
      busy = false;
    }
  };
}
var DbError, PAGE, keyOf, WriteBuffer, PARALLEL_IN_TX;
var init_db = __esm({
  "src/server/db/db.ts"() {
    "use strict";
    DbError = class extends Error {
      constructor(message, code = "internal") {
        super(message);
        this.code = code;
      }
    };
    PAGE = 1e3;
    keyOf = (table, row) => JSON.stringify(table.key.map((k) => row[k] ?? null));
    WriteBuffer = class {
      upserts = /* @__PURE__ */ new Map();
      deletes = /* @__PURE__ */ new Map();
      touched = /* @__PURE__ */ new Set();
      after = [];
      upsert(table, row) {
        const full = fullRow(table, row);
        const k = keyOf(table, full);
        this.deletes.get(table)?.delete(k);
        let m = this.upserts.get(table);
        if (!m) this.upserts.set(table, m = /* @__PURE__ */ new Map());
        m.set(k, full);
        this.touched.add(table);
      }
      delete(table, key) {
        const kr = keyRow(table, key);
        const k = keyOf(table, kr);
        this.upserts.get(table)?.delete(k);
        let m = this.deletes.get(table);
        if (!m) this.deletes.set(table, m = /* @__PURE__ */ new Map());
        m.set(k, kr);
        this.touched.add(table);
      }
      guardKey(table, key) {
        if (!this.touched.has(table)) return;
        const k = keyOf(table, keyRow(table, key));
        if (this.upserts.get(table)?.has(k) || this.deletes.get(table)?.has(k)) {
          throw new Error(`\u0427\u0442\u0435\u043D\u0438\u0435 \u0441\u0442\u0440\u043E\u043A\u0438 ${table.name} ${k} \u043F\u043E\u0441\u043B\u0435 \u0435\u0451 \u0437\u0430\u043F\u0438\u0441\u0438 \u0432 \u0442\u043E\u0439 \u0436\u0435 \u0442\u0440\u0430\u043D\u0437\u0430\u043A\u0446\u0438\u0438`);
        }
      }
      guardTable(table) {
        if (this.touched.has(table)) throw new Error(`\u0412\u044B\u0431\u043E\u0440\u043A\u0430 \u0438\u0437 ${table.name} \u043F\u043E\u0441\u043B\u0435 \u0437\u0430\u043F\u0438\u0441\u0438 \u0432 \u043D\u0435\u0451 \u0432 \u0442\u043E\u0439 \u0436\u0435 \u0442\u0440\u0430\u043D\u0437\u0430\u043A\u0446\u0438\u0438`);
      }
      get size() {
        let n = 0;
        for (const m of this.upserts.values()) n += m.size;
        for (const m of this.deletes.values()) n += m.size;
        return n;
      }
    };
    PARALLEL_IN_TX = "\u041F\u0430\u0440\u0430\u043B\u043B\u0435\u043B\u044C\u043D\u044B\u0435 \u0437\u0430\u043F\u0440\u043E\u0441\u044B \u0432 \u043E\u0434\u043D\u043E\u0439 \u0442\u0440\u0430\u043D\u0437\u0430\u043A\u0446\u0438\u0438: \u0432 YDB \u0442\u0430\u043A \u043D\u0435\u043B\u044C\u0437\u044F (SessionBusyError). \u0427\u0438\u0442\u0430\u0439\u0442\u0435 \u043F\u043E \u043E\u0447\u0435\u0440\u0435\u0434\u0438, \u0431\u0435\u0437 Promise.all.";
  }
});

// src/server/db/schema.ts
var schema_exports = {};
__export(schema_exports, {
  ADDED_COLUMNS: () => ADDED_COLUMNS,
  ALL_TABLES: () => ALL_TABLES,
  SCHEMA_VERSION: () => SCHEMA_VERSION,
  T: () => T
});
var t, T, ADDED_COLUMNS, ALL_TABLES, SCHEMA_VERSION;
var init_schema = __esm({
  "src/server/db/schema.ts"() {
    "use strict";
    t = (name2, key, cols, indexes) => ({ name: name2, key, cols, indexes });
    T = {
      // Карточки пластинок. qty — остаток: меняется только вместе с записью в журнале (domain/stock.ts).
      records: t("k2_records", ["id"], {
        id: "text",
        artist: "text",
        album: "text",
        year: "int",
        genre: "text",
        style: "text",
        country: "text",
        condition: "text",
        price: "int",
        box: "text",
        notes: "text",
        label: "text",
        discogs_id: "int",
        cover: "text",
        thumb: "text",
        barcodes: "text",
        qty: "int",
        last_mv: "text",
        media: "text",
        moved_to: "text",
        cost: "int",
        photos: "text",
        archived: "int",
        archived_at: "text",
        archived_by: "text",
        created_at: "text",
        updated_at: "text",
        updated_ms: "int"
      }, { by_updated: ["updated_ms"] }),
      // Заводские штрихкоды → пластинки (code — только цифры без ведущих нулей)
      barcodes: t("k2_barcodes", ["code", "record_id"], { code: "text", record_id: "text" }),
      // Журнал движений: только добавление. Отмена — встречная запись (cancels), а не удаление.
      movements: t("k2_movements", ["id"], {
        id: "text",
        record_id: "text",
        op_id: "text",
        kind: "text",
        delta: "int",
        qty_after: "int",
        price: "int",
        source: "text",
        return_of: "text",
        cancels: "text",
        stocktake_id: "text",
        cost: "int",
        user_login: "text",
        user_name: "text",
        note: "text",
        created_at: "text",
        legacy_id: "int"
      }, { by_record: ["record_id"] }),
      // Операции: защита от повторной отправки (opId) и чеки (lines — строки, returns — возвраты по чеку)
      ops: t("k2_ops", ["id"], {
        id: "text",
        kind: "text",
        status: "text",
        receipt: "int",
        created_at: "text",
        user_login: "text",
        user_name: "text",
        source: "text",
        note: "text",
        ref: "text",
        lines: "text",
        returns: "text",
        request_hash: "text",
        result: "text"
      }),
      users: t("k2_users", ["login"], {
        login: "text",
        name: "text",
        pass_hash: "text",
        role: "text",
        disabled: "int",
        created_at: "text",
        updated_at: "text"
      }),
      // Входы с телефонов: в базе хранится только хеш токена
      sessions: t("k2_sessions", ["id"], {
        id: "text",
        login: "text",
        name: "text",
        role: "text",
        created_at: "text",
        expires_ms: "int"
      }, { by_login: ["login"] }),
      login_attempts: t("k2_login_attempts", ["key"], { key: "text", count: "int", window_ms: "int" }),
      stocktakes: t("k2_stocktakes", ["id"], {
        id: "text",
        name: "text",
        box: "text",
        status: "text",
        started_by: "text",
        started_by_name: "text",
        started_at: "text",
        finished_at: "text",
        scan_total: "int",
        summary: "text",
        legacy_id: "int"
      }),
      scans: t("k2_scans", ["stocktake_id", "id"], {
        stocktake_id: "text",
        id: "text",
        code: "text",
        box: "text",
        user_login: "text",
        user_name: "text",
        created_at: "text"
      }),
      // Сколько раз отсканирован код в ревизии: скан — одна строка, а не перечитывание всех сканов
      // scans — JSON-список [номер скана, ящик] этого кода: последний скан и ящик известны без перечитывания всех сканов
      counts: t("k2_counts", ["stocktake_id", "code"], {
        stocktake_id: "text",
        code: "text",
        count: "int",
        scans: "text"
      }),
      discogs: t("k2_discogs", ["id"], { id: "int", data: "text", fetched_at: "text" }),
      // Популярность релизов Discogs для витрины (have + want сообщества): маленькие строки, витрина читает их без данных релизов
      // genres, styles — JSON-списки жанров и стилей релиза, как на Discogs (фильтр витрины)
      pop: t("k2_pop", ["id"], { id: "int", n_have: "int", n_want: "int", fetched_ms: "int", genres: "text", styles: "text" }),
      // Продажи по дням (для экрана «Ещё»): не перечитывать журнал за месяц
      daily: t("k2_daily", ["day"], { day: "text", count: "int", sum: "int" }),
      // Ящики: номер (как в карточке пластинки) и название для людей; ящик может быть и пустым
      // kind — тип ящика: melodiya, foreign, appraisal (Оценка: на сайт не попадает); пусто — по содержимому
      boxes: t("k2_boxes", ["code"], { code: "text", name: "text", kind: "text", created_at: "text", updated_at: "text" }),
      // Фрагменты iTunes для витрины (по релизу Discogs или по карточке): один раз нашли — больше в iTunes не ходим
      previews: t("k2_previews", ["key"], { key: "text", data: "text", fetched_ms: "int" }),
      // Заказы с сайта. id — случайный ключ (знает только покупатель: страница заказа), number — номер для людей.
      // Остальное (покупатель, доставка, строки) — JSON в data.
      orders: t("k2_orders", ["id"], {
        id: "text",
        number: "int",
        status: "text",
        created_at: "text",
        created_ms: "int",
        updated_at: "text",
        hold_ms: "int",
        data: "text"
      }, { by_created: ["created_ms"] }),
      // Бронь пластинок под заказы: по строке на пластинку, holds — JSON [{order, qty, until}]. Истёкшая бронь не считается.
      // (имена колонок — не служебные слова YQL: list, value, key… в запросах не пройдут)
      reserves: t("k2_reserves", ["record_id"], { record_id: "text", holds: "text", updated_ms: "int" }),
      // Подарочные сертификаты: код, номинал, остаток, срок; data — JSON {order, by, log: [{at, op, used, by}]}
      certs: t("k2_certs", ["code"], { code: "text", nominal: "int", balance: "int", created_at: "text", created_ms: "int", expires_ms: "int", data: "text" }),
      // Телефоны сотрудников для уведомлений (веб-пуш): id — хеш адреса подписки; events — JSON-список событий
      push: t("k2_push", ["id"], { id: "text", login: "text", endpoint: "text", p256dh: "text", auth: "text", events: "text", device: "text", created_at: "text", ok_at: "text" }),
      meta: t("k2_meta", ["k"], { k: "text", v: "int", s: "text" }),
      migrations: t("k2_migrations", ["id"], { id: "text", applied_at: "text", info: "text" })
    };
    ADDED_COLUMNS = { k2_records: ["media", "moved_to", "cost", "photos"], k2_pop: ["genres", "styles"], k2_movements: ["cost"], k2_boxes: ["kind"] };
    ALL_TABLES = Object.values(T);
    SCHEMA_VERSION = 1;
  }
});

// src/server/db/ydb.ts
var ydb_exports = {};
__export(ydb_exports, {
  buildFlush: () => buildFlush,
  createTableSql: () => createTableSql,
  decodeRow: () => decodeRow,
  describeYdbError: () => describeYdbError,
  keyStruct: () => keyStruct,
  openYdb: () => openYdb,
  paramValue: () => paramValue,
  rowStruct: () => rowStruct,
  scalar: () => scalar,
  structsOf: () => structsOf
});
import { Driver } from "@ydbjs/core";
import { query, unsafe } from "@ydbjs/query";
import { Int64, Int64Type, Text, TextType } from "@ydbjs/value/primitive";
import { Optional, OptionalType } from "@ydbjs/value/optional";
import { List } from "@ydbjs/value/list";
import { Struct, StructType } from "@ydbjs/value/struct";
function scalar(type, v) {
  if (v == null) throw new Error("\u041F\u0443\u0441\u0442\u043E\u0435 \u0437\u043D\u0430\u0447\u0435\u043D\u0438\u0435 \u0442\u0430\u043C, \u0433\u0434\u0435 \u043D\u0443\u0436\u043D\u043E \u0437\u043D\u0430\u0447\u0435\u043D\u0438\u0435");
  if (type === "int") {
    if (typeof v !== "number" || !Number.isSafeInteger(v)) throw new Error("\u041E\u0436\u0438\u0434\u0430\u043B\u043E\u0441\u044C \u0446\u0435\u043B\u043E\u0435: " + String(v));
    return new Int64(BigInt(v));
  }
  return new Text(String(v));
}
function structsOf(table) {
  let s = structTypes.get(table);
  if (!s) {
    const cols = Object.entries(table.cols);
    const full = new StructType(
      cols.map(([c]) => c),
      cols.map(([c, ty]) => table.key.includes(c) ? itemType(ty) : new OptionalType(itemType(ty)))
    );
    const key = new StructType(table.key, table.key.map((c) => itemType(colType(table, c))));
    s = { full, key };
    structTypes.set(table, s);
  }
  return s;
}
function rowStruct(table, row) {
  const obj = {};
  for (const [c, ty] of Object.entries(table.cols)) {
    const v = row[c];
    obj[c] = table.key.includes(c) ? scalar(ty, v) : new Optional(v == null ? null : scalar(ty, v), itemType(ty));
  }
  return new Struct(obj, structsOf(table).full);
}
function keyStruct(table, key) {
  const obj = {};
  for (const c of table.key) obj[c] = scalar(colType(table, c), key[c]);
  return new Struct(obj, structsOf(table).key);
}
function decodeRow(r) {
  const out = {};
  for (const [k, v] of Object.entries(r)) {
    if (v == null) out[k] = null;
    else if (typeof v === "bigint") out[k] = Number(v);
    else if (typeof v === "number" || typeof v === "string") out[k] = v;
    else if (v instanceof Date) out[k] = v.toISOString();
    else if (v instanceof Uint8Array) out[k] = Buffer.from(v).toString("utf8");
    else out[k] = JSON.stringify(v);
  }
  return out;
}
function paramValue(p) {
  if (p.list) return new List(...p.value.map((v) => scalar(p.type, v)));
  return scalar(p.type, p.value);
}
function buildFlush(buf) {
  const parts = [];
  const params = {};
  let i = 0;
  for (const [table, rows] of buf.deletes) {
    if (!rows.size) continue;
    const name2 = "d" + i++;
    params[name2] = new List(...[...rows.values()].map((r) => keyStruct(table, r)));
    parts.push(`DELETE FROM ${table.name} ON SELECT * FROM AS_TABLE($${name2});`);
  }
  for (const [table, rows] of buf.upserts) {
    if (!rows.size) continue;
    const name2 = "w" + i++;
    params[name2] = new List(...[...rows.values()].map((r) => rowStruct(table, r)));
    parts.push(`UPSERT INTO ${table.name} SELECT * FROM AS_TABLE($${name2});`);
  }
  return parts.length ? { text: parts.join("\n"), params } : null;
}
function createTableSql(t2) {
  const cols = Object.entries(t2.cols).map(([c, ty]) => `${c} ${ydbType[ty]}${t2.key.includes(c) ? " NOT NULL" : ""}`);
  const idx = Object.entries(t2.indexes || {}).map(([n, cs]) => `INDEX ${n} GLOBAL SYNC ON (${cs.join(", ")})`);
  return `CREATE TABLE IF NOT EXISTS ${t2.name} (${[...cols, `PRIMARY KEY (${t2.key.join(", ")})`, ...idx].join(", ")});`;
}
function describeYdbError(e) {
  const m = String(e?.message || e);
  if (/UNAUTHORIZED|Unauthenticated|PERMISSION|access denied|AccessDenied/i.test(m)) return "\u043D\u0435\u0442 \u0434\u043E\u0441\u0442\u0443\u043F\u0430 \u043A \u0431\u0430\u0437\u0435: \u043F\u0440\u043E\u0432\u0435\u0440\u044C\u0442\u0435 \u043F\u0440\u0430\u0432\u0430 \u0441\u0435\u0440\u0432\u0438\u0441\u043D\u043E\u0433\u043E \u0430\u043A\u043A\u0430\u0443\u043D\u0442\u0430 (\u0440\u043E\u043B\u044C ydb.editor)";
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|UNAVAILABLE|timeout|aborted/i.test(m)) return "\u0431\u0430\u0437\u0430 \u043D\u0435 \u043E\u0442\u0432\u0435\u0447\u0430\u0435\u0442: \u043F\u0440\u043E\u0432\u0435\u0440\u044C\u0442\u0435 \u0430\u0434\u0440\u0435\u0441 \u0431\u0430\u0437\u044B YDB_CONNECTION_STRING \u0438 \u0441\u0435\u0442\u044C";
  if (/SCHEME_ERROR|not found|does not exist/i.test(m)) return "\u0431\u0430\u0437\u0430 \u0438\u043B\u0438 \u0442\u0430\u0431\u043B\u0438\u0446\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430: " + m.slice(0, 200);
  return m.slice(0, 300);
}
async function openYdb(connectionString, opts) {
  const driver = new Driver(connectionString, {
    credentialsProvider: opts.credentials,
    "ydb.sdk.ready_timeout_ms": opts.connectTimeoutMs ?? 1e4
  });
  try {
    await driver.ready(AbortSignal.timeout(opts.connectTimeoutMs ?? 1e4));
  } catch (e) {
    try {
      driver.close();
    } catch {
    }
    throw new DbError("\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u043F\u043E\u0434\u043A\u043B\u044E\u0447\u0438\u0442\u044C\u0441\u044F \u043A \u0431\u0430\u0437\u0435: " + describeYdbError(e), "unavailable");
  }
  const sql = query(driver);
  const stats2 = newStats();
  const txTimeout = opts.txTimeoutMs ?? 25e3;
  async function run(q, text, params, readOnly = false) {
    let x3 = q`${unsafe(text)}`;
    for (const [k, v] of Object.entries(params)) x3 = x3.parameter(k, v);
    if (readOnly && q === sql) x3 = x3.idempotent(true).timeout(15e3);
    stats2.queries++;
    const res = await x3;
    return (res || []).map((rs) => (rs || []).map(decodeRow));
  }
  async function ensureColumns(tables) {
    for (const t2 of tables) for (const c of ADDED_COLUMNS[t2.name] || []) {
      const has = async () => {
        try {
          await run(sql, `SELECT ${c} FROM ${t2.name} LIMIT 0;`, {}, true);
          return true;
        } catch {
          return false;
        }
      };
      if (await has()) continue;
      try {
        await run(sql, `ALTER TABLE ${t2.name} ADD COLUMN ${c} ${ydbType[t2.cols[c]]};`, {});
      } catch (e) {
        if (!await has()) throw e;
      }
    }
  }
  const runBuilt = async (q, b, readOnly) => {
    const params = {};
    for (const p of b.params) params[p.name] = paramValue(p);
    const [rows = []] = await run(q, b.text, params, readOnly);
    stats2.rowsRead += rows.length;
    return rows;
  };
  const makeReader = (q, readOnly) => {
    const r = {
      async get(table, key) {
        const k = keyRow(table, key);
        const rows = await runBuilt(q, buildSelect(table, { where: table.key.map((c) => [c, "=", k[c]]) }, "ydb"), readOnly);
        return rows[0] || null;
      },
      async getMany(table, keys) {
        if (table.key.length !== 1) throw new Error("getMany: \u0442\u043E\u043B\u044C\u043A\u043E \u0434\u043B\u044F \u043A\u043B\u044E\u0447\u0430 \u0438\u0437 \u043E\u0434\u043D\u043E\u0439 \u043A\u043E\u043B\u043E\u043D\u043A\u0438");
        const uniq = [...new Set(keys.filter((k) => k != null))];
        const out = [];
        for (let i = 0; i < uniq.length; i += 1e3) {
          out.push(...await runBuilt(q, buildSelect(table, { where: [[table.key[0], "in", uniq.slice(i, i + 1e3)]] }, "ydb"), readOnly));
        }
        return out;
      },
      select: (table, o = {}) => runBuilt(q, buildSelect(table, o, "ydb"), readOnly)
    };
    return r;
  };
  const base = makeReader(sql, true);
  const api = {
    kind: "ydb",
    stats: stats2,
    ...base,
    async tx(fn) {
      stats2.txs++;
      let attempt = 0;
      let after = [];
      const result = await sql.begin({ isolation: "serializableReadWrite", idempotent: true, signal: AbortSignal.timeout(txTimeout) }, async (tq) => {
        if (attempt++) stats2.retries++;
        const buf = new WriteBuffer();
        const rd = makeReader(tq, false);
        const q1 = oneAtATime();
        const t2 = {
          get: (table, key) => {
            buf.guardKey(table, key);
            return q1(() => rd.get(table, key));
          },
          getMany: (table, keys) => {
            for (const k of keys) buf.guardKey(table, { [table.key[0]]: k });
            return q1(() => rd.getMany(table, keys));
          },
          select: (table, o) => {
            buf.guardTable(table);
            return q1(() => rd.select(table, o));
          },
          upsert: (table, row) => buf.upsert(table, row),
          delete: (table, key) => buf.delete(table, key),
          afterCommit: (f) => {
            buf.after.push(f);
          }
        };
        const r = await fn(t2);
        const w = buildFlush(buf);
        if (w) {
          await run(tq, w.text, w.params);
          stats2.rowsWritten += buf.size;
        }
        after = buf.after;
        return r;
      });
      for (const f of after) f();
      return result;
    },
    scanAll: (table, where = []) => pagedScan(base, table, where),
    async ensureSchema(tables) {
      for (const t2 of tables) await run(sql, createTableSql(t2), {});
      await ensureColumns(tables);
    },
    ensureColumns,
    async clearTable(table) {
      await run(sql, `DELETE FROM ${table.name};`, {});
    },
    async hasTable(name2) {
      if (!/^[a-z_][a-z0-9_]*$/i.test(name2)) return false;
      try {
        await run(sql, `SELECT * FROM ${name2} LIMIT 0;`, {}, true);
        return true;
      } catch (e) {
        if (/SCHEME_ERROR|not found|Cannot find table|does not exist/i.test(String(e.message))) return false;
        throw e;
      }
    },
    async readLegacy(name2, keyCols, types, where = []) {
      if (!/^[a-z_][a-z0-9_]*$/i.test(name2)) throw new Error("\u041D\u0435\u0432\u0435\u0440\u043D\u043E\u0435 \u0438\u043C\u044F \u0442\u0430\u0431\u043B\u0438\u0446\u044B");
      const def = { name: name2, key: keyCols, cols: types };
      return pagedScan(base, def, where);
    },
    async close() {
      try {
        await sql[Symbol.asyncDispose]?.();
      } catch {
      }
      try {
        driver.close();
      } catch {
      }
    }
  };
  return api;
}
var itemType, structTypes, ydbType;
var init_ydb = __esm({
  "src/server/db/ydb.ts"() {
    "use strict";
    init_schema();
    init_db();
    itemType = (type) => type === "int" ? new Int64Type() : new TextType();
    structTypes = /* @__PURE__ */ new WeakMap();
    ydbType = { text: "Utf8", int: "Int64" };
  }
});

// src/server/db/sqlite.ts
var sqlite_exports = {};
__export(sqlite_exports, {
  openSqlite: () => openSqlite
});
import fs4 from "node:fs";
import path3 from "node:path";
import { DatabaseSync } from "node:sqlite";
function openSqlite(file) {
  if (file !== ":memory:") fs4.mkdirSync(path3.dirname(file), { recursive: true });
  let db;
  try {
    db = new DatabaseSync(file);
  } catch (e) {
    throw new DbError(`\u041D\u0435 \u043E\u0442\u043A\u0440\u044B\u0432\u0430\u0435\u0442\u0441\u044F \u0444\u0430\u0439\u043B \u0431\u0430\u0437\u044B ${file}: ${e.message}`, "unavailable");
  }
  db.exec("PRAGMA busy_timeout = 15000");
  if (file !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  const stats2 = newStats();
  const cache2 = /* @__PURE__ */ new Map();
  const prep = (sql) => {
    let s = cache2.get(sql);
    if (!s) {
      s = db.prepare(sql);
      cache2.set(sql, s);
    }
    return s;
  };
  const toParams = (b) => {
    const o = {};
    for (const p of b.params) o[p.name] = p.value;
    return o;
  };
  const norm3 = (r) => {
    const out = {};
    for (const [k, v] of Object.entries(r)) out[k] = typeof v === "bigint" ? Number(v) : v;
    return out;
  };
  const reader = {
    async get(table, key) {
      const k = keyRow(table, key);
      const sql = `SELECT * FROM ${table.name} WHERE ${table.key.map((c) => `${c} = $${c}`).join(" AND ")}`;
      stats2.queries++;
      const r = prep(sql).get(k);
      if (r) stats2.rowsRead++;
      return r ? norm3(r) : null;
    },
    async getMany(table, keys) {
      if (table.key.length !== 1) throw new Error("getMany: \u0442\u043E\u043B\u044C\u043A\u043E \u0434\u043B\u044F \u043A\u043B\u044E\u0447\u0430 \u0438\u0437 \u043E\u0434\u043D\u043E\u0439 \u043A\u043E\u043B\u043E\u043D\u043A\u0438");
      const uniq = [...new Set(keys.filter((k) => k != null))];
      const out = [];
      for (let i = 0; i < uniq.length; i += 500) {
        const part = uniq.slice(i, i + 500);
        out.push(...await reader.select(table, { where: [[table.key[0], "in", part]] }));
      }
      return out;
    },
    async select(table, opts = {}) {
      const b = buildSelect(table, opts, "sqlite");
      stats2.queries++;
      const rows = prep(b.text).all(toParams(b)).map(norm3);
      stats2.rowsRead += rows.length;
      return rows;
    }
  };
  function flush(buf) {
    for (const [table, rows] of buf.deletes) {
      const sql = `DELETE FROM ${table.name} WHERE ${table.key.map((c) => `${c} = $${c}`).join(" AND ")}`;
      for (const r of rows.values()) {
        prep(sql).run(r);
        stats2.rowsWritten++;
      }
    }
    for (const [table, rows] of buf.upserts) {
      const cols = Object.keys(table.cols);
      const sql = `INSERT OR REPLACE INTO ${table.name} (${cols.join(", ")}) VALUES (${cols.map((c) => "$" + c).join(", ")})`;
      for (const r of rows.values()) {
        prep(sql).run(r);
        stats2.rowsWritten++;
      }
    }
    if (buf.size) stats2.queries++;
  }
  let queue = Promise.resolve();
  let closed = false;
  const api = {
    kind: "sqlite",
    stats: stats2,
    ...reader,
    tx(fn) {
      const run = queue.then(async () => {
        if (closed) throw new DbError("\u0411\u0430\u0437\u0430 \u0437\u0430\u043A\u0440\u044B\u0442\u0430", "unavailable");
        stats2.txs++;
        const buf = new WriteBuffer();
        const one = singleSession();
        const t2 = {
          get: (table, key) => {
            buf.guardKey(table, key);
            return one(() => reader.get(table, key));
          },
          getMany: (table, keys) => {
            for (const k of keys) buf.guardKey(table, { [table.key[0]]: k });
            return one(() => reader.getMany(table, keys));
          },
          select: (table, opts) => {
            buf.guardTable(table);
            return one(() => reader.select(table, opts));
          },
          upsert: (table, row) => buf.upsert(table, row),
          delete: (table, key) => buf.delete(table, key),
          afterCommit: (f) => {
            buf.after.push(f);
          }
        };
        try {
          db.exec("BEGIN IMMEDIATE");
        } catch (e) {
          throw new DbError("\u0411\u0430\u0437\u0430 \u0437\u0430\u043D\u044F\u0442\u0430 \u0434\u0440\u0443\u0433\u043E\u0439 \u043E\u043F\u0435\u0440\u0430\u0446\u0438\u0435\u0439, \u043F\u043E\u0432\u0442\u043E\u0440\u0438\u0442\u0435 \u0447\u0435\u0440\u0435\u0437 \u043D\u0435\u0441\u043A\u043E\u043B\u044C\u043A\u043E \u0441\u0435\u043A\u0443\u043D\u0434: " + e.message, "unavailable");
        }
        try {
          const r = await fn(t2);
          flush(buf);
          db.exec("COMMIT");
          for (const f of buf.after) f();
          return r;
        } catch (e) {
          try {
            db.exec("ROLLBACK");
          } catch {
          }
          throw e;
        }
      });
      queue = run.catch(() => void 0);
      return run;
    },
    scanAll: (table, where = []) => pagedScan(reader, table, where),
    async ensureSchema(tables) {
      for (const t2 of tables) {
        const cols = Object.entries(t2.cols).map(([c, ty]) => `${c} ${SQLTYPE[ty]}`).join(", ");
        db.exec(`CREATE TABLE IF NOT EXISTS ${t2.name} (${cols}, PRIMARY KEY (${t2.key.join(", ")}))`);
        const have = new Set(db.prepare(`PRAGMA table_info(${t2.name})`).all().map((r) => r.name));
        for (const [c, ty] of Object.entries(t2.cols)) if (!have.has(c)) db.exec(`ALTER TABLE ${t2.name} ADD COLUMN ${c} ${SQLTYPE[ty]}`);
        for (const [name2, cols2] of Object.entries(t2.indexes || {})) {
          cols2.forEach((c) => colType(t2, c));
          db.exec(`CREATE INDEX IF NOT EXISTS ${t2.name}_${name2} ON ${t2.name} (${cols2.join(", ")})`);
        }
      }
    },
    async clearTable(table) {
      await api.tx(async () => {
        db.exec(`DELETE FROM ${table.name}`);
      });
    },
    async hasTable(name2) {
      return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = $n`).get({ n: name2 });
    },
    async readLegacy(name2, _keyCols, _types, where = []) {
      if (!/^[a-z_][a-z0-9_]*$/i.test(name2)) throw new Error("\u041D\u0435\u0432\u0435\u0440\u043D\u043E\u0435 \u0438\u043C\u044F \u0442\u0430\u0431\u043B\u0438\u0446\u044B");
      stats2.queries++;
      const rows = db.prepare(`SELECT * FROM ${name2}`).all().map(norm3).filter((r) => where.every(([c, op, v]) => op === "=" && r[c] === v));
      stats2.rowsRead += rows.length;
      return rows;
    },
    async close() {
      await queue.catch(() => void 0);
      if (!closed) {
        closed = true;
        db.close();
      }
    }
  };
  return api;
}
var SQLTYPE;
var init_sqlite = __esm({
  "src/server/db/sqlite.ts"() {
    "use strict";
    init_db();
    SQLTYPE = { text: "TEXT", int: "INTEGER" };
  }
});

// src/local/server.ts
import http2 from "node:http";
import path4 from "node:path";
import fs5 from "node:fs";

// src/server/http/app.ts
import { Hono } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";

// src/server/errors.ts
var HttpError = class extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
};
var bad = (m, extra) => new HttpError(400, m, extra);
var notFound = (m) => new HttpError(404, m);
var conflict = (m, extra) => new HttpError(409, m, extra);
var forbidden = (m = "\u042D\u0442\u043E \u043C\u043E\u0436\u0435\u0442 \u0441\u0434\u0435\u043B\u0430\u0442\u044C \u0442\u043E\u043B\u044C\u043A\u043E \u0432\u043B\u0430\u0434\u0435\u043B\u0435\u0446") => new HttpError(403, m);

// src/server/http/app.ts
init_db();

// src/shared/codes.ts
var LOOKALIKE = {
  "\u0410": "A",
  "\u0412": "B",
  "\u0415": "E",
  "\u041A": "K",
  "\u041C": "M",
  "\u041D": "H",
  "\u041E": "O",
  "\u0420": "P",
  "\u0421": "C",
  "\u0422": "T",
  "\u0425": "X",
  "\u0423": "Y",
  "\u0430": "a",
  "\u0432": "b",
  "\u0435": "e",
  "\u043A": "k",
  "\u043C": "m",
  "\u043D": "h",
  "\u043E": "o",
  "\u0440": "p",
  "\u0441": "c",
  "\u0442": "t",
  "\u0445": "x",
  "\u0443": "y"
};
function normCode(s) {
  return String(s ?? "").trim().replace(/^лт(?=\s*\d)/i, "KN").replace(/^ыв(?=\s*\d)/i, "SD").replace(/[А-Яа-яЁё]/g, (ch) => LOOKALIKE[ch] || ch).replace(/\s+/g, "").toUpperCase().replace(/^KH(?=\d)/, "KN");
}
var CODE_RE = /^(KN|SD)\d{1,9}$/;
var barcodeKey = (s) => String(s ?? "").replace(/\D/g, "").replace(/^0+/, "");
function mod10ok(d) {
  let sum = 0;
  for (let i = d.length - 2, w = 3; i >= 0; i--, w = w === 3 ? 1 : 3) sum += Number(d[i]) * w;
  return (10 - sum % 10) % 10 === Number(d[d.length - 1]);
}
function upcEtoA(d) {
  if (!/^[01]\d{7}$/.test(d)) return null;
  const [n, a, b, c, x3, y, z, chk] = d.split("");
  if ("012".includes(z)) return n + a + b + z + "0000" + c + x3 + y + chk;
  if (z === "3") return n + a + b + c + "00000" + x3 + y + chk;
  if (z === "4") return n + a + b + c + x3 + "00000" + y + chk;
  return n + a + b + c + x3 + y + "0000" + z + chk;
}
function barcodeChecksumOk(s) {
  const d = String(s ?? "").replace(/\D/g, "");
  if (d.length === 8) {
    const a = upcEtoA(d);
    return mod10ok(d) || !!a && mod10ok(a);
  }
  if (![12, 13, 14].includes(d.length)) return false;
  return mod10ok(d);
}
function looksLikeBarcode(s) {
  const t2 = String(s ?? "").trim();
  if (!/^[\d\s-]+$/.test(t2)) return false;
  return barcodeChecksumOk(t2);
}
function parseBarcodes(v) {
  const parts = Array.isArray(v) ? v : String(v ?? "").split(/[,;\n]+/);
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const x3 of parts) {
    const d = String(x3 ?? "").replace(/\D/g, "");
    if (d.length < 8 || d.length > 14) continue;
    const k = barcodeKey(d);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(d);
  }
  return out;
}
var CASSETTE = "\u041A\u0430\u0441\u0441\u0435\u0442\u0430";
var isCassette = (media) => /^(кассет|MC$|cass)/i.test(String(media ?? ""));
var GRADES = ["M", "NM", "VG+", "VG", "G+", "G", "F"];
var isFullCondition = (c) => {
  const [a, b, ...rest] = String(c ?? "").split("/").map((s) => s.trim());
  return !rest.length && GRADES.includes(a) && GRADES.includes(b ?? "");
};
function mediaOf(formats) {
  const list2 = formats || [];
  if (list2.some((x3) => /cassette/i.test(x3)) && !list2.some((x3) => /vinyl/i.test(x3))) return CASSETTE;
  const f = list2.find((x3) => /vinyl|\bLP\b|"/i.test(x3)) || "";
  if (!f) return "";
  const qty = Number((/^(\d+)\s*×/.exec(f) || [])[1]) || 1;
  const n = qty > 1 ? String(qty) : "";
  if (/\bLP\b/.test(f)) return n + "LP";
  if (/\bEP\b/.test(f)) return n + "EP";
  const size = /\b(7|10|12)"/.exec(f);
  if (size) return (qty > 1 ? qty + "\xD7" : "") + size[1] + '"';
  return "";
}
function withBarcode(list2, code) {
  const cur = list2 || [];
  const d = String(code ?? "").replace(/\D/g, "");
  if (!looksLikeBarcode(d)) return cur;
  return cur.some((b) => barcodeKey(b) === barcodeKey(d)) ? cur : [...cur, d];
}
var OWNERS = { KN: "\u041A\u0430\u043D\u0430\u0432\u043A\u0430", SD: "\u0421\u0442\u0435\u0440\u0435\u043E\u0434\u0435\u043B\u043E" };
var SERIES_DIGITS = { KN: 6, SD: 6 };
var ownerOf = (id) => /^SD/i.test(String(id ?? "")) ? "SD" : "KN";
var isOwner = (v) => typeof v === "string" && v in OWNERS;
var SOURCES = { shop: "\u041C\u0430\u0433\u0430\u0437\u0438\u043D", avito: "\u0410\u0432\u0438\u0442\u043E", fair: "\u042F\u0440\u043C\u0430\u0440\u043A\u0430", site: "\u0421\u0430\u0439\u0442" };
var DELIVERY = {
  pickup: "\u0421\u0430\u043C\u043E\u0432\u044B\u0432\u043E\u0437 \u0438\u0437 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0430",
  cdek: "\u0421\u0414\u042D\u041A, \u043F\u0443\u043D\u043A\u0442 \u0432\u044B\u0434\u0430\u0447\u0438",
  ozon: "Ozon, \u043F\u0443\u043D\u043A\u0442 \u0432\u044B\u0434\u0430\u0447\u0438",
  yandex_pvz: "\u042F\u043D\u0434\u0435\u043A\u0441 \u0414\u043E\u0441\u0442\u0430\u0432\u043A\u0430, \u043F\u0443\u043D\u043A\u0442 \u0432\u044B\u0434\u0430\u0447\u0438",
  yandex_courier: "\u042F\u043D\u0434\u0435\u043A\u0441 \u0414\u043E\u0441\u0442\u0430\u0432\u043A\u0430, \u043A\u0443\u0440\u044C\u0435\u0440 \u043F\u043E \u0433\u043E\u0440\u043E\u0434\u0443",
  courier: "\u041A\u0443\u0440\u044C\u0435\u0440 \u043F\u043E \u0422\u043E\u043C\u0441\u043A\u0443",
  digital: "\u042D\u043B\u0435\u043A\u0442\u0440\u043E\u043D\u043D\u044B\u0439 \u0441\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442"
};
var CONTACT_PREF = { phone: "\u0417\u0432\u043E\u043D\u043E\u043A", max: "MAX", telegram: "Telegram", whatsapp: "WhatsApp" };
var DELIVERY_ACTIVE = ["pickup"];
var RESERVE_HOURS = 24;
var pl = (n, one, few, many) => {
  const a = Math.abs(n) % 100, b = a % 10;
  return a > 10 && a < 20 ? many : b === 1 ? one : b >= 2 && b <= 4 ? few : many;
};
function reserveText(hours) {
  if (hours >= 48 && hours % 24 === 0) {
    const d = hours / 24;
    return `${d} ${pl(d, "\u0434\u0435\u043D\u044C", "\u0434\u043D\u044F", "\u0434\u043D\u0435\u0439")}`;
  }
  return `${hours} ${pl(hours, "\u0447\u0430\u0441", "\u0447\u0430\u0441\u0430", "\u0447\u0430\u0441\u043E\u0432")}`;
}
var ORDER_STATUS_RESERVE = { new: "\u041E\u0442\u043B\u043E\u0436\u0435\u043D, \u0436\u0434\u0451\u0442 \u043F\u043E\u043A\u0443\u043F\u0430\u0442\u0435\u043B\u044F", expired: "\u0411\u0440\u043E\u043D\u044C \u0438\u0441\u0442\u0435\u043A\u043B\u0430", paid: "\u041E\u043F\u043B\u0430\u0447\u0435\u043D", done: "\u0412\u044B\u0434\u0430\u043D", cancelled: "\u041E\u0442\u043C\u0435\u043D\u0451\u043D" };
var DISCOGS_GENRES = [
  "Rock",
  "Electronic",
  "Pop",
  "Jazz",
  "Funk / Soul",
  "Classical",
  "Hip Hop",
  "Folk, World, & Country",
  "Stage & Screen",
  "Reggae",
  "Latin",
  "Blues",
  "Children's",
  "Non-Music",
  "Brass & Military"
];
var GENRE_ALIAS = {
  "\u0440\u043E\u043A": "Rock",
  "\u043F\u043E\u043F": "Pop",
  "\u044D\u043B\u0435\u043A\u0442\u0440\u043E\u043D\u0438\u043A\u0430": "Electronic",
  "\u0434\u0436\u0430\u0437": "Jazz",
  "\u0444\u0430\u043D\u043A": "Funk / Soul",
  "\u0441\u043E\u0443\u043B": "Funk / Soul",
  "\u0444\u0430\u043D\u043A \u0438 \u0441\u043E\u0443\u043B": "Funk / Soul",
  "\u0445\u0438\u043F-\u0445\u043E\u043F": "Hip Hop",
  "\u043A\u043B\u0430\u0441\u0441\u0438\u043A\u0430": "Classical",
  "\u0441\u0430\u0443\u043D\u0434\u0442\u0440\u0435\u043A\u0438": "Stage & Screen",
  "\u0441\u0430\u0443\u043D\u0434\u0442\u0440\u0435\u043A": "Stage & Screen",
  "\u0444\u043E\u043B\u043A": "Folk, World, & Country",
  "\u0444\u043E\u043B\u043A \u0438 \u043A\u0430\u043D\u0442\u0440\u0438": "Folk, World, & Country",
  "\u043A\u0430\u043D\u0442\u0440\u0438": "Folk, World, & Country",
  "\u0440\u0435\u0433\u0433\u0438": "Reggae",
  "\u043B\u0430\u0442\u0438\u043D\u0430": "Latin",
  "\u0431\u043B\u044E\u0437": "Blues",
  "\u0434\u0435\u0442\u0441\u043A\u043E\u0435": "Children's",
  "\u0434\u0435\u0442\u0441\u043A\u0438\u0435": "Children's",
  "\u043D\u0435 \u043C\u0443\u0437\u044B\u043A\u0430": "Non-Music",
  "\u0434\u0443\u0445\u043E\u0432\u044B\u0435": "Brass & Military",
  "funk": "Funk / Soul",
  "soul": "Funk / Soul",
  "hip-hop": "Hip Hop",
  "folk": "Folk, World, & Country",
  "country": "Folk, World, & Country",
  "world": "Folk, World, & Country"
};
function discogsGenres(text) {
  let s = ` ${String(text || "")} `;
  const out = [];
  const add = (g) => {
    if (!out.includes(g)) out.push(g);
  };
  if (/folk,\s*world,\s*&\s*country/i.test(s)) {
    add("Folk, World, & Country");
    s = s.replace(/folk,\s*world,\s*&\s*country/ig, "");
  }
  for (const part of s.split(/[,;]/).map((x3) => x3.trim()).filter(Boolean)) {
    const exact = DISCOGS_GENRES.find((g) => g.toLowerCase() === part.toLowerCase());
    const alias = GENRE_ALIAS[part.toLowerCase().replace(/ё/g, "\u0435")];
    if (exact || alias) add(exact || alias);
  }
  return out;
}
var NON_MUSIC = "Non-Music";
function musicGenres(genres) {
  if (!genres.includes(NON_MUSIC)) return genres;
  const rest = genres.filter((g) => g !== NON_MUSIC);
  return rest.length ? rest : [OTHERS];
}
var stylesOf = (text) => [...new Set(String(text || "").split(",").map((x3) => x3.trim()).filter(Boolean))];
var ORDER_STATUS = { new: "\u0416\u0434\u0451\u0442 \u043E\u043F\u043B\u0430\u0442\u044B", expired: "\u041D\u0435 \u043E\u043F\u043B\u0430\u0447\u0435\u043D, \u0431\u0440\u043E\u043D\u044C \u0441\u043D\u044F\u0442\u0430", paid: "\u041E\u043F\u043B\u0430\u0447\u0435\u043D", done: "\u0412\u044B\u0434\u0430\u043D", cancelled: "\u041E\u0442\u043C\u0435\u043D\u0451\u043D" };
var isSource = (v) => typeof v === "string" && v in SOURCES;
var KIND_RU = {
  sale: "\u041F\u0440\u043E\u0434\u0430\u0436\u0430",
  return: "\u0412\u043E\u0437\u0432\u0440\u0430\u0442",
  receipt: "\u041F\u0440\u0438\u0445\u043E\u0434",
  writeoff: "\u0421\u043F\u0438\u0441\u0430\u043D\u0438\u0435",
  adjust: "\u041A\u043E\u0440\u0440\u0435\u043A\u0442\u0438\u0440\u043E\u0432\u043A\u0430",
  import: "\u0418\u043C\u043F\u043E\u0440\u0442",
  stocktake: "\u0420\u0435\u0432\u0438\u0437\u0438\u044F",
  transfer: "\u041F\u0435\u0440\u0435\u0432\u043E\u0434"
};
var KINDS = Object.keys(KIND_RU);
var MONEY_KINDS = ["sale", "return"];
var ROLES = { owner: "\u0412\u043B\u0430\u0434\u0435\u043B\u0435\u0446", seller: "\u0421\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A", cashier: "\u041F\u0440\u043E\u0434\u0430\u0432\u0435\u0446" };
var toRole = (v) => v === "owner" || v === "cashier" ? v : "seller";
var UNTRACKED = {
  MELODIYA: { name: "\u041C\u0435\u043B\u043E\u0434\u0438\u044F", album: "\u0411\u0435\u0437 \u0443\u0447\u0451\u0442\u0430, \u0431\u0435\u0437 \u0448\u0442\u0440\u0438\u0445\u043A\u043E\u0434\u0430", mark: "\u041C" },
  CASSETTE: { name: "\u041A\u0430\u0441\u0441\u0435\u0442\u0430", album: "\u0411\u0435\u0437 \u0443\u0447\u0451\u0442\u0430", mark: "\u041A" }
};
var UNTRACKED_NAME = UNTRACKED.MELODIYA.name;
var isUntracked = (id) => typeof id === "string" && Object.prototype.hasOwnProperty.call(UNTRACKED, id);
var untrackedName = (id) => isUntracked(id) ? UNTRACKED[id].name : id;
var FEATURES = {
  pay: "\u041E\u043F\u043B\u0430\u0442\u0430 \u043F\u043E QR (\u0421\u0411\u041F)",
  courier: "\u041A\u0443\u0440\u044C\u0435\u0440 \u043F\u043E \u0422\u043E\u043C\u0441\u043A\u0443",
  ozon: "Ozon \u043F\u043E \u0420\u043E\u0441\u0441\u0438\u0438",
  pickup_discount: "\u0421\u043A\u0438\u0434\u043A\u0430 \u0437\u0430 \u0441\u0430\u043C\u043E\u0432\u044B\u0432\u043E\u0437",
  email: "\u041F\u0438\u0441\u044C\u043C\u0430 \u043F\u043E\u043A\u0443\u043F\u0430\u0442\u0435\u043B\u044E",
  photos: "\u0421\u0432\u043E\u0438 \u0444\u043E\u0442\u043E \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043E\u043A",
  cassettes: "\u041A\u0430\u0441\u0441\u0435\u0442\u044B \u0432 \u043A\u0430\u0442\u0430\u043B\u043E\u0433\u0435",
  cert: "\u041F\u043E\u0434\u0430\u0440\u043E\u0447\u043D\u044B\u0439 \u0441\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442",
  pins: "\u0417\u0430\u043A\u0440\u0435\u043F\u043B\u0451\u043D\u043D\u044B\u0435 \u043A\u0430\u0440\u0442\u043E\u0447\u043A\u0438",
  reviews: "\u041E\u0442\u0437\u044B\u0432\u044B \u0438\u0437 2\u0413\u0418\u0421",
  skupka: "\u0421\u0442\u0440\u0430\u043D\u0438\u0446\u0430 \xAB\u041F\u043E\u043A\u0443\u043F\u0430\u0435\u043C \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438\xBB",
  avito: "\u0412\u044B\u0433\u0440\u0443\u0437\u043A\u0430 \u0434\u043B\u044F \u0410\u0432\u0438\u0442\u043E"
};
var FEATURE_KEYS = Object.keys(FEATURES);
var noFeatures = () => Object.fromEntries(FEATURE_KEYS.map((k) => [k, false]));
var OTHERS = "Others";
var OTHERS_MIN = 5;
var ALWAYS_OTHERS = ["Non-Music", "Brass & Military"];
var MAX_PINS = 12;
var CERT_ID = "CERT";
var certNominal = (id) => {
  const m = /^CERT:(\d{3,7})$/.exec(String(id ?? ""));
  return m ? Number(m[1]) : null;
};
var normCert = (v) => String(v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
var fmtCert = (code) => code.replace(/(.{4})(?=.)/g, "$1-");
var MAX_DISCOUNT = 99;
var discounted = (price, pct) => pct > 0 ? Math.round(price * (100 - pct) / 100) : price;
var sortKey = (a) => String(a ?? "").replace(/^the\s+/i, "").toLowerCase();
function compareBoxes(a, b) {
  const na = /^\d+$/.test(a), nb = /^\d+$/.test(b);
  return na && nb ? Number(a) - Number(b) : na ? -1 : nb ? 1 : a.localeCompare(b, "ru");
}
var rub = (n) => n == null ? "\u2014" : new Intl.NumberFormat("ru-RU").format(n) + " \u20BD";

// src/server/domain/popularity.ts
init_schema();

// src/server/domain/records.ts
init_schema();

// src/server/domain/context.ts
var iso = (ms) => new Date(ms).toISOString();

// src/server/domain/records.ts
var EDITABLE = ["artist", "album", "year", "genre", "style", "country", "condition", "price", "cost", "box", "notes", "media"];
var json = (s, d) => {
  try {
    return s == null ? d : JSON.parse(String(s));
  } catch {
    return d;
  }
};
function fromRow(r) {
  return {
    id: String(r.id),
    artist: String(r.artist ?? ""),
    album: String(r.album ?? ""),
    year: r.year ?? null,
    genre: String(r.genre ?? ""),
    style: String(r.style ?? ""),
    country: String(r.country ?? ""),
    condition: String(r.condition ?? ""),
    price: r.price ?? null,
    cost: r.cost ?? null,
    box: String(r.box ?? ""),
    notes: String(r.notes ?? ""),
    label: String(r.label ?? ""),
    discogs_id: r.discogs_id ?? null,
    cover: r.cover ?? null,
    thumb: r.thumb ?? null,
    barcodes: json(r.barcodes, []),
    qty: Number(r.qty ?? 0),
    last_mv: r.last_mv ?? null,
    media: String(r.media ?? ""),
    moved_to: String(r.moved_to ?? ""),
    photos: json(r.photos, []),
    archived: !!r.archived,
    archived_at: r.archived_at ?? null,
    archived_by: r.archived_by ?? null,
    created_at: String(r.created_at ?? ""),
    updated_at: String(r.updated_at ?? ""),
    updated_ms: Number(r.updated_ms ?? 0)
  };
}
function toRow(r) {
  return {
    id: r.id,
    artist: r.artist,
    album: r.album,
    year: r.year,
    genre: r.genre,
    style: r.style,
    country: r.country,
    condition: r.condition,
    price: r.price,
    cost: r.cost,
    box: r.box,
    notes: r.notes,
    label: r.label,
    discogs_id: r.discogs_id,
    cover: r.cover,
    thumb: r.thumb,
    barcodes: JSON.stringify(r.barcodes || []),
    qty: r.qty,
    last_mv: r.last_mv,
    media: r.media || "",
    moved_to: r.moved_to || "",
    photos: r.photos?.length ? JSON.stringify(r.photos) : null,
    archived: r.archived ? 1 : 0,
    archived_at: r.archived_at,
    archived_by: r.archived_by,
    created_at: r.created_at,
    updated_at: r.updated_at,
    updated_ms: r.updated_ms
  };
}
function summary(r) {
  return {
    id: r.id,
    artist: r.artist,
    album: r.album,
    year: r.year,
    genre: r.genre,
    style: r.style,
    country: r.country,
    condition: r.condition,
    price: r.price,
    cost: r.cost,
    qty: r.qty,
    box: r.box,
    notes: r.notes,
    discogs_id: r.discogs_id,
    cover: r.cover,
    thumb: r.thumb,
    label: r.label,
    barcodes: r.barcodes,
    owner: ownerOf(r.id),
    media: r.media,
    moved_to: r.moved_to || "",
    photos: r.photos || [],
    updated_at: r.updated_at,
    updated_ms: r.updated_ms,
    archived: r.archived
  };
}
function emptyRec(id, nowMs) {
  return {
    id,
    artist: "",
    album: "",
    year: null,
    genre: "",
    style: "",
    country: "",
    condition: "",
    price: null,
    cost: null,
    box: "",
    notes: "",
    label: "",
    discogs_id: null,
    cover: null,
    thumb: null,
    barcodes: [],
    qty: 0,
    last_mv: null,
    media: "",
    moved_to: "",
    photos: [],
    archived: false,
    archived_at: null,
    archived_by: null,
    created_at: iso(nowMs),
    updated_at: iso(nowMs),
    updated_ms: nowMs
  };
}
var LIMITS = { artist: 300, album: 300, genre: 200, style: 300, country: 100, condition: 50, box: 40, notes: 2e3, media: 20 };
function cleanFields(body) {
  const out = {};
  for (const k of EDITABLE) {
    if (!(k in body)) continue;
    const v = body[k];
    if (k === "year" || k === "price" || k === "cost") {
      if (v === "" || v == null) {
        out[k] = null;
        continue;
      }
      const n = typeof v === "number" ? v : Number(String(v).replace(/\s+/g, "").replace(",", "."));
      if (!Number.isFinite(n)) throw bad(k === "year" ? "\u0413\u043E\u0434 \u2014 \u0447\u0438\u0441\u043B\u043E, \u043D\u0430\u043F\u0440\u0438\u043C\u0435\u0440 1982" : k === "cost" ? "\u0426\u0435\u043D\u0430 \u0437\u0430\u043A\u0443\u043F\u043A\u0438 \u2014 \u0447\u0438\u0441\u043B\u043E \u0432 \u0440\u0443\u0431\u043B\u044F\u0445, \u043D\u0430\u043F\u0440\u0438\u043C\u0435\u0440 300" : "\u0426\u0435\u043D\u0430 \u2014 \u0447\u0438\u0441\u043B\u043E \u0432 \u0440\u0443\u0431\u043B\u044F\u0445, \u043D\u0430\u043F\u0440\u0438\u043C\u0435\u0440 1500");
      const r = Math.round(n);
      if (k === "year" && (r < 1880 || r > 2100)) throw bad("\u0413\u043E\u0434 \u0434\u043E\u043B\u0436\u0435\u043D \u0431\u044B\u0442\u044C \u043C\u0435\u0436\u0434\u0443 1880 \u0438 2100");
      if ((k === "price" || k === "cost") && (r < 0 || r > 1e7)) throw bad(k === "cost" ? "\u0426\u0435\u043D\u0430 \u0437\u0430\u043A\u0443\u043F\u043A\u0438 \u2014 \u043E\u0442 0 \u0434\u043E 10 000 000 \u20BD" : "\u0426\u0435\u043D\u0430 \u0434\u043E\u043B\u0436\u043D\u0430 \u0431\u044B\u0442\u044C \u043E\u0442 0 \u0434\u043E 10 000 000 \u20BD");
      out[k] = r;
    } else {
      const s = String(v ?? "").trim();
      if (s.length > LIMITS[k]) throw bad(`\u0421\u043B\u0438\u0448\u043A\u043E\u043C \u0434\u043B\u0438\u043D\u043D\u043E\u0435 \u0437\u043D\u0430\u0447\u0435\u043D\u0438\u0435 \u043F\u043E\u043B\u044F (\u0431\u043E\u043B\u044C\u0448\u0435 ${LIMITS[k]} \u0441\u0438\u043C\u0432\u043E\u043B\u043E\u0432)`);
      out[k] = s;
    }
  }
  if ("barcodes" in body) {
    const b = parseBarcodes(body.barcodes);
    if (b.length > 20) throw bad("\u0428\u0442\u0440\u0438\u0445\u043A\u043E\u0434\u043E\u0432 \u043D\u0435 \u0431\u043E\u043B\u044C\u0448\u0435 20");
    out.barcodes = b;
  }
  return out;
}
async function getRec(r, id) {
  const row = await r.get(T.records, { id });
  return row ? fromRow(row) : null;
}
async function mustRec(r, rawId) {
  const id = normCode(rawId);
  if (!id) throw notFound("\u041F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
  const rec = await getRec(r, id);
  if (!rec) throw notFound(`\u041F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430 ${id} \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430`);
  return rec;
}
async function getRecs(r, ids) {
  const rows = await r.getMany(T.records, ids);
  return new Map(rows.map((x3) => {
    const rec = fromRow(x3);
    return [rec.id, rec];
  }));
}
async function allRecs(db, opts = {}) {
  const all = (await db.scanAll(T.records)).map(fromRow);
  return opts.untracked ? all : all.filter((r) => !isUntracked(r.id));
}
function writeRec(tx, rec, prev, nowMs) {
  rec.updated_at = iso(nowMs);
  rec.updated_ms = nowMs;
  tx.upsert(T.records, toRow(rec));
  const before = new Set((prev?.barcodes || []).map(barcodeKey).filter(Boolean));
  const after = new Set((rec.barcodes || []).map(barcodeKey).filter(Boolean));
  for (const k of before) if (!after.has(k)) tx.delete(T.barcodes, { code: k, record_id: rec.id });
  for (const k of after) if (!before.has(k)) tx.upsert(T.barcodes, { code: k, record_id: rec.id });
}
async function byBarcode(r, code) {
  const k = barcodeKey(code);
  if (k.length < 7) return [];
  const rows = await r.select(T.barcodes, { where: [["code", "=", k]] });
  if (!rows.length) return [];
  const recs = await getRecs(r, rows.map((x3) => String(x3.record_id)));
  return [...recs.values()].filter((x3) => !x3.archived).sort((a, b) => a.id.localeCompare(b.id));
}
var seriesOf = (s) => isOwner(String(s ?? "").toUpperCase()) ? String(s).toUpperCase() : "KN";
var seriesKey = (s) => "series:" + s;
var codeNumber = (id) => {
  const m = /^(KN|SD)(\d+)$/.exec(id);
  return m ? Number(m[2]) : null;
};
var formatCode = (s, n) => s + String(n).padStart(Math.max(SERIES_DIGITS[s], String(n).length), "0");
async function nextCode(tx, series) {
  const m = await tx.get(T.meta, { k: seriesKey(series) });
  const cur = Number(m?.v ?? 0);
  let n = cur + 1;
  for (let i = 0; i < 50; i++, n++) {
    const id = formatCode(series, n);
    if (!await tx.get(T.records, { id })) return { id, n, cur };
  }
  throw new Error("\u041D\u0435 \u043D\u0430\u0448\u0451\u043B \u0441\u0432\u043E\u0431\u043E\u0434\u043D\u044B\u0439 \u043A\u043E\u0434 \u0441\u0435\u0440\u0438\u0438 " + series);
}
function bumpSeries(tx, series, n, current) {
  if (current != null && n <= current) return;
  tx.upsert(T.meta, { k: seriesKey(series), v: n, s: null });
}
async function seriesCounter(r, series) {
  const m = await r.get(T.meta, { k: seriesKey(series) });
  return Number(m?.v ?? 0);
}
function checkManualCode(raw) {
  const id = normCode(raw);
  if (!CODE_RE.test(id)) throw bad(`\u041A\u043E\u0434 ${id || "(\u043F\u0443\u0441\u0442\u043E)"} \u043D\u0435 \u043F\u043E\u0445\u043E\u0436 \u043D\u0430 \u043D\u0430\u043A\u043B\u0435\u0439\u043A\u0443: \u043D\u0443\u0436\u043D\u043E KN \u0438\u043B\u0438 SD \u0438 \u0446\u0438\u0444\u0440\u044B, \u043D\u0430\u043F\u0440\u0438\u043C\u0435\u0440 KN000123`);
  return id;
}
function live(rec) {
  if (rec.qty > 0 && rec.archived) {
    rec.archived = false;
    rec.archived_at = null;
    rec.archived_by = null;
  }
  return rec;
}
function untrackedRec(id, nowMs) {
  return { ...emptyRec(id, nowMs), artist: UNTRACKED[id].name, album: UNTRACKED[id].album, archived: true, archived_at: iso(nowMs), archived_by: "\u0441\u043B\u0443\u0436\u0435\u0431\u043D\u0430\u044F" };
}

// src/server/domain/popularity.ts
var popScore = (p) => p ? p.have + p.want : 0;
var POP_MAX_AGE_MS = 30 * 864e5;
var popRow = (rel, nowMs) => ({
  id: rel.id,
  n_have: rel.have ?? 0,
  n_want: rel.want ?? 0,
  fetched_ms: nowMs,
  genres: JSON.stringify(rel.genres || []),
  styles: JSON.stringify(rel.styles || [])
});
function savePop(tx, rel, nowMs) {
  tx.upsert(T.pop, { ...popRow(rel, nowMs), fetched_ms: rel.have == null && rel.want == null ? 0 : nowMs });
}
var list = (v) => {
  if (v == null || v === "") return null;
  try {
    const a = JSON.parse(String(v));
    return Array.isArray(a) ? a.map(String) : null;
  } catch {
    return null;
  }
};
async function popMap(db) {
  const m = /* @__PURE__ */ new Map();
  for (const r of await db.scanAll(T.pop)) m.set(Number(r.id), { have: Number(r.n_have ?? 0), want: Number(r.n_want ?? 0), at: Number(r.fetched_ms ?? 0), genres: list(r.genres), styles: list(r.styles) });
  return m;
}

// src/server/domain/catalog.ts
init_schema();

// src/server/domain/boxes.ts
init_schema();

// src/shared/catalog.ts
function filterRecords(list2, q) {
  const raw = String(q.q ?? "");
  const needle = raw.trim().toLowerCase();
  const code = normCode(raw);
  const bc = looksLikeBarcode(raw) ? barcodeKey(raw) : "";
  const stock = q.stock || "in";
  const box = q.box || "";
  const owner = q.owner === "KN" || q.owner === "SD" ? q.owner : "";
  return list2.filter((r) => (!needle || r.id === code || !!bc && (r.barcodes || []).some((b) => barcodeKey(b) === bc) || [r.artist, r.album, r.genre, r.style, r.label].some((v) => String(v || "").toLowerCase().includes(needle))) && (!box || r.box === box) && (!owner || ownerOf(r.id) === owner) && (stock === "archived" ? r.archived : !r.archived || r.id === code) && // архив виден в своём фильтре и по точному коду
  (stock !== "in" || r.qty > 0) && (stock !== "out" || !r.qty) && (q.discogs !== "none" || !r.discogs_id) && (q.discogs !== "linked" || !!r.discogs_id) && (q.price !== "none" || r.price == null));
}
var CMP = {
  artist: (a, b) => sortKey(a.artist).localeCompare(sortKey(b.artist), "ru") || (a.year || 0) - (b.year || 0) || String(a.album).localeCompare(String(b.album), "ru") || a.id.localeCompare(b.id),
  recent: (a, b) => String(b.updated_at).localeCompare(String(a.updated_at)) || a.id.localeCompare(b.id),
  id: (a, b) => a.id.localeCompare(b.id),
  price: (a, b) => (b.price || 0) - (a.price || 0) || a.id.localeCompare(b.id)
};
function sortRecords(list2, sort = "artist") {
  return list2.sort(CMP[sort] || CMP.artist);
}
function searchCatalog(list2, q) {
  const found = sortRecords(filterRecords(list2, q), q.sort);
  const limit = Math.min(Math.max(1, Number(q.limit) || 100), 500);
  const offset = Math.max(0, Number(q.offset) || 0);
  return { total: found.length, copies: found.reduce((s, r) => s + (r.qty || 0), 0), items: found.slice(offset, offset + limit) };
}
function boxesOf(list2) {
  const by = /* @__PURE__ */ new Map();
  for (const r of list2) {
    if (!r.box || r.archived) continue;
    const b = by.get(r.box) || { box: r.box, titles: 0, copies: 0 };
    b.titles++;
    b.copies += r.qty || 0;
    by.set(r.box, b);
  }
  return [...by.values()].sort((a, b) => compareBoxes(a.box, b.box));
}
var BOX_KINDS = { melodiya: "\u041C\u0435\u043B\u043E\u0434\u0438\u044F", foreign: "\u0417\u0430\u0440\u0443\u0431\u0435\u0436\u043D\u044B\u0435", appraisal: "\u041E\u0446\u0435\u043D\u043A\u0430" };
var isBoxKind = (v) => typeof v === "string" && v in BOX_KINDS;
var MAIN_BOXES = Object.values(BOX_KINDS);
var isSovietRec = (r) => /мелоди|melodi/i.test(r.label || "") || /^(USSR|СССР)$/i.test((r.country || "").trim());
var soviet = isSovietRec;
function boxKindsOf(list2, explicit) {
  const votes = /* @__PURE__ */ new Map();
  for (const r of list2) if (r.box && !r.archived) votes.set(r.box, (votes.get(r.box) || 0) + (soviet(r) ? 1 : -1));
  const out = /* @__PURE__ */ new Map();
  for (const [b, v] of votes) out.set(b, v > 0 ? "melodiya" : "foreign");
  for (const [b, k] of explicit) if (isBoxKind(k)) out.set(b, k);
  else if (!out.has(b)) out.set(b, "foreign");
  return out;
}
function catalogStats(list2) {
  const recs = list2.filter((r) => !r.archived);
  return {
    titles: recs.length,
    in_stock: recs.filter((r) => r.qty > 0).length,
    copies: recs.reduce((s, r) => s + (r.qty || 0), 0),
    value: recs.reduce((s, r) => s + (r.qty || 0) * (r.price || 0), 0),
    linked: recs.filter((r) => r.discogs_id).length
  };
}
function nextUnlinked(list2, skip) {
  const sk = new Set(skip.map(normCode));
  const unlinked = list2.filter((r) => !r.discogs_id && !r.archived);
  const next = unlinked.filter((r) => !sk.has(r.id)).sort((a, b) => Number(b.qty > 0) - Number(a.qty > 0) || a.id.localeCompare(b.id))[0];
  return { left: unlinked.length, next: next || null };
}

// src/server/domain/users.ts
init_schema();
import crypto2 from "node:crypto";

// src/server/domain/ops.ts
init_schema();
import crypto from "node:crypto";

// src/shared/uuid.ts
var hex = (n, len) => n.toString(16).padStart(len, "0");
var lastMs = -1;
var counter = 0;
function random(n) {
  const b = new Uint8Array(n);
  globalThis.crypto.getRandomValues(b);
  return b;
}
function format(ms, randA, tail) {
  const t2 = hex(ms, 12);
  const b = Array.from(tail, (x3) => hex(x3, 2)).join("");
  const variant = (tail[0] & 63 | 128).toString(16).padStart(2, "0");
  return `${t2.slice(0, 8)}-${t2.slice(8, 12)}-7${hex(randA & 4095, 3)}-${variant}${b.slice(2, 4)}-${b.slice(4, 16)}`;
}
function uuidv7(now = Date.now()) {
  let ms = now;
  if (ms <= lastMs) {
    counter++;
    if (counter > 4095) {
      lastMs++;
      counter = random(2)[0] & 63;
    }
    ms = lastMs;
  } else {
    lastMs = ms;
    counter = (random(2)[0] << 4 | random(1)[0] & 15) & 2047;
  }
  return format(ms, counter, random(8));
}
function uuidv7Floor(ms) {
  const t2 = hex(Math.max(0, Math.floor(ms)), 12);
  return `${t2.slice(0, 8)}-${t2.slice(8, 12)}-0000-0000-000000000000`;
}
function uuidv7Time(id) {
  const h = String(id).replace(/-/g, "").slice(0, 12);
  return /^[0-9a-f]{12}$/i.test(h) ? parseInt(h, 16) : NaN;
}
var isUuid = (s) => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s);

// src/shared/time.ts
var DEFAULT_TZ = "Asia/Tomsk";
var fmts = /* @__PURE__ */ new Map();
function fmt(tz) {
  let f = fmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    });
    fmts.set(tz, f);
  }
  return f;
}
function isValidTz(tz) {
  try {
    fmt(tz);
    return true;
  } catch {
    return false;
  }
}
function localParts(ms, tz = DEFAULT_TZ) {
  const p = {};
  for (const x3 of fmt(tz).formatToParts(new Date(ms))) if (x3.type !== "literal") p[x3.type] = Number(x3.value);
  return { y: p.year, m: p.month, d: p.day, h: p.hour % 24, min: p.minute, s: p.second };
}
function tzOffsetMin(ms, tz = DEFAULT_TZ) {
  const p = localParts(ms, tz);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s);
  return Math.round((asUtc - Math.floor(ms / 1e3) * 1e3) / 6e4);
}
var pad = (n) => String(n).padStart(2, "0");
function localDay(t2, tz = DEFAULT_TZ) {
  const ms = typeof t2 === "number" ? t2 : new Date(t2).getTime();
  const p = localParts(ms, tz);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
}
function parseDay(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s ?? ""));
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return { y, m: mo, d };
}
function dayStartMs(day, tz = DEFAULT_TZ) {
  const p = parseDay(day);
  if (!p) throw new Error("\u041D\u0435\u0432\u0435\u0440\u043D\u0430\u044F \u0434\u0430\u0442\u0430: " + day);
  const guess = Date.UTC(p.y, p.m - 1, p.d);
  let t2 = guess - tzOffsetMin(guess, tz) * 6e4;
  t2 = guess - tzOffsetMin(t2, tz) * 6e4;
  return t2;
}
function addDays(day, n) {
  const p = parseDay(day);
  if (!p) throw new Error("\u041D\u0435\u0432\u0435\u0440\u043D\u0430\u044F \u0434\u0430\u0442\u0430: " + day);
  const dt = new Date(Date.UTC(p.y, p.m - 1, p.d + n));
  return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}
var ruDay = (day) => day.split("-").reverse().join(".");

// src/server/domain/ops.ts
var json2 = (s, d) => {
  try {
    return s == null ? d : JSON.parse(String(s));
  } catch {
    return d;
  }
};
function opFromRow(r) {
  return {
    id: String(r.id),
    kind: String(r.kind),
    status: r.status || "done",
    receipt: !!r.receipt,
    created_at: String(r.created_at),
    user_login: r.user_login ?? null,
    user_name: r.user_name ?? null,
    source: r.source ?? null,
    note: String(r.note ?? ""),
    ref: r.ref ?? null,
    lines: json2(r.lines, []),
    returns: json2(r.returns, []),
    request_hash: String(r.request_hash ?? ""),
    result: json2(r.result, null)
  };
}
function opToRow(o) {
  return {
    id: o.id,
    kind: o.kind,
    status: o.status,
    receipt: o.receipt ? 1 : 0,
    created_at: o.created_at,
    user_login: o.user_login,
    user_name: o.user_name,
    source: o.source,
    note: o.note,
    ref: o.ref,
    lines: o.lines.length ? JSON.stringify(o.lines) : null,
    returns: o.returns.length ? JSON.stringify(o.returns) : null,
    request_hash: o.request_hash,
    result: o.result === void 0 ? null : JSON.stringify(o.result)
  };
}
var OPID_RE = /^[A-Za-z0-9][A-Za-z0-9:_-]{7,79}$/;
function checkOpId(v) {
  if (v == null || v === "") return null;
  if (typeof v !== "string" || !OPID_RE.test(v)) throw bad("\u041D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u043D\u043E\u043C\u0435\u0440 \u043E\u043F\u0435\u0440\u0430\u0446\u0438\u0438");
  return v;
}
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = canonical(v[k]);
    return o;
  }
  return v;
}
var requestHash = (kind, req) => crypto.createHash("sha256").update(kind + "\n" + JSON.stringify(canonical(req ?? null))).digest("hex");
var TxCtx = class {
  constructor(tx, ctx, now, opId2, user) {
    this.tx = tx;
    this.ctx = ctx;
    this.now = now;
    this.opId = opId2;
    this.user = user;
    this.iso = iso(now);
  }
  iso;
  daily = /* @__PURE__ */ new Map();
  extraOps = [];
  /** что записать в строку операции (для чеков — строки и место продажи) */
  op = {};
  /** новый номер записи журнала (время — сейчас) */
  mid() {
    return uuidv7(this.now);
  }
  addDaily(ms, count, sum) {
    const day = localDay(ms, this.ctx.cfg.tz);
    const d = this.daily.get(day) || { count: 0, sum: 0 };
    d.count += count;
    d.sum += sum;
    this.daily.set(day, d);
  }
};
async function runOp(ctx, user, opIdRaw, kind, request, fn) {
  const opId2 = checkOpId(opIdRaw) || uuidv7(ctx.clock());
  const hash = requestHash(kind, request);
  return ctx.db.tx(async (tx) => {
    const prev = await tx.get(T.ops, { id: opId2 });
    if (prev) {
      const p = opFromRow(prev);
      if (p.request_hash !== hash) throw conflict("\u041E\u043F\u0435\u0440\u0430\u0446\u0438\u044F \u0441 \u044D\u0442\u0438\u043C \u043D\u043E\u043C\u0435\u0440\u043E\u043C \u0443\u0436\u0435 \u0432\u044B\u043F\u043E\u043B\u043D\u0435\u043D\u0430 \u0441 \u0434\u0440\u0443\u0433\u0438\u043C\u0438 \u0434\u0430\u043D\u043D\u044B\u043C\u0438. \u041E\u0431\u043D\u043E\u0432\u0438\u0442\u0435 \u0441\u0442\u0440\u0430\u043D\u0438\u0446\u0443.");
      return { result: p.result, replayed: true, opId: opId2 };
    }
    const t2 = new TxCtx(tx, ctx, ctx.clock(), opId2, user);
    const result = await fn(t2);
    await flushDaily(t2);
    const row = {
      id: opId2,
      kind,
      status: "done",
      receipt: false,
      created_at: t2.iso,
      user_login: user?.login ?? null,
      user_name: user?.name ?? null,
      source: null,
      note: "",
      ref: null,
      lines: [],
      returns: [],
      request_hash: hash,
      result,
      ...t2.op
    };
    tx.upsert(T.ops, opToRow(row));
    for (const o of t2.extraOps) tx.upsert(T.ops, opToRow(o));
    return { result, replayed: false, opId: opId2 };
  });
}
async function flushDaily(t2) {
  for (const [day, d] of t2.daily) {
    if (!d.count && !d.sum) continue;
    const cur = await t2.tx.get(T.daily, { day });
    t2.tx.upsert(T.daily, { day, count: Number(cur?.count ?? 0) + d.count, sum: Number(cur?.sum ?? 0) + d.sum });
  }
}
async function getOp(r, id) {
  const row = await r.get(T.ops, { id });
  return row ? opFromRow(row) : null;
}

// src/server/domain/users.ts
var SESSION_DAYS = 180;
var MIN_PASSWORD = 8;
var WINDOW_MS = 15 * 6e4;
var LIMIT_LOGIN = 10;
var LIMIT_IP = 30;
function hashPassword(pw) {
  const salt = crypto2.randomBytes(16).toString("hex");
  return `${salt}:${crypto2.scryptSync(pw, salt, 64).toString("hex")}`;
}
function checkPassword(pw, stored) {
  const [salt, hash] = String(stored || "").split(":");
  if (!salt || !hash || !/^[0-9a-f]+$/i.test(hash)) return false;
  const test = crypto2.scryptSync(pw, salt, 64), real = Buffer.from(hash, "hex");
  return real.length === test.length && crypto2.timingSafeEqual(real, test);
}
var DUMMY = hashPassword(crypto2.randomBytes(12).toString("hex"));
var tokenHash = (token) => crypto2.createHash("sha256").update(token).digest("hex");
var fromRow2 = (r) => ({
  login: String(r.login),
  name: String(r.name ?? r.login),
  pass_hash: String(r.pass_hash ?? ""),
  role: toRole(r.role),
  disabled: !!r.disabled,
  created_at: String(r.created_at ?? ""),
  updated_at: String(r.updated_at ?? "")
});
var toRow2 = (u) => ({ ...u, disabled: u.disabled ? 1 : 0 });
var normLogin = (s) => String(s ?? "").trim().toLowerCase();
var LOGIN_RE = /^[a-z0-9._-]{2,32}$/;
function checkNewPassword(pw) {
  const s = String(pw ?? "");
  if (s.length < MIN_PASSWORD) throw bad(`\u041F\u0430\u0440\u043E\u043B\u044C \u2014 \u043C\u0438\u043D\u0438\u043C\u0443\u043C ${MIN_PASSWORD} \u0441\u0438\u043C\u0432\u043E\u043B\u043E\u0432`);
  if (s.length > 200) throw bad("\u0421\u043B\u0438\u0448\u043A\u043E\u043C \u0434\u043B\u0438\u043D\u043D\u044B\u0439 \u043F\u0430\u0440\u043E\u043B\u044C");
  return s;
}
async function attemptsBlocked(ctx, keys) {
  const now = ctx.clock();
  for (const [key, limit] of keys) {
    const r = await ctx.db.get(T.login_attempts, { key });
    if (r && now - Number(r.window_ms) < WINDOW_MS && Number(r.count) >= limit) return true;
  }
  return false;
}
async function countFailure(ctx, keys) {
  const now = ctx.clock();
  await ctx.db.tx(async (tx) => {
    const rows = await tx.getMany(T.login_attempts, keys);
    const by = new Map(rows.map((r) => [String(r.key), r]));
    for (const key of keys) {
      const r = by.get(key);
      const fresh = !r || now - Number(r.window_ms) >= WINDOW_MS;
      tx.upsert(T.login_attempts, { key, count: fresh ? 1 : Number(r.count) + 1, window_ms: fresh ? now : Number(r.window_ms) });
    }
  });
}
async function login(ctx, body, ip) {
  const l = normLogin(body.login);
  const pw = String(body.password ?? "");
  const keys = [["login:" + l, LIMIT_LOGIN], ["ip:" + (ip || "-"), LIMIT_IP]];
  if (await attemptsBlocked(ctx, keys)) throw new HttpError(429, "\u0421\u043B\u0438\u0448\u043A\u043E\u043C \u043C\u043D\u043E\u0433\u043E \u043F\u043E\u043F\u044B\u0442\u043E\u043A \u0432\u0445\u043E\u0434\u0430. \u041F\u043E\u0434\u043E\u0436\u0434\u0438\u0442\u0435 15 \u043C\u0438\u043D\u0443\u0442.");
  const row = l ? await ctx.db.get(T.users, { login: l }) : null;
  const u = row ? fromRow2(row) : null;
  const ok = checkPassword(pw, u?.pass_hash || DUMMY) && !!u && !u.disabled;
  if (!ok) {
    await countFailure(ctx, keys.map((k) => k[0]));
    throw new HttpError(401, "\u041D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u043B\u043E\u0433\u0438\u043D \u0438\u043B\u0438 \u043F\u0430\u0440\u043E\u043B\u044C");
  }
  const token = crypto2.randomBytes(32).toString("hex");
  const now = ctx.clock();
  await ctx.db.tx(async (tx) => {
    tx.delete(T.login_attempts, { key: "login:" + l });
    tx.upsert(T.sessions, { id: tokenHash(token), login: u.login, name: u.name, role: u.role, created_at: iso(now), expires_ms: now + SESSION_DAYS * 864e5 });
  });
  return { token, user: { login: u.login, name: u.name, role: u.role } };
}
async function sessionUser(ctx, token) {
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
  const s = await ctx.db.get(T.sessions, { id: tokenHash(token) });
  if (!s || Number(s.expires_ms) < ctx.clock()) return null;
  return { login: String(s.login), name: String(s.name), role: toRole(s.role) };
}
async function logout(ctx, token) {
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return;
  await ctx.db.tx(async (tx) => {
    tx.delete(T.sessions, { id: tokenHash(token) });
  });
}
async function dropSessions(tx, login2, keep) {
  const rows = await tx.select(T.sessions, { index: "by_login", where: [["login", "=", login2]] });
  for (const r of rows) if (r.id !== keep) tx.delete(T.sessions, { id: String(r.id) });
}
async function changeOwnPassword(ctx, user, token, opId2, body) {
  const next = checkNewPassword(body.next);
  const row = await ctx.db.get(T.users, { login: user.login });
  if (!row || !checkPassword(String(body.current ?? ""), String(row.pass_hash))) throw bad("\u0422\u0435\u043A\u0443\u0449\u0438\u0439 \u043F\u0430\u0440\u043E\u043B\u044C \u043D\u0435\u0432\u0435\u0440\u043D\u044B\u0439");
  const hash = hashPassword(next);
  await runOp(ctx, user, opId2, "password.own", { login: user.login }, async (t2) => {
    const cur = await t2.tx.get(T.users, { login: user.login });
    if (!cur) throw notFound("\u0421\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    t2.tx.upsert(T.users, toRow2({ ...fromRow2(cur), pass_hash: hash, updated_at: t2.iso }));
    await dropSessions(t2.tx, user.login, tokenHash(token));
    return { ok: true };
  });
  return { ok: true };
}
var requireOwner = (u) => {
  if (u.role !== "owner") throw forbidden();
};
async function listUsers(ctx, me) {
  const rows = (await ctx.db.scanAll(T.users)).map(fromRow2).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.login.localeCompare(b.login));
  return rows.map((u) => ({ login: u.login, name: u.name, role: u.role, role_name: ROLES[u.role], created_at: u.created_at, disabled: u.disabled, me: u.login === me.login }));
}
async function createUser(ctx, me, opId2, body) {
  requireOwner(me);
  const l = normLogin(body.login);
  if (!LOGIN_RE.test(l)) throw bad("\u041B\u043E\u0433\u0438\u043D: 2\u201332 \u0441\u0438\u043C\u0432\u043E\u043B\u0430 \u2014 \u043B\u0430\u0442\u0438\u043D\u0438\u0446\u0430, \u0446\u0438\u0444\u0440\u044B, \u0442\u043E\u0447\u043A\u0430, \u0434\u0435\u0444\u0438\u0441");
  const pw = checkNewPassword(body.password);
  const role = toRole(body.role);
  const name2 = String(body.name ?? "").trim().slice(0, 60) || l;
  const hash = hashPassword(pw);
  const { result } = await runOp(ctx, me, opId2, "user.create", { l, role, name: name2 }, async (t2) => {
    if (await t2.tx.get(T.users, { login: l })) throw conflict("\u0422\u0430\u043A\u043E\u0439 \u043B\u043E\u0433\u0438\u043D \u0443\u0436\u0435 \u0435\u0441\u0442\u044C");
    t2.tx.upsert(T.users, toRow2({ login: l, name: name2, pass_hash: hash, role, disabled: false, created_at: t2.iso, updated_at: t2.iso }));
    return { ok: true, login: l };
  });
  return result;
}
async function updateUser(ctx, me, opId2, rawLogin, body) {
  requireOwner(me);
  const l = normLogin(rawLogin);
  const pw = body.password != null ? checkNewPassword(body.password) : null;
  const hash = pw ? hashPassword(pw) : null;
  const { result } = await runOp(ctx, me, opId2, "user.update", { l, disabled: body.disabled ?? null, role: body.role ?? null, name: body.name ?? null, pw: !!pw }, async (t2) => {
    const all = (await t2.tx.select(T.users)).map(fromRow2);
    const u = all.find((x3) => x3.login === l);
    if (!u) throw notFound("\u0421\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    const next = { ...u, updated_at: t2.iso };
    let drop = false;
    if (body.disabled != null) {
      if (u.login === me.login) throw bad("\u0421\u0435\u0431\u044F \u043E\u0442\u043A\u043B\u044E\u0447\u0438\u0442\u044C \u043D\u0435\u043B\u044C\u0437\u044F");
      next.disabled = !!body.disabled;
      drop ||= next.disabled;
    }
    if (hash) {
      if (u.login === me.login) throw bad("\u0421\u0432\u043E\u0439 \u043F\u0430\u0440\u043E\u043B\u044C \u043C\u0435\u043D\u044F\u0435\u0442\u0441\u044F \u0432 \u0440\u0430\u0437\u0434\u0435\u043B\u0435 \xAB\u0421\u043C\u0435\u043D\u0438\u0442\u044C \u043F\u0430\u0440\u043E\u043B\u044C\xBB");
      next.pass_hash = hash;
      drop = true;
    }
    if (body.role != null) {
      const role = toRole(body.role);
      if (u.login === me.login && role !== "owner") throw bad("\u0421\u0435\u0431\u044F \u043D\u0435\u043B\u044C\u0437\u044F \u043B\u0438\u0448\u0438\u0442\u044C \u043F\u0440\u0430\u0432 \u0432\u043B\u0430\u0434\u0435\u043B\u044C\u0446\u0430: \u0441\u043D\u0430\u0447\u0430\u043B\u0430 \u043D\u0430\u0437\u043D\u0430\u0447\u044C\u0442\u0435 \u0434\u0440\u0443\u0433\u043E\u0433\u043E \u0432\u043B\u0430\u0434\u0435\u043B\u044C\u0446\u0430");
      if (role !== u.role) {
        next.role = role;
        drop = true;
      }
    }
    if (body.name != null) {
      const name2 = String(body.name).trim().slice(0, 60);
      if (!name2) throw bad("\u0418\u043C\u044F \u043D\u0435 \u043C\u043E\u0436\u0435\u0442 \u0431\u044B\u0442\u044C \u043F\u0443\u0441\u0442\u044B\u043C");
      next.name = name2;
      drop = true;
    }
    const owners = all.map((x3) => x3.login === l ? next : x3).filter((x3) => x3.role === "owner" && !x3.disabled);
    if (!owners.length) throw bad("\u0414\u043E\u043B\u0436\u0435\u043D \u043E\u0441\u0442\u0430\u0442\u044C\u0441\u044F \u0445\u043E\u0442\u044F \u0431\u044B \u043E\u0434\u0438\u043D \u0434\u0435\u0439\u0441\u0442\u0432\u0443\u044E\u0449\u0438\u0439 \u0432\u043B\u0430\u0434\u0435\u043B\u0435\u0446");
    t2.tx.upsert(T.users, toRow2(next));
    if (drop) await dropSessions(t2.tx, l);
    return { ok: true };
  });
  return result;
}
async function ensureOwner(ctx, body) {
  const l = normLogin(body.login);
  if (!LOGIN_RE.test(l)) throw bad("\u041B\u043E\u0433\u0438\u043D: 2\u201332 \u0441\u0438\u043C\u0432\u043E\u043B\u0430 \u2014 \u043B\u0430\u0442\u0438\u043D\u0438\u0446\u0430, \u0446\u0438\u0444\u0440\u044B, \u0442\u043E\u0447\u043A\u0430, \u0434\u0435\u0444\u0438\u0441");
  const pw = checkNewPassword(body.password);
  const hash = hashPassword(pw);
  const now = ctx.clock();
  return ctx.db.tx(async (tx) => {
    const row = await tx.get(T.users, { login: l });
    const prev = row ? fromRow2(row) : null;
    const name2 = String(body.name ?? "").trim().slice(0, 60) || prev?.name || l;
    tx.upsert(T.users, toRow2({ login: l, name: name2, pass_hash: hash, role: "owner", disabled: false, created_at: prev?.created_at || iso(now), updated_at: iso(now) }));
    if (prev) await dropSessions(tx, l);
    return { ok: true, login: l, created: !prev };
  });
}
async function usersCount(ctx) {
  return (await ctx.db.scanAll(T.users)).length;
}

// src/server/domain/boxes.ts
var BOXES_VER = "boxes";
function normBoxCode(v) {
  return String(v ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
}
async function boxNames(r) {
  return (await r.scanAll(T.boxes)).map((x3) => ({ box: String(x3.code), name: String(x3.name || ""), kind: isBoxKind(x3.kind) ? x3.kind : "" }));
}
async function appraisalBoxes(r) {
  return new Set((await r.select(T.boxes)).filter((b) => b.kind === "appraisal").map((b) => String(b.code)));
}
async function listBoxes(ctx) {
  const recs = (await allRecs(ctx.db)).map(summary);
  const used = boxesOf(recs);
  const names = await boxNames(ctx.db);
  const kinds = boxKindsOf(recs, names.map((n) => [n.box, n.kind]));
  const set = new Set(names.filter((n) => n.kind).map((n) => n.box));
  const by = new Map(used.map((b) => [b.box, { ...b, name: "", kind: "foreign", kind_set: false }]));
  for (const n of names) by.set(n.box, { ...by.get(n.box) || { box: n.box, titles: 0, copies: 0, kind: "foreign", kind_set: false }, name: n.name });
  for (const b of by.values()) {
    b.kind = kinds.get(b.box) || "foreign";
    b.kind_set = set.has(b.box);
  }
  return [...by.values()].sort((a, b) => compareBoxes(a.box, b.box));
}
function bump(t2) {
  t2.tx.upsert(T.meta, { k: BOXES_VER, v: t2.now, s: t2.iso });
}
async function saveBox(ctx, me, opId2, body, isNew) {
  const code = normBoxCode(body.box);
  if (!code) throw bad("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u043D\u0430\u0437\u0432\u0430\u043D\u0438\u0435 \u044F\u0449\u0438\u043A\u0430");
  if (body.kind != null && body.kind !== "" && !isBoxKind(body.kind)) throw bad("\u0422\u0438\u043F \u044F\u0449\u0438\u043A\u0430: " + Object.values(BOX_KINDS).join(", "));
  const { result } = await runOp(ctx, me, opId2, isNew ? "box.create" : "box.update", { code, name: body.name ?? null, kind: body.kind ?? null }, async (t2) => {
    const cur = await t2.tx.get(T.boxes, { code });
    if (isNew && cur) throw conflict(`\u042F\u0449\u0438\u043A ${code} \u0443\u0436\u0435 \u0435\u0441\u0442\u044C`);
    const name2 = body.name != null ? String(body.name).trim().replace(/\s+/g, " ").slice(0, 60) : String(cur?.name || "");
    const kind = isBoxKind(body.kind) ? body.kind : String(cur?.kind || "");
    t2.tx.upsert(T.boxes, { code, name: name2, kind, created_at: cur?.created_at ?? t2.iso, updated_at: t2.iso });
    bump(t2);
    return { ok: true, box: code, name: name2, kind };
  });
  return result;
}
async function deleteBox(ctx, me, opId2, codeRaw) {
  const code = normBoxCode(codeRaw);
  const inUse = (await allRecs(ctx.db)).filter((r) => r.box === code && !r.archived).length;
  if (inUse) throw conflict(`\u0412 \u044F\u0449\u0438\u043A\u0435 ${code} \u043B\u0435\u0436\u0430\u0442 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 (${inUse}). \u0421\u043D\u0430\u0447\u0430\u043B\u0430 \u043F\u0435\u0440\u0435\u043B\u043E\u0436\u0438\u0442\u0435 \u0438\u0445 \u0432 \u0434\u0440\u0443\u0433\u043E\u0439 \u044F\u0449\u0438\u043A.`);
  const { result } = await runOp(ctx, me, opId2, "box.delete", { code }, async (t2) => {
    if (!await t2.tx.get(T.boxes, { code })) throw notFound("\u0422\u0430\u043A\u043E\u0433\u043E \u044F\u0449\u0438\u043A\u0430 \u043D\u0435\u0442");
    t2.tx.delete(T.boxes, { code });
    bump(t2);
    return { ok: true, box: code };
  });
  return result;
}
async function renameBox(ctx, me, opId2, fromRaw, toRaw) {
  const from = normBoxCode(fromRaw), to = normBoxCode(toRaw);
  if (!from) throw bad("\u041A\u0430\u043A\u043E\u0439 \u044F\u0449\u0438\u043A \u043F\u0435\u0440\u0435\u0438\u043C\u0435\u043D\u043E\u0432\u0430\u0442\u044C?");
  if (!to) throw bad("\u0412\u043F\u0438\u0448\u0438\u0442\u0435 \u043D\u043E\u0432\u043E\u0435 \u043D\u0430\u0437\u0432\u0430\u043D\u0438\u0435 \u044F\u0449\u0438\u043A\u0430");
  const all = await allRecs(ctx.db);
  const ids = all.filter((r) => r.box === from).map((r) => r.id);
  if (to !== from && all.some((r) => r.box === to)) throw conflict(`\u042F\u0449\u0438\u043A \xAB${to}\xBB \u0443\u0436\u0435 \u0435\u0441\u0442\u044C: \u0432\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0434\u0440\u0443\u0433\u043E\u0435 \u043D\u0430\u0437\u0432\u0430\u043D\u0438\u0435`);
  const open = (await ctx.db.scanAll(T.stocktakes)).filter((s) => s.status === "open" && s.box === from);
  if (open.length) throw conflict(`\u041F\u043E \u044F\u0449\u0438\u043A\u0443 \xAB${from}\xBB \u0438\u0434\u0451\u0442 \u0440\u0435\u0432\u0438\u0437\u0438\u044F \u2014 \u0441\u043D\u0430\u0447\u0430\u043B\u0430 \u0437\u0430\u0432\u0435\u0440\u0448\u0438\u0442\u0435 \u0435\u0451`);
  const { result } = await runOp(ctx, me, opId2, "box.rename", { from, to }, async (t2) => {
    const row = await t2.tx.get(T.boxes, { code: from });
    if (to !== from && await t2.tx.get(T.boxes, { code: to })) throw conflict(`\u042F\u0449\u0438\u043A \xAB${to}\xBB \u0443\u0436\u0435 \u0435\u0441\u0442\u044C: \u0432\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0434\u0440\u0443\u0433\u043E\u0435 \u043D\u0430\u0437\u0432\u0430\u043D\u0438\u0435`);
    if (!row && !ids.length) throw notFound("\u0422\u0430\u043A\u043E\u0433\u043E \u044F\u0449\u0438\u043A\u0430 \u043D\u0435\u0442");
    const recs = await getRecs(t2.tx, ids);
    for (const r of recs.values()) {
      if (r.box !== from) continue;
      const prev = { ...r, barcodes: [...r.barcodes] };
      writeRec(t2.tx, { ...r, box: to }, prev, t2.now);
    }
    if (to !== from) t2.tx.delete(T.boxes, { code: from });
    t2.tx.upsert(T.boxes, { code: to, name: "", kind: String(row?.kind || ""), created_at: row?.created_at ?? t2.iso, updated_at: t2.iso });
    bump(t2);
    return { ok: true, box: to, moved: recs.size };
  });
  return result;
}
function targetOf(r, appraisal) {
  if (MAIN_BOXES.includes(r.box)) return r.box;
  if (r.box && appraisal.has(r.box)) return BOX_KINDS.appraisal;
  return isSovietRec(r) ? BOX_KINDS.melodiya : BOX_KINDS.foreign;
}
async function mergePlan(ctx) {
  const recs = await allRecs(ctx.db);
  const rows = await ctx.db.select(T.boxes);
  const appraisal = new Set(rows.filter((b) => b.kind === "appraisal").map((b) => String(b.code)));
  const to = new Map(MAIN_BOXES.map((b) => [b, { titles: 0, copies: 0 }]));
  const old = /* @__PURE__ */ new Map();
  let moving = 0;
  for (const r of recs) {
    const t2 = targetOf(r, appraisal);
    if (!r.archived) {
      const x3 = to.get(t2);
      x3.titles++;
      x3.copies += r.qty;
    }
    if (t2 === r.box) continue;
    moving++;
    if (r.box) {
      const o = old.get(r.box) || { titles: 0, to: /* @__PURE__ */ new Set() };
      if (!r.archived) o.titles++;
      o.to.add(t2);
      old.set(r.box, o);
    }
  }
  for (const b of rows) {
    const c = String(b.code);
    if (!MAIN_BOXES.includes(c) && !old.has(c)) old.set(c, { titles: 0, to: /* @__PURE__ */ new Set() });
  }
  const busy = (await ctx.db.scanAll(T.stocktakes)).some((s) => s.status === "open");
  return {
    moving,
    busy,
    targets: MAIN_BOXES.map((b) => ({ box: b, ...to.get(b) })),
    old: [...old].map(([box, o]) => ({ box, titles: o.titles, to: [...o.to] })).sort((a, b) => compareBoxes(a.box, b.box))
  };
}
async function mergeToThree(ctx, me, opId2) {
  requireOwner(me);
  const open = (await ctx.db.scanAll(T.stocktakes)).filter((s) => s.status === "open");
  if (open.length) throw conflict("\u0418\u0434\u0451\u0442 \u0440\u0435\u0432\u0438\u0437\u0438\u044F \u2014 \u0441\u043D\u0430\u0447\u0430\u043B\u0430 \u0437\u0430\u0432\u0435\u0440\u0448\u0438\u0442\u0435 \u0438\u043B\u0438 \u043E\u0442\u043C\u0435\u043D\u0438\u0442\u0435 \u0435\u0451");
  const ids = (await allRecs(ctx.db)).filter((r) => !MAIN_BOXES.includes(r.box)).map((r) => r.id);
  const { result } = await runOp(ctx, me, opId2, "box.merge3", { n: ids.length }, async (t2) => {
    const rows = await t2.tx.select(T.boxes);
    const appraisal = new Set(rows.filter((b) => b.kind === "appraisal").map((b) => String(b.code)));
    const recs = await getRecs(t2.tx, ids);
    const moved = Object.fromEntries(MAIN_BOXES.map((b) => [b, 0]));
    for (const r of recs.values()) {
      const to = targetOf(r, appraisal);
      if (to === r.box) continue;
      const prev = { ...r, barcodes: [...r.barcodes] };
      writeRec(t2.tx, { ...r, box: to }, prev, t2.now);
      moved[to]++;
    }
    const named = rows.map((b) => String(b.code)).filter((c) => !MAIN_BOXES.includes(c));
    for (const code of named) t2.tx.delete(T.boxes, { code });
    const removed = /* @__PURE__ */ new Set([...named, ...[...recs.values()].map((r) => r.box).filter((b) => b && !MAIN_BOXES.includes(b))]);
    for (const [kind, name2] of Object.entries(BOX_KINDS)) {
      const cur = rows.find((b) => String(b.code) === name2);
      t2.tx.upsert(T.boxes, { code: name2, name: "", kind, created_at: cur?.created_at ?? t2.iso, updated_at: t2.iso });
    }
    bump(t2);
    return { ok: true, moved, removed: removed.size };
  });
  return result;
}

// src/server/domain/stock.ts
init_schema();
function mvFromRow(r) {
  return {
    id: String(r.id),
    record_id: String(r.record_id),
    op_id: String(r.op_id ?? ""),
    kind: r.kind,
    delta: Number(r.delta),
    qty_after: Number(r.qty_after ?? 0),
    price: r.price ?? null,
    source: r.source ?? null,
    return_of: r.return_of ?? null,
    cancels: r.cancels ?? null,
    stocktake_id: r.stocktake_id ?? null,
    user_login: r.user_login ?? null,
    user_name: r.user_name ?? null,
    note: String(r.note ?? ""),
    created_at: String(r.created_at),
    legacy_id: r.legacy_id ?? null,
    cost: r.cost ?? null
  };
}
var mvToRow = (m) => ({ ...m });
var name = (r) => [r.artist, r.album].filter(Boolean).join(", ") || r.id;
function applyMoves(t2, recs, lines, opts = {}) {
  const touched = /* @__PURE__ */ new Map();
  const before = /* @__PURE__ */ new Map();
  const out = [];
  for (const ln of lines) {
    const rec = recs.get(ln.recordId);
    if (!rec) throw conflict(`\u041F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430 ${ln.recordId} \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430`);
    if (!Number.isSafeInteger(ln.delta) || ln.delta === 0) throw new Error("\u041D\u0435\u0432\u0435\u0440\u043D\u043E\u0435 \u0438\u0437\u043C\u0435\u043D\u0435\u043D\u0438\u0435 \u043E\u0441\u0442\u0430\u0442\u043A\u0430");
    if (!before.has(rec.id)) before.set(rec.id, opts.prev?.has(rec.id) ? opts.prev.get(rec.id) : { ...rec, barcodes: [...rec.barcodes] });
    const free = isUntracked(rec.id);
    const next = free ? rec.qty : rec.qty + ln.delta;
    if (next < 0) {
      throw conflict(
        rec.qty > 0 ? `${name(rec)}: \u0432 \u043D\u0430\u043B\u0438\u0447\u0438\u0438 \u0442\u043E\u043B\u044C\u043A\u043E ${rec.qty} \u0448\u0442.` : `${name(rec)}: \u043D\u0435\u0442 \u0432 \u043D\u0430\u043B\u0438\u0447\u0438\u0438`,
        { record_id: rec.id, qty: rec.qty }
      );
    }
    const m = {
      id: t2.mid(),
      record_id: rec.id,
      op_id: t2.opId,
      kind: ln.kind,
      delta: ln.delta,
      qty_after: next,
      price: ln.price ?? null,
      source: ln.source ?? null,
      return_of: ln.returnOf ?? null,
      cancels: ln.cancels ?? null,
      stocktake_id: ln.stocktakeId ?? null,
      user_login: t2.user?.login ?? null,
      user_name: t2.user?.name ?? null,
      note: (ln.note ?? "").slice(0, 300),
      created_at: t2.iso,
      legacy_id: null,
      cost: MONEY_KINDS.includes(ln.kind) ? ln.cost !== void 0 ? ln.cost : rec.cost ?? null : null
    };
    rec.qty = next;
    rec.last_mv = m.id;
    live(rec);
    touched.set(rec.id, rec);
    out.push(m);
    if (MONEY_KINDS.includes(ln.kind)) t2.addDaily(ln.statsAt ?? t2.now, -ln.delta, -ln.delta * (ln.price || 0));
  }
  for (const rec of touched.values()) writeRec(t2.tx, rec, before.get(rec.id) ?? null, t2.now);
  for (const m of out) t2.tx.upsert(T.movements, mvToRow(m));
  const opLines = out.map((m) => ({ mid: m.id, record_id: m.record_id, delta: m.delta, price: m.price, kind: m.kind, ...m.cost != null ? { cost: m.cost } : {} }));
  return { movements: out, opLines };
}

// src/server/domain/discogs.ts
var UA = "KanavkaInventory/2.0";
function trimRelease(r, nowIso) {
  const img = (r.images || []).find((i) => i.type === "primary") || (r.images || [])[0] || {};
  return {
    id: Number(r.id),
    uri: String(r.uri || ""),
    title: String(r.title || ""),
    artists: (r.artists || []).map((a) => String(a.name || "").replace(/ \(\d+\)$/, "")).join(", "),
    year: r.year ? Number(r.year) : null,
    released: String(r.released || ""),
    country: String(r.country || ""),
    labels: (r.labels || []).map((l) => ({ name: String(l.name || "").replace(/ \(\d+\)$/, ""), catno: String(l.catno || "") })),
    formats: (r.formats || []).map((f) => [Number(f.qty) > 1 ? `${f.qty}\xD7` : "", f.name, ...f.descriptions || []].filter(Boolean).join(" ")),
    genres: r.genres || [],
    styles: r.styles || [],
    barcodes: [...new Set((r.identifiers || []).filter((i) => /barcode/i.test(i.type || "")).map((i) => String(i.value || "").replace(/\D/g, "")).filter((v) => v.length >= 8 && v.length <= 14))],
    tracklist: (r.tracklist || []).filter((t2) => t2.type_ === "track" || !t2.type_).map((t2) => ({ pos: String(t2.position || ""), title: String(t2.title || ""), dur: String(t2.duration || "") })),
    master_id: r.master_id || null,
    image: String(img.uri || ""),
    thumb: String(img.uri150 || ""),
    lowest_price: r.lowest_price ?? null,
    num_for_sale: r.num_for_sale ?? null,
    have: Number.isFinite(Number(r.community?.have)) && r.community?.have != null ? Number(r.community.have) : null,
    want: Number.isFinite(Number(r.community?.want)) && r.community?.want != null ? Number(r.community.want) : null,
    fetched_at: nowIso
  };
}
function pickResult(r) {
  return {
    id: Number(r.id),
    title: String(r.title || ""),
    year: r.year ? Number(r.year) : null,
    country: String(r.country || ""),
    label: (r.label || []).slice(0, 2).join(", "),
    catno: String(r.catno || ""),
    format: (r.format || []).join(", "),
    thumb: String(r.thumb || r.cover_image || ""),
    master_id: r.master_id || null,
    have: r.community?.have != null && Number.isFinite(Number(r.community.have)) ? Number(r.community.have) : null,
    want: r.community?.want != null && Number.isFinite(Number(r.community.want)) ? Number(r.community.want) : null
  };
}
var LAT2CYR = { A: "\u0410", B: "\u0412", E: "\u0415", K: "\u041A", M: "\u041C", H: "\u041D", O: "\u041E", P: "\u0420", C: "\u0421", T: "\u0422", X: "\u0425", Y: "\u0423" };
var CYR2LAT = Object.fromEntries(Object.entries(LAT2CYR).map(([l, c]) => [c, l]));
var normCatno = (raw) => String(raw || "").trim().toUpperCase().replace(/ё/gi, "\u0415").replace(/[\u2010-\u2015\u2212]/g, "-").replace(/\s*-\s*/g, "-").replace(/\s+/g, " ").slice(0, 60);
function catnoVariants(raw) {
  const b = normCatno(raw);
  if (!b) return [];
  const cyr = b.replace(/[ABEKMHOPCTXY]/g, (ch) => LAT2CYR[ch]);
  const lat = b.replace(/[АВЕКМНОРСТХУ]/g, (ch) => CYR2LAT[ch]);
  const discogsStyle = /^[А-Я0-9]+-/.test(cyr) ? cyr.replace("-", "\u2014") : cyr;
  return [.../* @__PURE__ */ new Set([discogsStyle, b, lat])].slice(0, 3);
}
var isMelodiya = (r) => /мелоди|melodi/i.test(r.label);
var COUNTRY_EN = {
  "\u0441\u0441\u0441\u0440": "USSR",
  "\u0440\u043E\u0441\u0441\u0438\u044F": "Russia",
  "\u0440\u0444": "Russia",
  "\u0432\u0435\u043B\u0438\u043A\u043E\u0431\u0440\u0438\u0442\u0430\u043D\u0438\u044F": "UK",
  "\u0430\u043D\u0433\u043B\u0438\u044F": "UK",
  "\u0431\u0440\u0438\u0442\u0430\u043D\u0438\u044F": "UK",
  "\u0441\u0448\u0430": "US",
  "\u0430\u043C\u0435\u0440\u0438\u043A\u0430": "US",
  "\u0433\u0435\u0440\u043C\u0430\u043D\u0438\u044F": "Germany",
  "\u0444\u0440\u0433": "Germany",
  "\u0433\u0434\u0440": "German Democratic Republic (GDR)",
  "\u0444\u0440\u0430\u043D\u0446\u0438\u044F": "France",
  "\u0438\u0442\u0430\u043B\u0438\u044F": "Italy",
  "\u044F\u043F\u043E\u043D\u0438\u044F": "Japan",
  "\u0435\u0432\u0440\u043E\u043F\u0430": "Europe",
  "\u043A\u0430\u043D\u0430\u0434\u0430": "Canada",
  "\u043D\u0438\u0434\u0435\u0440\u043B\u0430\u043D\u0434\u044B": "Netherlands",
  "\u0433\u043E\u043B\u043B\u0430\u043D\u0434\u0438\u044F": "Netherlands",
  "\u043F\u043E\u043B\u044C\u0448\u0430": "Poland",
  "\u0447\u0435\u0445\u043E\u0441\u043B\u043E\u0432\u0430\u043A\u0438\u044F": "Czechoslovakia",
  "\u0447\u0435\u0445\u0438\u044F": "Czech Republic",
  "\u0432\u0435\u043D\u0433\u0440\u0438\u044F": "Hungary",
  "\u0431\u043E\u043B\u0433\u0430\u0440\u0438\u044F": "Bulgaria",
  "\u044E\u0433\u043E\u0441\u043B\u0430\u0432\u0438\u044F": "Yugoslavia",
  "\u0438\u0441\u043F\u0430\u043D\u0438\u044F": "Spain",
  "\u0448\u0432\u0435\u0446\u0438\u044F": "Sweden",
  "\u0430\u0432\u0441\u0442\u0440\u0430\u043B\u0438\u044F": "Australia",
  "\u0431\u0440\u0430\u0437\u0438\u043B\u0438\u044F": "Brazil",
  "\u0443\u043A\u0440\u0430\u0438\u043D\u0430": "Ukraine",
  "\u043B\u0430\u0442\u0432\u0438\u044F": "Latvia",
  "\u043B\u0438\u0442\u0432\u0430": "Lithuania",
  "\u044D\u0441\u0442\u043E\u043D\u0438\u044F": "Estonia",
  "\u0431\u0435\u043B\u044C\u0433\u0438\u044F": "Belgium",
  "\u0430\u0432\u0441\u0442\u0440\u0438\u044F": "Austria",
  "\u0448\u0432\u0435\u0439\u0446\u0430\u0440\u0438\u044F": "Switzerland",
  "\u0434\u0430\u043D\u0438\u044F": "Denmark",
  "\u0444\u0438\u043D\u043B\u044F\u043D\u0434\u0438\u044F": "Finland",
  "\u043D\u043E\u0440\u0432\u0435\u0433\u0438\u044F": "Norway",
  "\u0433\u0440\u0435\u0446\u0438\u044F": "Greece",
  "\u0442\u0443\u0440\u0446\u0438\u044F": "Turkey",
  "\u0438\u043D\u0434\u0438\u044F": "India",
  "\u0430\u0440\u0433\u0435\u043D\u0442\u0438\u043D\u0430": "Argentina",
  "\u043C\u0435\u043A\u0441\u0438\u043A\u0430": "Mexico",
  "\u043A\u043E\u0440\u0435\u044F": "South Korea",
  "\u043A\u0438\u0442\u0430\u0439": "China"
};
var COUNTRY_ALIAS = {
  usa: "US",
  "u.s.": "US",
  "u.s.a.": "US",
  "united states": "US",
  "united states of america": "US",
  america: "US",
  "united kingdom": "UK",
  "great britain": "UK",
  england: "UK",
  britain: "UK",
  gb: "UK",
  "u.k.": "UK",
  "soviet union": "USSR",
  "ussr": "USSR",
  "russian federation": "Russia",
  "west germany": "Germany",
  "east germany": "German Democratic Republic (GDR)",
  gdr: "German Democratic Republic (GDR)",
  holland: "Netherlands"
};
var countryEn = (c) => {
  const s = String(c ?? "").trim();
  const k = s.toLowerCase();
  return COUNTRY_EN[k] || COUNTRY_ALIAS[k] || s;
};
function rankResults(list2, year, country) {
  const ctry = countryEn(country).toLowerCase();
  if (!year && !ctry) return list2;
  const score = (r) => (year ? r.year ? Math.min(40, Math.abs(r.year - year)) : 40 : 0) + (ctry && countryEn(r.country).toLowerCase() !== ctry ? 5 : 0);
  return list2.map((r, i) => ({ r, i, s: score(r) })).sort((a, b) => a.s - b.s || a.i - b.i).map((x3) => x3.r);
}
var labelOf = (rel) => {
  const l = rel.labels[0];
  return l ? `${l.name}${l.catno && l.catno.toLowerCase() !== "none" ? ", " + l.catno : ""}` : "";
};
function createDiscogs(o) {
  const f = o.fetch || fetch;
  const now = o.now || Date.now;
  const sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const spacing = o.spacingMs ?? 1100;
  const maxWait = o.maxWaitMs ?? 5e3;
  const timeout = o.timeoutMs ?? 8e3;
  let nextSlot = 0;
  const cache2 = /* @__PURE__ */ new Map();
  async function slot() {
    const t2 = now();
    const at = Math.max(t2, nextSlot);
    if (at - t2 > maxWait) throw new HttpError(503, "Discogs: \u0441\u043B\u0438\u0448\u043A\u043E\u043C \u043C\u043D\u043E\u0433\u043E \u0437\u0430\u043F\u0440\u043E\u0441\u043E\u0432 \u043F\u043E\u0434\u0440\u044F\u0434. \u041F\u043E\u043F\u0440\u043E\u0431\u0443\u0439\u0442\u0435 \u0447\u0435\u0440\u0435\u0437 \u043C\u0438\u043D\u0443\u0442\u0443.");
    nextSlot = at + spacing;
    if (at > t2) await sleep(at - t2);
  }
  async function call(path5, notFoundMessage) {
    if (!o.token) throw new HttpError(503, "Discogs \u043D\u0435 \u043F\u043E\u0434\u043A\u043B\u044E\u0447\u0451\u043D: \u043D\u0430 \u0441\u0435\u0440\u0432\u0435\u0440\u0435 \u043D\u0435 \u0437\u0430\u0434\u0430\u043D \u0442\u043E\u043A\u0435\u043D DISCOGS_TOKEN");
    for (let attempt = 0; ; attempt++) {
      await slot();
      let res;
      try {
        res = await f(o.api + path5, {
          headers: { Authorization: `Discogs token=${o.token}`, "User-Agent": UA, Accept: "application/json" },
          signal: AbortSignal.timeout(timeout)
        });
      } catch (e) {
        const name2 = e?.name;
        if (name2 === "TimeoutError" || name2 === "AbortError") throw new HttpError(504, `Discogs \u043D\u0435 \u043E\u0442\u0432\u0435\u0442\u0438\u043B \u0437\u0430 ${Math.round(timeout / 1e3)} \u0441\u0435\u043A\u0443\u043D\u0434. \u041F\u043E\u043F\u0440\u043E\u0431\u0443\u0439\u0442\u0435 \u0435\u0449\u0451 \u0440\u0430\u0437.`);
        throw new HttpError(502, "\u041D\u0435\u0442 \u0441\u0432\u044F\u0437\u0438 \u0441 Discogs. \u041F\u043E\u043F\u0440\u043E\u0431\u0443\u0439\u0442\u0435 \u0435\u0449\u0451 \u0440\u0430\u0437.");
      }
      if (res.status === 429) {
        const ra = Number(res.headers.get("retry-after"));
        const wait = Number.isFinite(ra) && ra > 0 ? ra * 1e3 : 3e3;
        await res.body?.cancel().catch(() => void 0);
        if (attempt === 0 && wait <= 1e4) {
          nextSlot = Math.max(nextSlot, now() + wait);
          continue;
        }
        throw new HttpError(503, `Discogs \u043F\u0440\u043E\u0441\u0438\u0442 \u043F\u043E\u0434\u043E\u0436\u0434\u0430\u0442\u044C${Number.isFinite(ra) && ra > 0 ? ` ${Math.ceil(ra)} \u0441` : ""}. \u041F\u043E\u043F\u0440\u043E\u0431\u0443\u0439\u0442\u0435 \u0447\u0443\u0442\u044C \u043F\u043E\u0437\u0436\u0435.`);
      }
      if (res.status === 404 && notFoundMessage) {
        await res.body?.cancel().catch(() => void 0);
        throw new HttpError(404, notFoundMessage);
      }
      if (res.status === 401 || res.status === 403) {
        await res.body?.cancel().catch(() => void 0);
        throw new HttpError(502, "Discogs \u043E\u0442\u043A\u043B\u043E\u043D\u0438\u043B \u0442\u043E\u043A\u0435\u043D: \u043F\u0440\u043E\u0432\u0435\u0440\u044C\u0442\u0435 DISCOGS_TOKEN");
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => void 0);
        throw new HttpError(502, `Discogs \u043E\u0442\u0432\u0435\u0442\u0438\u043B \u043E\u0448\u0438\u0431\u043A\u043E\u0439 ${res.status}. \u041F\u043E\u043F\u0440\u043E\u0431\u0443\u0439\u0442\u0435 \u043F\u043E\u0437\u0436\u0435.`);
      }
      try {
        return await res.json();
      } catch {
        throw new HttpError(502, "Discogs \u043F\u0440\u0438\u0441\u043B\u0430\u043B \u043D\u0435\u043F\u043E\u043D\u044F\u0442\u043D\u044B\u0439 \u043E\u0442\u0432\u0435\u0442");
      }
    }
  }
  const cached = async (key, fn) => {
    const c = cache2.get(key);
    if (c && now() - c.at < 36e5) return c.v;
    const v = await fn();
    cache2.set(key, { at: now(), v });
    if (cache2.size > 300) cache2.delete(cache2.keys().next().value);
    return v;
  };
  return {
    enabled: () => Boolean(o.token),
    search({ artist = "", album = "", year = null, country = "", q = "" }) {
      const ctry = countryEn(country);
      return cached(JSON.stringify([artist, album, year, ctry, q]), async () => {
        const base = { type: "release", format: "Vinyl", per_page: "50" };
        const exact = { ...base };
        if (artist) exact.artist = artist;
        if (album) exact.release_title = album;
        const seen = /* @__PURE__ */ new Map();
        const add = (data) => {
          for (const r of data.results || []) if (!seen.has(Number(r.id))) seen.set(Number(r.id), pickResult(r));
        };
        if (q) add(await call("/database/search?" + new URLSearchParams({ ...base, q })));
        else {
          if (year || ctry) {
            const f2 = { ...exact };
            if (year) f2.year = String(year);
            if (ctry) f2.country = ctry;
            add(await call("/database/search?" + new URLSearchParams(f2)));
            if (year && ctry && seen.size < 3) add(await call("/database/search?" + new URLSearchParams({ ...exact, year: String(year) })));
          }
          add(await call("/database/search?" + new URLSearchParams(exact)));
          if (!seen.size) add(await call("/database/search?" + new URLSearchParams({ ...base, q: `${artist} ${album}`.trim() })));
        }
        return rankResults([...seen.values()], year, ctry).slice(0, 16);
      });
    },
    searchCatno(catno) {
      const vs = catnoVariants(catno);
      return cached("cat:" + vs.join("|"), async () => {
        const seen = /* @__PURE__ */ new Map();
        const add = (data) => {
          for (const r of data.results || []) if (!seen.has(Number(r.id))) seen.set(Number(r.id), pickResult(r));
        };
        for (const v of vs) {
          add(await call("/database/search?" + new URLSearchParams({ type: "release", format: "Vinyl", catno: v, per_page: "50" })));
          if (seen.size) break;
        }
        if (!seen.size && vs[0]) add(await call("/database/search?" + new URLSearchParams({ type: "release", format: "Vinyl", q: normCatno(catno), per_page: "50" })));
        return [...seen.values()].map((r, i) => ({ r, i })).sort((a, b) => Number(isMelodiya(b.r)) - Number(isMelodiya(a.r)) || a.i - b.i).map((x3) => x3.r).slice(0, 16);
      });
    },
    searchBarcode(code) {
      const digits = String(code).replace(/\D/g, "");
      return cached("bc:" + digits, async () => {
        const variants = [...new Set([digits, digits.replace(/^0+/, ""), digits.length === 12 ? "0" + digits : ""].filter(Boolean))];
        const seen = /* @__PURE__ */ new Map();
        for (const v of variants) {
          const data = await call("/database/search?" + new URLSearchParams({ type: "release", barcode: v, per_page: "25" }));
          for (const r of data.results || []) if (!seen.has(Number(r.id))) seen.set(Number(r.id), pickResult(r));
          if (seen.size) break;
        }
        const vinyl = (r) => /vinyl/i.test(r.format) ? 0 : 1;
        return [...seen.values()].map((r, i) => ({ r, i })).sort((a, b) => vinyl(a.r) - vinyl(b.r) || a.i - b.i).map((x3) => x3.r).slice(0, 12);
      });
    },
    async release(id) {
      if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, "\u041D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u043D\u043E\u043C\u0435\u0440 \u0440\u0435\u043B\u0438\u0437\u0430 Discogs");
      return trimRelease(await call(`/releases/${id}`, "\u0420\u0435\u043B\u0438\u0437 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D \u043D\u0430 Discogs"), new Date(now()).toISOString());
    }
  };
}

// src/server/domain/reports.ts
init_schema();
var DAY = 864e5;
async function salesStats(ctx) {
  const today = localDay(ctx.clock(), ctx.cfg.tz);
  const from = addDays(today, -29);
  const rows = await ctx.db.select(T.daily, { where: [["day", ">=", from]] });
  const week = addDays(today, -6);
  const sum = (f, k) => rows.filter(f).reduce((a, r) => a + Number(r[k] || 0), 0);
  return {
    today: sum((r) => r.day === today, "count"),
    today_sum: sum((r) => r.day === today, "sum"),
    week: sum((r) => String(r.day) >= week, "count"),
    week_sum: sum((r) => String(r.day) >= week, "sum"),
    month: sum(() => true, "count"),
    month_sum: sum(() => true, "sum")
  };
}
async function movementsBetween(db, fromMs, endMs, maxRows = Infinity) {
  const out = [];
  let last = null;
  const hi = endMs == null ? null : uuidv7Floor(endMs);
  for (; ; ) {
    const where = [last ? ["id", ">", last] : ["id", ">=", uuidv7Floor(fromMs)]];
    if (hi) where.push(["id", "<", hi]);
    const rows = await db.select(T.movements, { where, order: [["id", "asc"]], limit: 1e3 });
    out.push(...rows.map(mvFromRow));
    if (rows.length < 1e3 || out.length >= maxRows) break;
    last = String(rows[rows.length - 1].id);
  }
  return out;
}
function dropCancelledPairs(list2) {
  const ids = new Set(list2.map((m) => m.id));
  const gone = /* @__PURE__ */ new Set();
  for (const m of list2) if (m.cancels && ids.has(m.cancels)) {
    gone.add(m.cancels);
    gone.add(m.id);
  }
  return gone.size ? list2.filter((m) => !gone.has(m.id)) : list2;
}
var sourceOf = (m) => isSource(m.source) ? m.source : "shop";
var rkeyOf = (m) => m.kind === "return" ? m.return_of : ["sale", "writeoff", "receipt"].includes(m.kind) && !m.cancels ? m.op_id : null;
function kindName(m) {
  const k = KIND_RU[m.kind] || m.kind;
  return m.cancels ? "\u041E\u0442\u043C\u0435\u043D\u0430: " + k.toLowerCase() : k;
}
function moveRow(m, r) {
  const own = ownerOf(m.record_id);
  const [labelName, ...cat] = String(r?.label || "").split(",");
  const money = MONEY_KINDS.includes(m.kind);
  return {
    id: m.id,
    date: m.created_at,
    record_id: m.record_id,
    owner: own,
    owner_name: OWNERS[own],
    artist: r?.artist || "",
    album: r?.album || "",
    label: labelName.trim(),
    catno: cat.join(",").trim(),
    year: r?.year || null,
    condition: r?.condition || "",
    discogs_id: r?.discogs_id || null,
    kind: m.kind,
    kind_name: kindName(m),
    delta: m.delta,
    balance: m.qty_after,
    price: m.price ?? null,
    sum: money ? -m.delta * (m.price || 0) : null,
    // у возврата сумма отрицательная
    source: money ? sourceOf(m) : null,
    source_name: money ? SOURCES[sourceOf(m)] : "",
    rkey: rkeyOf(m),
    op_id: m.op_id,
    cancels: m.cancels,
    user: m.user_name || m.user_login || "",
    note: m.note || ""
  };
}
function period(ctx, q) {
  const from = String(q.from ?? ""), to = String(q.to ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) throw bad("\u041D\u0435\u0432\u0435\u0440\u043D\u0430\u044F \u0434\u0430\u0442\u0430, \u043D\u0443\u0436\u0435\u043D \u0444\u043E\u0440\u043C\u0430\u0442 \u0413\u0413\u0413\u0413-\u041C\u041C-\u0414\u0414");
  if (!parseDay(from) || !parseDay(to)) throw bad("\u0422\u0430\u043A\u043E\u0439 \u0434\u0430\u0442\u044B \u043D\u0435\u0442");
  if (to < from) throw bad("\u041A\u043E\u043D\u0435\u0446 \u043F\u0435\u0440\u0438\u043E\u0434\u0430 \u0440\u0430\u043D\u044C\u0448\u0435 \u043D\u0430\u0447\u0430\u043B\u0430");
  const fromMs = dayStartMs(from, ctx.cfg.tz);
  const endMs = dayStartMs(addDays(to, 1), ctx.cfg.tz);
  if (endMs - fromMs > 400 * DAY) throw bad("\u041F\u0435\u0440\u0438\u043E\u0434 \u043D\u0435 \u0431\u043E\u043B\u044C\u0448\u0435 \u0433\u043E\u0434\u0430");
  const owner = isOwner(q.owner) ? q.owner : "";
  return { from, to, fromMs, endMs, owner };
}
function group(items, key, val) {
  const g = /* @__PURE__ */ new Map();
  for (const it of items) {
    const k = key(it), v = val(it);
    const x3 = g.get(k) || { key: k, count: 0, sum: 0 };
    x3.count += v.count;
    x3.sum += v.sum;
    g.set(k, x3);
  }
  return [...g.values()];
}
async function salesReport(ctx, q) {
  const p = period(ctx, q);
  const all = await movementsBetween(ctx.db, p.fromMs, p.endMs);
  const ms = dropCancelledPairs(all.filter((m) => MONEY_KINDS.includes(m.kind) && (!p.owner || ownerOf(m.record_id) === p.owner)));
  const recs = await getRecs(ctx.db, [...new Set(ms.map((m) => m.record_id))]);
  const items = ms.map((m) => {
    const row = moveRow(m, recs.get(m.record_id));
    const count = -m.delta;
    return { ...row, count, cost: m.cost, profit: m.cost != null && row.sum != null ? row.sum - count * m.cost : null };
  });
  const withCost = items.filter((x3) => x3.profit != null);
  const val = (x3) => ({ count: x3.count, sum: x3.sum || 0 });
  const rets = items.filter((x3) => x3.kind === "return");
  return {
    from: p.from,
    to: p.to,
    owner: p.owner,
    items,
    total: {
      count: items.reduce((a, x3) => a + x3.count, 0),
      sum: items.reduce((a, x3) => a + (x3.sum || 0), 0),
      receipts: new Set(items.filter((x3) => x3.kind === "sale" && !x3.cancels).map((x3) => x3.op_id)).size,
      returns: { count: rets.reduce((a, x3) => a - x3.count, 0), sum: rets.reduce((a, x3) => a - (x3.sum || 0), 0) },
      /** выручка и прибыль по строкам с известной закупкой; no_cost — штук без закупки */
      cost: withCost.reduce((a, x3) => a + x3.count * (x3.cost || 0), 0),
      profit: withCost.reduce((a, x3) => a + (x3.profit || 0), 0),
      profit_sum: withCost.reduce((a, x3) => a + (x3.sum || 0), 0),
      no_cost: items.filter((x3) => x3.profit == null).reduce((a, x3) => a + x3.count, 0)
    },
    bySource: Object.keys(SOURCES).map((k) => {
      const g = group(items, (x3) => String(x3.source), val).find((x3) => x3.key === k) || { count: 0, sum: 0 };
      return { source: k, name: SOURCES[k], count: g.count, sum: g.sum };
    }),
    byOwner: Object.keys(OWNERS).filter((k) => !p.owner || k === p.owner).map((k) => {
      const g = group(items, (x3) => x3.owner, val).find((x3) => x3.key === k) || { count: 0, sum: 0 };
      return { owner: k, name: OWNERS[k], count: g.count, sum: g.sum };
    }),
    byUser: group(items, (x3) => x3.user || "\u2014", val).map((g) => ({ user: g.key, count: g.count, sum: g.sum })).sort((a, b) => b.sum - a.sum),
    byDay: group(items, (x3) => localDay(x3.date, ctx.cfg.tz), val).map((g) => ({ day: g.key, count: g.count, sum: g.sum })).sort((a, b) => a.day.localeCompare(b.day))
  };
}
async function movesReport(ctx, q) {
  const p = period(ctx, q);
  const [recsList, after] = await Promise.all([allRecs(ctx.db, { untracked: true }), movementsBetween(ctx.db, p.fromMs, null)]);
  const recs = new Map(recsList.map((r) => [r.id, r]));
  const hi = uuidv7Floor(p.endMs);
  const inPeriodAll = after.filter((m) => m.id < hi && (!p.owner || ownerOf(m.record_id) === p.owner));
  const items = dropCancelledPairs(inPeriodAll).map((m) => moveRow(m, recs.get(m.record_id)));
  const later = /* @__PURE__ */ new Map();
  for (const m of after) if (m.id >= hi) later.set(m.record_id, (later.get(m.record_id) || 0) + m.delta);
  const turn = /* @__PURE__ */ new Map();
  for (const r of recsList) {
    if (p.owner && ownerOf(r.id) !== p.owner) continue;
    const endQty = (r.qty || 0) - (later.get(r.id) || 0);
    turn.set(r.id, {
      id: r.id,
      owner: ownerOf(r.id),
      owner_name: OWNERS[ownerOf(r.id)],
      artist: r.artist || "",
      album: r.album || "",
      label: r.label || "",
      year: r.year || null,
      start: endQty,
      receipt: 0,
      sold: 0,
      revenue: 0,
      writeoff: 0,
      adjust: 0,
      end: endQty
    });
  }
  for (const m of inPeriodAll) {
    const t2 = turn.get(m.record_id);
    if (!t2) continue;
    t2.start -= m.delta;
    if (m.kind === "receipt" || m.kind === "import") t2.receipt += m.delta;
    else if (m.kind === "sale" || m.kind === "return") {
      t2.sold += -m.delta;
      t2.revenue += -m.delta * (m.price || 0);
    } else if (m.kind === "writeoff") t2.writeoff += -m.delta;
    else t2.adjust += m.delta;
  }
  const turnover = [...turn.values()].filter((t2) => t2.start || t2.end || t2.receipt || t2.sold || t2.writeoff || t2.adjust).sort((a, b) => a.id.localeCompare(b.id));
  const sumBy = (k, list2 = turnover) => list2.reduce((a, t2) => a + t2[k], 0);
  const kinds = ["receipt", "import", "sale", "return", "writeoff", "adjust", "stocktake", "transfer"].map((k) => {
    const ms = items.filter((x3) => x3.kind === k);
    return { kind: k, name: KIND_RU[k], ops: ms.length, copies: ms.reduce((a, x3) => a + Math.abs(x3.delta), 0), net: ms.reduce((a, x3) => a + x3.delta, 0) };
  }).filter((k) => k.ops);
  return {
    from: p.from,
    to: p.to,
    owner: p.owner,
    items,
    kinds,
    turnover,
    totals: { start: sumBy("start"), receipt: sumBy("receipt"), sold: sumBy("sold"), revenue: sumBy("revenue"), writeoff: sumBy("writeoff"), adjust: sumBy("adjust"), end: sumBy("end") },
    byOwner: Object.keys(OWNERS).filter((k) => !p.owner || k === p.owner).map((k) => {
      const ts = turnover.filter((t2) => t2.owner === k);
      return {
        owner: k,
        name: OWNERS[k],
        start: sumBy("start", ts),
        receipt: sumBy("receipt", ts),
        sold: sumBy("sold", ts),
        revenue: sumBy("revenue", ts),
        writeoff: sumBy("writeoff", ts),
        adjust: sumBy("adjust", ts),
        end: sumBy("end", ts)
      };
    })
  };
}
function filterMoveItems(items, kind) {
  if (!kind) return items;
  return items.filter((x3) => kind === "adjust" ? ["adjust", "stocktake"].includes(x3.kind) : kind === "receipt" ? ["receipt", "import"].includes(x3.kind) : kind === "sale" ? MONEY_KINDS.includes(x3.kind) : x3.kind === kind);
}
async function journal(ctx, q) {
  const days = Math.min(Math.max(1, Number(q.days) || 30), 3650);
  const kind = String(q.kind || "");
  const since = uuidv7Floor(ctx.clock() - days * DAY);
  const out = [];
  let last = null;
  for (let page = 0; page < 20 && out.length < 500; page++) {
    const where = [["id", ">=", since]];
    if (last) where.push(["id", "<", last]);
    const rows = (await ctx.db.select(T.movements, { where, order: [["id", "desc"]], limit: 500 })).map(mvFromRow);
    out.push(...rows.filter((m) => !kind || m.kind === kind));
    if (rows.length < 500) break;
    last = rows[rows.length - 1].id;
  }
  const list2 = out.slice(0, 500);
  const cancelled = new Set(list2.filter((m) => m.cancels).map((m) => m.cancels));
  const recs = await getRecs(ctx.db, [...new Set(list2.map((m) => m.record_id))]);
  return list2.map((m) => {
    const r = recs.get(m.record_id);
    const money = MONEY_KINDS.includes(m.kind);
    return {
      ...m,
      artist: r?.artist ?? "",
      album: r?.album ?? "",
      kind_name: kindName(m),
      cancelled: cancelled.has(m.id),
      user: m.user_login,
      user_name: m.user_name,
      ...money ? { source: sourceOf(m), source_name: SOURCES[sourceOf(m)] } : {},
      rkey: rkeyOf(m)
    };
  });
}

// src/server/domain/catalog.ts
async function listRecords(ctx, q) {
  const r = searchCatalog((await allRecs(ctx.db)).map(summary), q);
  return r;
}
var SYNC_OVERLAP_MS = 12e4;
var CATALOG_EPOCH = "catalog_epoch";
async function catalogSync(ctx, sinceRaw, epochRaw, boxesRaw) {
  const now = ctx.clock();
  const meta = await ctx.db.getMany(T.meta, [CATALOG_EPOCH, BOXES_VER, "orders"]);
  const ordersVer = String(meta.find((m) => m.k === "orders")?.v || "0");
  const epoch = String(meta.find((m) => m.k === CATALOG_EPOCH)?.s || "");
  const boxesVer = String(meta.find((m) => m.k === BOXES_VER)?.v || "0");
  const boxes = String(boxesRaw ?? "") === boxesVer ? void 0 : await boxNames(ctx.db);
  const since = Number(sinceRaw) || 0;
  if (since <= 0 || epoch && String(epochRaw ?? "") !== epoch) return { now, epoch, boxesVer, ordersVer, boxes, full: true, records: (await allRecs(ctx.db)).map(summary) };
  const rows = await ctx.db.select(T.records, { index: "by_updated", where: [["updated_ms", ">=", since - SYNC_OVERLAP_MS]] });
  return { now, epoch, boxesVer, ordersVer, boxes, full: false, records: rows.map(fromRow).filter((r) => !isUntracked(r.id)).map(summary) };
}
async function getDiscogsData(r, releaseId) {
  if (!releaseId) return null;
  const row = await r.get(T.discogs, { id: releaseId });
  if (!row) return null;
  try {
    return JSON.parse(String(row.data));
  } catch {
    return null;
  }
}
async function recordMovements(r, id, limit = 100) {
  const rows = await r.select(T.movements, { index: "by_record", where: [["record_id", "=", id]] });
  return rows.map(mvFromRow).sort((a, b) => a.id < b.id ? 1 : a.id > b.id ? -1 : 0).slice(0, limit);
}
async function getCard(ctx, rawId) {
  const rec = await mustRec(ctx.db, rawId);
  const [all, d] = await Promise.all([recordMovements(ctx.db, rec.id, 1e5), getDiscogsData(ctx.db, rec.discogs_id)]);
  const cancelled = new Set(all.filter((m) => m.cancels).map((m) => m.cancels));
  return {
    ...summary(rec),
    discogs: d,
    movements: all.slice(0, 100).map((m) => ({ ...m, cancelled: cancelled.has(m.id) }))
  };
}
async function lookup(ctx, raw) {
  const code = normCode(raw);
  let r = code ? await getRec(ctx.db, code) : null;
  if (!r && looksLikeBarcode(raw)) {
    const m = await byBarcode(ctx.db, raw);
    if (m.length === 1) r = m[0];
  }
  if (!r) return null;
  return summary(r);
}
async function scanCode(ctx, raw, opts = {}) {
  const code = normCode(raw);
  let r = code && !isUntracked(code) ? await getRec(ctx.db, code) : null;
  if (r?.archived && r.moved_to) {
    const to = await getRec(ctx.db, r.moved_to);
    if (to) return { kind: "record", record: summary(to), moved_from: r.id };
  }
  if (r) return { kind: "record", record: summary(r) };
  if (looksLikeBarcode(raw)) {
    const barcode = raw.replace(/\D/g, "");
    const local = await byBarcode(ctx.db, barcode);
    if (local.length === 1) return { kind: "record", record: summary(local[0]), by: "barcode" };
    if (local.length > 1) return { kind: "records", barcode, records: local.map(summary) };
    if (opts.discogs !== false && ctx.discogs.enabled()) return { kind: "discogs", barcode, candidates: await ctx.discogs.searchBarcode(barcode) };
    return { kind: "none", code: barcode, reason: opts.discogs === false ? "\u0428\u0442\u0440\u0438\u0445\u043A\u043E\u0434\u0430 \u043D\u0435\u0442 \u0432 \u0431\u0430\u0437\u0435" : "\u0428\u0442\u0440\u0438\u0445\u043A\u043E\u0434\u0430 \u043D\u0435\u0442 \u0432 \u0431\u0430\u0437\u0435, \u0430 Discogs \u043D\u0435 \u043F\u043E\u0434\u043A\u043B\u044E\u0447\u0451\u043D" };
  }
  return { kind: "none", code, reason: `\u041A\u043E\u0434 ${code} \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D` };
}
async function stats(ctx, withCatalog = true) {
  const sales = await salesStats(ctx);
  if (!withCatalog) return { sales };
  return { ...catalogStats((await allRecs(ctx.db)).map(summary)), sales };
}
async function discogsQueue(ctx, skip) {
  const q = nextUnlinked((await allRecs(ctx.db)).map(summary), skip);
  return { left: q.left, next: q.next };
}
function cleanQty(v, def, min) {
  if (v == null || v === "") return def;
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < min || n > 1e4) throw bad(`\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E \u2014 \u0446\u0435\u043B\u043E\u0435 \u0447\u0438\u0441\u043B\u043E \u043E\u0442 ${min} \u0434\u043E 10000`);
  return n;
}
async function createRecord(ctx, user, opId2, body) {
  const f = cleanFields(body);
  const rel = body.releaseId != null && body.releaseId !== "" ? await ctx.discogs.release(Number(body.releaseId)) : null;
  if (!f.artist && !rel?.artists) throw bad("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0438\u0441\u043F\u043E\u043B\u043D\u0438\u0442\u0435\u043B\u044F");
  if (!f.album && !rel?.title) throw bad("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0430\u043B\u044C\u0431\u043E\u043C");
  if (f.price == null) throw bad("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0446\u0435\u043D\u0443");
  if (!isFullCondition(f.condition)) throw bad("\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0441\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u0438 \u043A\u043E\u043D\u0432\u0435\u0440\u0442\u0430");
  const qty = cleanQty(body.qty, 1, 0);
  const manual = body.id != null && body.id !== "" ? checkManualCode(body.id) : null;
  const series = manual ? seriesOf(manual.slice(0, 2)) : seriesOf(body.series);
  const { result } = await runOp(ctx, user, opId2, "record.create", { ...body, qty, id: manual, series, releaseId: rel?.id ?? null }, async (t2) => {
    let id, n, cur;
    if (manual) {
      if (await t2.tx.get(T.records, { id: manual })) throw conflict(`\u041A\u043E\u0434 ${manual} \u0443\u0436\u0435 \u0437\u0430\u043D\u044F\u0442`);
      id = manual;
      n = codeNumber(manual) || 0;
      cur = await seriesCounter(t2.tx, series);
    } else ({ id, n, cur } = await nextCode(t2.tx, series));
    let rec = { ...emptyRec(id, t2.now), ...f };
    if (rel) {
      const fromRel = {
        artist: rel.artists || "\u2014",
        album: rel.title || "",
        year: rel.year || null,
        genre: rel.genres.join(", "),
        style: rel.styles.join(", "),
        country: rel.country || ""
      };
      for (const [k, v] of Object.entries(fromRel)) {
        const have = rec[k];
        if (have === "" || have == null) rec[k] = v;
      }
      rec = {
        ...rec,
        discogs_id: rel.id,
        cover: rel.image || null,
        thumb: rel.thumb || rel.image || null,
        label: labelOf(rel),
        media: rec.media || mediaOf(rel.formats),
        barcodes: rel.barcodes.reduce((acc, b) => withBarcode(acc, b), f.barcodes || [])
      };
      saveRelease(t2, rel);
    }
    finishCreate(t2, rec, qty, rel ? "\u041D\u043E\u0432\u0430\u044F \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430 (Discogs)" : "\u041D\u043E\u0432\u0430\u044F \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430");
    bumpSeries(t2.tx, series, n, cur);
    return summary(rec);
  });
  return result;
}
function finishCreate(t2, rec, qty, note) {
  if (qty > 0) {
    const recs = /* @__PURE__ */ new Map([[rec.id, rec]]);
    const { opLines } = applyMoves(t2, recs, [{ recordId: rec.id, kind: "receipt", delta: qty, note }], { prev: /* @__PURE__ */ new Map([[rec.id, null]]) });
    t2.op = { kind: "receipt", receipt: true, lines: opLines, note };
  }
  writeRec(t2.tx, rec, null, t2.now);
}
async function updateRecord(ctx, user, opId2, rawId, body) {
  const id = normCode(rawId);
  const f = cleanFields(body);
  if ("artist" in f && !f.artist) throw bad("\u0418\u0441\u043F\u043E\u043B\u043D\u0438\u0442\u0435\u043B\u044C \u043D\u0435 \u043C\u043E\u0436\u0435\u0442 \u0431\u044B\u0442\u044C \u043F\u0443\u0441\u0442\u044B\u043C");
  const { result } = await runOp(ctx, user, opId2, "record.update", { id, ...f }, async (t2) => {
    const prev = await mustRec(t2.tx, id);
    if (!Object.keys(f).length) return summary(prev);
    const rec = { ...prev, ...f };
    writeRec(t2.tx, rec, prev, t2.now);
    return summary(rec);
  });
  return result;
}
async function archiveRecord(ctx, user, opId2, rawId, on) {
  const id = normCode(rawId);
  const { result } = await runOp(ctx, user, opId2, "record.archive", { id, on }, async (t2) => {
    const prev = await mustRec(t2.tx, id);
    if (on && prev.qty > 0) throw bad(`\u0412 \u043D\u0430\u043B\u0438\u0447\u0438\u0438 ${prev.qty} \u0448\u0442. \u0412 \u0430\u0440\u0445\u0438\u0432 \u043C\u043E\u0436\u043D\u043E \u0443\u0431\u0440\u0430\u0442\u044C \u0442\u043E\u043B\u044C\u043A\u043E \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0443 \u0431\u0435\u0437 \u043E\u0441\u0442\u0430\u0442\u043A\u0430: \u0441\u043D\u0430\u0447\u0430\u043B\u0430 \u043F\u0440\u043E\u0434\u0430\u0439\u0442\u0435 \u0438\u043B\u0438 \u0441\u043F\u0438\u0448\u0438\u0442\u0435.`);
    const rec = { ...prev };
    if (on) {
      rec.archived = true;
      rec.archived_at = t2.iso;
      rec.archived_by = user.name;
    } else {
      rec.archived = false;
      rec.archived_at = null;
      rec.archived_by = null;
    }
    writeRec(t2.tx, rec, prev, t2.now);
    return summary(rec);
  });
  return result;
}
function saveRelease(t2, rel) {
  t2.tx.upsert(T.discogs, { id: rel.id, data: JSON.stringify(rel), fetched_at: rel.fetched_at });
  savePop(t2.tx, rel, t2.now);
}
async function linkDiscogs(ctx, user, opId2, rawId, releaseId, barcode) {
  const id = normCode(rawId);
  await mustRec(ctx.db, id);
  const rel = await ctx.discogs.release(Number(releaseId));
  const { result } = await runOp(ctx, user, opId2, "discogs.link", { id, releaseId: rel.id, barcode: barcode ?? null }, async (t2) => {
    const prev = await mustRec(t2.tx, id);
    const rec = {
      ...prev,
      discogs_id: rel.id,
      cover: rel.image || null,
      thumb: rel.thumb || rel.image || null,
      label: labelOf(rel),
      barcodes: withBarcode([.../* @__PURE__ */ new Set([...prev.barcodes || [], ...rel.barcodes])], barcode),
      // пустые поля дополняем данными Discogs, заполненные не трогаем; стиль всегда из Discogs
      year: prev.year || rel.year || null,
      country: prev.country || rel.country || "",
      media: prev.media || mediaOf(rel.formats),
      genre: prev.genre || rel.genres.join(", "),
      style: rel.styles.join(", ")
    };
    saveRelease(t2, rel);
    writeRec(t2.tx, rec, prev, t2.now);
    return summary(rec);
  });
  return result;
}
async function unlinkDiscogs(ctx, user, opId2, rawId) {
  const id = normCode(rawId);
  const { result } = await runOp(ctx, user, opId2, "discogs.unlink", { id }, async (t2) => {
    const prev = await mustRec(t2.tx, id);
    const rec = { ...prev, discogs_id: null, cover: null, thumb: null, label: "", style: "", barcodes: [] };
    writeRec(t2.tx, rec, prev, t2.now);
    return { ok: true, record: summary(rec) };
  });
  return result;
}
async function createFromDiscogs(ctx, user, opId2, body) {
  const f = cleanFields(body);
  if (f.price == null) throw bad("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0446\u0435\u043D\u0443");
  if (!isFullCondition(f.condition)) throw bad("\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0441\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u0438 \u043A\u043E\u043D\u0432\u0435\u0440\u0442\u0430");
  const rel = await ctx.discogs.release(Number(body.releaseId));
  const qty = cleanQty(body.qty, 1, 1);
  const series = seriesOf(body.series);
  const { result } = await runOp(ctx, user, opId2, "record.fromDiscogs", { ...body, releaseId: rel.id, qty, series }, async (t2) => {
    const { id, n, cur } = await nextCode(t2.tx, series);
    const rec = {
      ...emptyRec(id, t2.now),
      artist: rel.artists || "\u2014",
      album: rel.title || "",
      year: rel.year || null,
      genre: rel.genres.join(", "),
      style: rel.styles.join(", "),
      country: rel.country || "",
      media: mediaOf(rel.formats),
      ...f,
      discogs_id: rel.id,
      cover: rel.image || null,
      thumb: rel.thumb || rel.image || null,
      label: labelOf(rel),
      barcodes: withBarcode(rel.barcodes, body.barcode)
    };
    if (!rec.artist) rec.artist = rel.artists || "\u2014";
    if (!rec.media) rec.media = mediaOf(rel.formats);
    saveRelease(t2, rel);
    finishCreate(t2, rec, qty, "\u041D\u043E\u0432\u0430\u044F \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430 (Discogs)");
    bumpSeries(t2.tx, series, n, cur);
    return summary(rec);
  });
  return result;
}

// src/server/domain/sales.ts
init_schema();

// src/server/domain/certs.ts
init_schema();
import crypto4 from "node:crypto";

// src/server/domain/shop.ts
init_schema();

// src/server/domain/itunes.ts
function norm(s) {
  return String(s ?? "").toLowerCase().replace(/ё/g, "\u0435").replace(/\(.*?\)|\[.*?\]/g, " ").replace(/\b(remaster(ed)?|\d{4} remaster(ed)?|mono|stereo|version|edit|bonus track)\b/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}
function similar(a, b) {
  const x3 = norm(a), y = norm(b);
  if (!x3 || !y) return 0;
  if (x3 === y) return 1;
  if (x3.includes(y) || y.includes(x3)) return 0.9;
  const A = new Set(x3.split(" ")), B = new Set(y.split(" "));
  const common = [...A].filter((w) => B.has(w)).length;
  return common / Math.max(A.size, B.size);
}
function createItunes(o = {}) {
  const api = (o.api || "https://itunes.apple.com").replace(/\/+$/, "");
  const countries = o.countries?.length ? o.countries : ["RU", "US"];
  const f = o.fetch || fetch;
  const timeout = o.timeoutMs ?? 6e3;
  async function get(path5, params) {
    const res = await f(`${api}${path5}?${new URLSearchParams(params)}`, { signal: AbortSignal.timeout(timeout), headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`iTunes \u043E\u0442\u0432\u0435\u0442\u0438\u043B ${res.status}`);
    const data = await res.json();
    return data.results || [];
  }
  const toAlbum = (items) => {
    const col = items.find((x3) => x3.wrapperType === "collection");
    const songs = items.filter((x3) => x3.wrapperType === "track" && x3.kind === "song" && x3.previewUrl && /^https:\/\//.test(String(x3.previewUrl))).map((x3) => ({ title: String(x3.trackName || ""), n: Number(x3.trackNumber) || 0, disc: Number(x3.discNumber) || 1, ms: Number(x3.trackTimeMillis) || 0, preview: String(x3.previewUrl) })).sort((a, b) => a.disc - b.disc || a.n - b.n);
    if (!col || !songs.length) return null;
    return { id: Number(col.collectionId), name: String(col.collectionName || ""), artist: String(col.artistName || ""), url: String(col.collectionViewUrl || ""), songs };
  };
  return {
    async byUpc(upc) {
      const d = String(upc).replace(/\D/g, "");
      if (d.length < 8) return null;
      for (const country of countries) {
        for (const v of [...new Set([d, d.replace(/^0+/, ""), d.length === 12 ? "0" + d : ""].filter(Boolean))]) {
          const a = toAlbum(await get("/lookup", { upc: v, entity: "song", country, limit: "200" }));
          if (a) return a;
        }
      }
      return null;
    },
    async byName(artist, album) {
      if (!artist && !album) return null;
      for (const country of countries) {
        const found = await get("/search", { term: `${artist} ${album}`.trim(), entity: "album", country, limit: "15" });
        const best = found.map((x3) => ({ x: x3, s: similar(x3.collectionName, album) + (artist ? similar(x3.artistName, artist) : 1) })).filter((c) => c.s >= 1.5 && similar(c.x.artistName, artist || c.x.artistName) >= 0.6).sort((a2, b) => b.s - a2.s)[0];
        if (!best) continue;
        const a = toAlbum(await get("/lookup", { id: String(best.x.collectionId), entity: "song", country, limit: "200" }));
        if (a) return a;
      }
      return null;
    }
  };
}
var msToDur = (ms) => {
  const s = Math.round(ms / 1e3);
  return ms ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : "";
};
function matchTracks(tracklist, album) {
  if (!tracklist.length) return (album?.songs || []).map((s, i) => ({ pos: String(i + 1), title: s.title, dur: msToDur(s.ms), preview: s.preview }));
  const used = /* @__PURE__ */ new Set();
  return tracklist.map((t2) => {
    let best = -1, score = 0;
    (album?.songs || []).forEach((s, i) => {
      if (used.has(i)) return;
      const sc = similar(t2.title, s.title);
      if (sc > score) {
        score = sc;
        best = i;
      }
    });
    const hit = best >= 0 && score >= 0.75 ? album.songs[best] : null;
    if (hit) used.add(best);
    return { pos: t2.pos, title: t2.title, dur: t2.dur || (hit ? msToDur(hit.ms) : ""), preview: hit ? hit.preview : null };
  });
}

// src/server/domain/reserves.ts
init_schema();
var parseHolds = (s) => {
  try {
    const v = JSON.parse(String(s || "[]"));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};
var heldQty = (list2, now, except) => list2.reduce((a, h) => a + (h.until > now && h.order !== except ? h.qty : 0), 0);
async function reservedMap(db, now) {
  const out = /* @__PURE__ */ new Map();
  for (const row of await db.scanAll(T.reserves)) {
    const list2 = parseHolds(row.holds).filter((h) => h.until > now);
    const qty = heldQty(list2, now);
    if (qty > 0) out.set(String(row.record_id), { qty, orders: list2.map((h) => h.order) });
  }
  return out;
}
async function readHolds(r, ids) {
  const rows = ids.length ? await r.getMany(T.reserves, ids) : [];
  const m = new Map(ids.map((id) => [id, []]));
  for (const row of rows) m.set(String(row.record_id), parseHolds(row.holds));
  return m;
}
function writeHolds(tx, id, list2, now) {
  const live2 = list2.filter((h) => h.until > now && h.qty > 0);
  if (!live2.length) tx.delete(T.reserves, { record_id: id });
  else tx.upsert(T.reserves, { record_id: id, holds: JSON.stringify(live2), updated_ms: now });
}

// src/server/domain/photos.ts
import crypto3 from "node:crypto";
var MAX_PHOTOS = 3;
var PHOTO_PREFIX = "photos/";
var MAX_FULL = 600 * 1024;
var MAX_THUMB = 100 * 1024;
var photoUrl = (name2, thumb = false) => `/photo/${name2}${thumb ? "-t" : ""}.jpg`;
var photoKey = (file) => /^[A-Z0-9]{3,12}-[a-f0-9]{10}(-t)?\.jpg$/.test(file) ? PHOTO_PREFIX + file : null;
function jpeg(v, max, what2) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(v ?? ""));
  if (!m) throw bad(`${what2}: \u043D\u0443\u0436\u0435\u043D \u0441\u043D\u0438\u043C\u043E\u043A JPEG`);
  const buf = Buffer.from(m[1], "base64");
  if (buf.length < 200 || buf[0] !== 255 || buf[1] !== 216) throw bad(`${what2}: \u0444\u0430\u0439\u043B \u043D\u0435 \u043F\u043E\u0445\u043E\u0436 \u043D\u0430 JPEG`);
  if (buf.length > max) throw bad(`${what2}: \u0444\u0430\u0439\u043B \u0441\u043B\u0438\u0448\u043A\u043E\u043C \u0431\u043E\u043B\u044C\u0448\u043E\u0439`);
  return new Uint8Array(buf);
}
var staff = (u) => {
  if (u.role === "cashier") throw forbidden("\u0424\u043E\u0442\u043E \u0434\u043E\u0431\u0430\u0432\u043B\u044F\u0435\u0442 \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A \u0438\u043B\u0438 \u0432\u043B\u0430\u0434\u0435\u043B\u0435\u0446");
};
async function addPhoto(ctx, user, opId2, rawId, body) {
  staff(user);
  if (!ctx.storage) throw bad("\u0425\u0440\u0430\u043D\u0438\u043B\u0438\u0449\u0435 \u0434\u043B\u044F \u0444\u043E\u0442\u043E \u043D\u0435 \u043F\u043E\u0434\u043A\u043B\u044E\u0447\u0435\u043D\u043E (\u043D\u0435\u0442 \u0431\u0430\u043A\u0435\u0442\u0430 Object Storage)");
  const id = normCode(rawId);
  const full = jpeg(body.full, MAX_FULL, "\u0424\u043E\u0442\u043E"), thumb = jpeg(body.thumb, MAX_THUMB, "\u041C\u0438\u043D\u0438\u0430\u0442\u044E\u0440\u0430");
  const cur = id ? await getRec(ctx.db, id) : null;
  if (!cur) throw notFound("\u041F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
  if (cur.photos.length >= MAX_PHOTOS) throw bad(`\u0423 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u0443\u0436\u0435 ${MAX_PHOTOS} \u0444\u043E\u0442\u043E \u2014 \u0441\u043D\u0430\u0447\u0430\u043B\u0430 \u0443\u0434\u0430\u043B\u0438\u0442\u0435 \u043B\u0438\u0448\u043D\u0435\u0435`);
  const name2 = `${cur.id}-${crypto3.createHash("sha1").update(full).digest("hex").slice(0, 10)}`;
  const st = ctx.storage();
  await st.put(`${PHOTO_PREFIX}${name2}.jpg`, full, "image/jpeg");
  await st.put(`${PHOTO_PREFIX}${name2}-t.jpg`, thumb, "image/jpeg");
  const { result } = await runOp(ctx, user, opId2, "record.photo.add", { id: cur.id, name: name2 }, async (t2) => {
    const r = await getRec(t2.tx, cur.id);
    if (!r) throw notFound("\u041F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
    if (!r.photos.includes(name2)) {
      if (r.photos.length >= MAX_PHOTOS) throw bad(`\u0423 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u0443\u0436\u0435 ${MAX_PHOTOS} \u0444\u043E\u0442\u043E`);
      const before = { ...r, barcodes: [...r.barcodes] };
      r.photos = [...r.photos, name2];
      writeRec(t2.tx, r, before, t2.now);
    }
    return summary(r);
  });
  resetShopCache();
  return result;
}
async function removePhoto(ctx, user, opId2, rawId, name2) {
  staff(user);
  const id = normCode(rawId);
  const { result } = await runOp(ctx, user, opId2, "record.photo.del", { id, name: name2 }, async (t2) => {
    const r = id ? await getRec(t2.tx, id) : null;
    if (!r) throw notFound("\u041F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
    if (r.photos.includes(name2)) {
      const before = { ...r, barcodes: [...r.barcodes] };
      r.photos = r.photos.filter((x3) => x3 !== name2);
      writeRec(t2.tx, r, before, t2.now);
    }
    return summary(r);
  });
  if (ctx.storage && photoKey(name2 + ".jpg")) {
    const st = ctx.storage();
    for (const k of [`${PHOTO_PREFIX}${name2}.jpg`, `${PHOTO_PREFIX}${name2}-t.jpg`]) await st.del(k).catch((e) => ctx.log("\u0424\u043E\u0442\u043E \u043D\u0435 \u0443\u0434\u0430\u043B\u0438\u043B\u043E\u0441\u044C \u0438\u0437 \u0445\u0440\u0430\u043D\u0438\u043B\u0438\u0449\u0430: " + String(e?.message || e)));
  }
  resetShopCache();
  return result;
}
async function readPhoto(ctx, file) {
  const key = photoKey(file);
  if (!key || !ctx.storage) return null;
  try {
    return await ctx.storage().get(key);
  } catch {
    return null;
  }
}

// src/server/domain/shop.ts
var MAX_REVIEWS = 20;
var EMPTY = {
  telegram: "",
  whatsapp: "",
  phone: "",
  address: "",
  hours: "",
  about: "",
  url: "",
  policy: "",
  api: "",
  metrika: "",
  ya_verify: "",
  g_verify: "",
  gtag: "",
  on: noFeatures(),
  pay_kn: "",
  pay_sd: "",
  courier_price: 300,
  free_from: 3,
  pickup_discount: 10,
  email_from: "",
  email_reply: "",
  pins: "",
  cert_min: 2e3,
  cert_step: 500,
  cert_days: 365,
  skupka_text: "",
  others_min: OTHERS_MIN,
  others_list: "",
  avito_category: "\u041A\u043E\u043B\u043B\u0435\u043A\u0446\u0438\u043E\u043D\u0438\u0440\u043E\u0432\u0430\u043D\u0438\u0435",
  avito_type: "\u041F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438",
  gis_url: "",
  gis_rating: "",
  gis_count: 0,
  reviews: "[]",
  gis_widget: ""
};
var LIM = {
  telegram: 64,
  whatsapp: 20,
  phone: 40,
  address: 200,
  hours: 200,
  about: 1e3,
  url: 200,
  policy: 300,
  api: 200,
  metrika: 2e3,
  ya_verify: 300,
  g_verify: 300,
  gtag: 2e3,
  pay_kn: 500,
  pay_sd: 500,
  email_from: 120,
  email_reply: 120,
  pins: 400,
  skupka_text: 3e3,
  others_list: 500,
  avito_category: 80,
  avito_type: 80,
  gis_url: 300,
  gis_rating: 4,
  reviews: 3e4,
  gis_widget: 8e3
};
var NUM = {
  courier_price: [0, 1e5, "\u0426\u0435\u043D\u0430 \u043A\u0443\u0440\u044C\u0435\u0440\u0430"],
  free_from: [0, 100, "\u0411\u0435\u0441\u043F\u043B\u0430\u0442\u043D\u0430\u044F \u0434\u043E\u0441\u0442\u0430\u0432\u043A\u0430 \u043E\u0442"],
  pickup_discount: [0, 90, "\u0421\u043A\u0438\u0434\u043A\u0430 \u0437\u0430 \u0441\u0430\u043C\u043E\u0432\u044B\u0432\u043E\u0437"],
  cert_min: [100, 1e6, "\u041C\u0438\u043D\u0438\u043C\u0430\u043B\u044C\u043D\u044B\u0439 \u043D\u043E\u043C\u0438\u043D\u0430\u043B \u0441\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442\u0430"],
  cert_step: [50, 1e5, "\u0428\u0430\u0433 \u043D\u043E\u043C\u0438\u043D\u0430\u043B\u0430"],
  cert_days: [1, 3650, "\u0421\u0440\u043E\u043A \u0441\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442\u0430"],
  others_min: [0, 1e3, "\u041F\u043E\u0440\u043E\u0433 \u0436\u0430\u043D\u0440\u0430 \xABOthers\xBB"],
  gis_count: [0, 1e5, "\u0427\u0438\u0441\u043B\u043E \u043E\u0442\u0437\u044B\u0432\u043E\u0432 \u0432 2\u0413\u0418\u0421"]
};
function cleanMetrika(v) {
  const s = v.trim();
  if (!s) return "";
  const m = /^\d{5,12}$/.exec(s) ? s : (/\bym\(\s*(\d{5,12})/.exec(s) || /tag\.js\?id=(\d{5,12})/.exec(s) || /watch\/(\d{5,12})/.exec(s))?.[1];
  if (!m) throw bad("\u041C\u0435\u0442\u0440\u0438\u043A\u0430: \u0432\u043F\u0438\u0448\u0438\u0442\u0435 \u043D\u043E\u043C\u0435\u0440 \u0441\u0447\u0451\u0442\u0447\u0438\u043A\u0430 \u2014 \u0442\u043E\u043B\u044C\u043A\u043E \u0446\u0438\u0444\u0440\u044B, \u043D\u0430\u043F\u0440\u0438\u043C\u0435\u0440 98765432");
  return m;
}
function cleanGoogleTag(v) {
  const s = v.trim();
  if (!s) return "";
  const id = /\b(GTM-[A-Z0-9]{4,12})\b/i.exec(s)?.[1] || /\b(G-[A-Z0-9]{4,15})\b/i.exec(s)?.[1];
  if (!id) throw bad("Google: \u0432\u0441\u0442\u0430\u0432\u044C\u0442\u0435 \u043D\u043E\u043C\u0435\u0440 GTM-\u2026 (Tag Manager) \u0438\u043B\u0438 G-\u2026 (Analytics) \u043B\u0438\u0431\u043E \u0432\u0435\u0441\u044C \u043A\u043E\u0434 Google");
  return id.toUpperCase();
}
function cleanYandexVerify(v) {
  const s = v.trim();
  if (!s) return "";
  const code = (/Verification:\s*([A-Za-z0-9]+)/i.exec(s) || /yandex_([A-Za-z0-9]+)\.html/i.exec(s) || /content\s*=\s*["']([^"']+)["']/i.exec(s))?.[1] ?? s;
  if (!/^[A-Za-z0-9_-]{6,100}$/.test(code)) throw bad("\u042F\u043D\u0434\u0435\u043A\u0441 \u0412\u0435\u0431\u043C\u0430\u0441\u0442\u0435\u0440: \u0432\u0441\u0442\u0430\u0432\u044C\u0442\u0435 \u043A\u043E\u0434, \u0442\u0435\u0433 <meta \u2026>, \u0438\u043C\u044F \u0444\u0430\u0439\u043B\u0430 yandex_\u2026.html \u0438\u043B\u0438 \u0435\u0433\u043E \u0441\u043E\u0434\u0435\u0440\u0436\u0438\u043C\u043E\u0435");
  return code;
}
function cleanGoogleVerify(v) {
  const s = v.trim();
  if (!s) return "";
  const file = /\b(google[0-9a-f]{8,40}\.html)\b/i.exec(s)?.[1];
  if (file) return file.toLowerCase();
  const code = /content\s*=\s*["']([^"']+)["']/i.exec(s)?.[1] ?? s;
  if (!/^[A-Za-z0-9_-]{6,100}$/.test(code)) throw bad("Google Search Console: \u0432\u0441\u0442\u0430\u0432\u044C\u0442\u0435 \u0442\u0435\u0433 <meta \u2026>, \u043A\u043E\u0434 \u0438\u043B\u0438 \u0438\u043C\u044F \u0444\u0430\u0439\u043B\u0430 google\u2026.html");
  return code;
}
function cleanGisUrl(v) {
  const s = v.trim();
  if (!s) return "";
  let u;
  try {
    u = new URL(s);
  } catch {
    throw bad("2\u0413\u0418\u0421: \u0432\u0441\u0442\u0430\u0432\u044C\u0442\u0435 \u0441\u0441\u044B\u043B\u043A\u0443 \u043D\u0430 \u043A\u0430\u0440\u0442\u043E\u0447\u043A\u0443 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0430, \u043D\u0430\u043F\u0440\u0438\u043C\u0435\u0440 https://2gis.ru/tomsk/firm/70000001234567890");
  }
  if (u.protocol !== "https:" || !/(^|\.)2gis\.(ru|com)$/.test(u.hostname)) throw bad("2\u0413\u0418\u0421: \u0441\u0441\u044B\u043B\u043A\u0430 \u0434\u043E\u043B\u0436\u043D\u0430 \u0432\u0435\u0441\u0442\u0438 \u043D\u0430 2gis.ru");
  return (u.origin + u.pathname.replace(/\/tab\/.*$/, "")).replace(/\/+$/, "");
}
function cleanGisWidget(v) {
  const s = v.trim();
  if (!s) return "";
  const pick = (names) => {
    for (const n of names) {
      const m = new RegExp(n + `["']?\\s*[=:]\\s*["'](\\d{8,20})["']`).exec(s);
      if (m) return m[1];
    }
    return "";
  };
  let branch = pick(["__branchId__", "BRANCH_ID", "branchId"]), org = pick(["__orgId__", "ORG_ID", "orgId"]);
  if (!branch || !org) {
    const m = /^(\d{8,20})\s*[:\s,;]\s*(\d{8,20})$/.exec(s);
    if (m) {
      branch = m[1];
      org = m[2];
    }
  }
  if (!branch || !org) throw bad("\u0412\u0438\u0434\u0436\u0435\u0442 2\u0413\u0418\u0421: \u0432\u0441\u0442\u0430\u0432\u044C\u0442\u0435 \u043A\u043E\u0434 \u0438\u0437 \u043A\u043E\u043D\u0441\u0442\u0440\u0443\u043A\u0442\u043E\u0440\u0430 \u0432\u0438\u0434\u0436\u0435\u0442\u043E\u0432 2\u0413\u0418\u0421 \u0446\u0435\u043B\u0438\u043A\u043E\u043C \u2014 \u0432 \u043D\u0451\u043C \u0434\u043E\u043B\u0436\u043D\u044B \u0431\u044B\u0442\u044C \u043D\u043E\u043C\u0435\u0440\u0430 \u0444\u0438\u043B\u0438\u0430\u043B\u0430 \u0438 \u043E\u0440\u0433\u0430\u043D\u0438\u0437\u0430\u0446\u0438\u0438");
  return `${branch}:${org}`;
}
var gisWidget = (v) => {
  const m = /^(\d{8,20}):(\d{8,20})$/.exec(v || "");
  return m ? { branch: m[1], org: m[2] } : null;
};
function cleanRating(v) {
  const s = v.trim().replace(",", ".");
  if (!s) return "";
  const n = Number(s);
  if (!Number.isFinite(n) || n < 1 || n > 5) throw bad("\u0420\u0435\u0439\u0442\u0438\u043D\u0433 2\u0413\u0418\u0421: \u0447\u0438\u0441\u043B\u043E \u043E\u0442 1 \u0434\u043E 5, \u043D\u0430\u043F\u0440\u0438\u043C\u0435\u0440 4,9");
  return (Math.round(n * 10) / 10).toFixed(1);
}
function cleanReviews(v) {
  let list2 = v;
  if (typeof v === "string") {
    try {
      list2 = v.trim() ? JSON.parse(v) : [];
    } catch {
      throw bad("\u041E\u0442\u0437\u044B\u0432\u044B: \u043D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u043F\u0440\u043E\u0447\u0438\u0442\u0430\u0442\u044C \u0441\u043F\u0438\u0441\u043E\u043A");
    }
  }
  if (!Array.isArray(list2)) return [];
  const clip = (x3, n) => String(x3 ?? "").replace(/[\u0000-\u0008\u000b-\u001f]/g, "").trim().slice(0, n);
  const out = [];
  for (const x3 of list2) {
    const text = clip(x3?.text, 1500), name2 = clip(x3?.name, 60);
    if (!text) continue;
    const rate = Math.round(Number(x3?.rate));
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(x3?.date || "")) ? String(x3.date) : "";
    out.push({ name: name2 || "\u041F\u043E\u043A\u0443\u043F\u0430\u0442\u0435\u043B\u044C", rate: rate >= 1 && rate <= 5 ? rate : 5, date, text });
  }
  if (out.length > MAX_REVIEWS) throw bad(`\u041E\u0442\u0437\u044B\u0432\u043E\u0432 \u2014 \u043D\u0435 \u0431\u043E\u043B\u044C\u0448\u0435 ${MAX_REVIEWS}`);
  return out;
}
var parseReviews = (s) => {
  try {
    return cleanReviews(s);
  } catch {
    return [];
  }
};
var gisReviewsUrl = (url) => /\/firm\/\d+$/.test(url) ? url + "/tab/reviews" : url;
function cleanPins(v) {
  const ids = [...new Set(v.split(/[\s,;]+/).map((x3) => normCode(x3)).filter((x3) => !!x3))];
  if (ids.length > MAX_PINS) throw bad(`\u0417\u0430\u043A\u0440\u0435\u043F\u043B\u0451\u043D\u043D\u044B\u0445 \u043A\u0430\u0440\u0442\u043E\u0447\u0435\u043A \u2014 \u043D\u0435 \u0431\u043E\u043B\u044C\u0448\u0435 ${MAX_PINS}`);
  return ids.join(" ");
}
var isEmail = (v) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/.test(v);
async function getSettings(ctx) {
  const row = await ctx.db.get(T.meta, { k: "shop" });
  try {
    const v = row?.s ? JSON.parse(String(row.s)) : {};
    return { ...EMPTY, ...v, on: { ...noFeatures(), ...v.on || {} } };
  } catch {
    return { ...EMPTY, on: noFeatures() };
  }
}
function cleanSettings(body, api) {
  const s = { ...EMPTY, on: noFeatures(), api };
  for (const k of Object.keys(LIM)) {
    if (k === "api") continue;
    const v = String(body[k] ?? "").trim();
    if (v.length > LIM[k]) throw bad("\u0421\u043B\u0438\u0448\u043A\u043E\u043C \u0434\u043B\u0438\u043D\u043D\u043E\u0435 \u0437\u043D\u0430\u0447\u0435\u043D\u0438\u0435");
    s[k] = v;
  }
  for (const k of Object.keys(NUM)) {
    const raw = String(body[k] ?? "").trim().replace(/\s/g, "");
    if (raw === "") continue;
    const n = Number(raw), [min, max, what2] = NUM[k];
    if (!Number.isInteger(n) || n < min || n > max) throw bad(`${what2}: \u0446\u0435\u043B\u043E\u0435 \u0447\u0438\u0441\u043B\u043E \u043E\u0442 ${min} \u0434\u043E ${max}`);
    s[k] = n;
  }
  const on = body.on && typeof body.on === "object" ? body.on : {};
  const yes = (v) => v === true || v === 1 || v === "1" || v === "on" || v === "true";
  for (const k of FEATURE_KEYS) s.on[k] = yes(on[k]) || yes(body["on_" + k]);
  s.telegram = s.telegram.replace(/^@/, "").replace(/^https?:\/\/t\.me\//i, "");
  if (s.telegram && !/^[A-Za-z0-9_]{4,32}$/.test(s.telegram)) throw bad("Telegram: \u043D\u0438\u043A \u043B\u0430\u0442\u0438\u043D\u0438\u0446\u0435\u0439, \u043D\u0430\u043F\u0440\u0438\u043C\u0435\u0440 kanavka_store");
  s.whatsapp = s.whatsapp.replace(/\D/g, "");
  if (s.whatsapp && (s.whatsapp.length < 10 || s.whatsapp.length > 15)) throw bad("WhatsApp: \u043D\u043E\u043C\u0435\u0440 \u0441 \u043A\u043E\u0434\u043E\u043C \u0441\u0442\u0440\u0430\u043D\u044B, \u043D\u0430\u043F\u0440\u0438\u043C\u0435\u0440 79001234567");
  if (s.url && !/^https:\/\/[^\s/]+/.test(s.url)) throw bad("\u0410\u0434\u0440\u0435\u0441 \u0432\u0438\u0442\u0440\u0438\u043D\u044B \u043D\u0430\u0447\u0438\u043D\u0430\u0435\u0442\u0441\u044F \u0441 https://");
  s.url = s.url.replace(/\/+$/, "");
  if (s.policy && !/^https:\/\/[^\s/]+/.test(s.policy)) throw bad("\u0421\u0441\u044B\u043B\u043A\u0430 \u043D\u0430 \u043F\u043E\u043B\u0438\u0442\u0438\u043A\u0443 \u043D\u0430\u0447\u0438\u043D\u0430\u0435\u0442\u0441\u044F \u0441 https://");
  s.metrika = cleanMetrika(s.metrika);
  s.ya_verify = cleanYandexVerify(s.ya_verify);
  s.g_verify = cleanGoogleVerify(s.g_verify);
  s.gtag = cleanGoogleTag(s.gtag);
  s.pins = cleanPins(s.pins);
  s.gis_url = cleanGisUrl(s.gis_url);
  s.gis_rating = cleanRating(s.gis_rating);
  s.gis_widget = cleanGisWidget(s.gis_widget);
  s.reviews = JSON.stringify(cleanReviews(String(body.reviews ?? "[]")));
  if (s.on.reviews && !parseReviews(s.reviews).length && !s.gis_url && !s.gis_widget) throw bad("\u041E\u0442\u0437\u044B\u0432\u044B \u0438\u0437 2\u0413\u0418\u0421: \u0434\u043E\u0431\u0430\u0432\u044C\u0442\u0435 \u043A\u043E\u0434 \u0432\u0438\u0434\u0436\u0435\u0442\u0430 2\u0413\u0418\u0421, \u0441\u0441\u044B\u043B\u043A\u0443 \u043D\u0430 \u043A\u0430\u0440\u0442\u043E\u0447\u043A\u0443 \u0438\u043B\u0438 \u0445\u043E\u0442\u044F \u0431\u044B \u043E\u0434\u0438\u043D \u043E\u0442\u0437\u044B\u0432");
  for (const [k, name2] of [["pay_kn", "\u041A\u0430\u043D\u0430\u0432\u043A\u0430"], ["pay_sd", "\u0421\u0442\u0435\u0440\u0435\u043E\u0434\u0435\u043B\u043E"]]) {
    if (s[k] && !/^https:\/\/[^\s]+$/.test(s[k])) throw bad(`\u0421\u0441\u044B\u043B\u043A\u0430 QR (${name2}) \u043D\u0430\u0447\u0438\u043D\u0430\u0435\u0442\u0441\u044F \u0441 https://`);
  }
  for (const k of ["email_from", "email_reply"]) if (s[k] && !isEmail(s[k])) throw bad("\u041F\u043E\u0447\u0442\u0430: \u0430\u0434\u0440\u0435\u0441 \u0432\u0438\u0434\u0430 zakaz@kanavka.store");
  if (s.cert_min % s.cert_step) throw bad("\u041C\u0438\u043D\u0438\u043C\u0430\u043B\u044C\u043D\u044B\u0439 \u043D\u043E\u043C\u0438\u043D\u0430\u043B \u0441\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442\u0430 \u0434\u043E\u043B\u0436\u0435\u043D \u0434\u0435\u043B\u0438\u0442\u044C\u0441\u044F \u043D\u0430 \u0448\u0430\u0433");
  if (s.on.pay && !s.pay_kn) throw bad("\u041E\u043F\u043B\u0430\u0442\u0430 \u043F\u043E QR: \u0432\u0441\u0442\u0430\u0432\u044C\u0442\u0435 \u0441\u0441\u044B\u043B\u043A\u0443 QR \u041A\u0430\u043D\u0430\u0432\u043A\u0438");
  for (const k of ["courier", "ozon", "cert"]) if (s.on[k] && !s.on.pay) throw bad(`\xAB${FEATURES[k]}\xBB \u0440\u0430\u0431\u043E\u0442\u0430\u0435\u0442 \u0442\u043E\u043B\u044C\u043A\u043E \u0432\u043C\u0435\u0441\u0442\u0435 \u0441 \xAB${FEATURES.pay}\xBB: \u0432\u043A\u043B\u044E\u0447\u0438\u0442\u0435 \u043E\u043F\u043B\u0430\u0442\u0443`);
  if (s.on.email && !s.email_from) throw bad("\u041F\u0438\u0441\u044C\u043C\u0430 \u043F\u043E\u043A\u0443\u043F\u0430\u0442\u0435\u043B\u044E: \u0443\u043A\u0430\u0436\u0438\u0442\u0435 \u0430\u0434\u0440\u0435\u0441 \u043E\u0442\u043F\u0440\u0430\u0432\u0438\u0442\u0435\u043B\u044F");
  return s;
}
async function testMail(ctx, me, body) {
  requireOwner(me);
  const to = String(body.to ?? "").trim();
  if (!isEmail(to)) throw bad("\u0412\u043F\u0438\u0448\u0438\u0442\u0435 \u0430\u0434\u0440\u0435\u0441, \u043A\u0443\u0434\u0430 \u043E\u0442\u043F\u0440\u0430\u0432\u0438\u0442\u044C \u043F\u0440\u043E\u0431\u043D\u043E\u0435 \u043F\u0438\u0441\u044C\u043C\u043E");
  const s = await getSettings(ctx);
  if (!s.email_from) throw bad("\u0421\u043D\u0430\u0447\u0430\u043B\u0430 \u0443\u043A\u0430\u0436\u0438\u0442\u0435 \u0430\u0434\u0440\u0435\u0441 \u043E\u0442\u043F\u0440\u0430\u0432\u0438\u0442\u0435\u043B\u044F \u0438 \u043D\u0430\u0436\u043C\u0438\u0442\u0435 \xAB\u0421\u043E\u0445\u0440\u0430\u043D\u0438\u0442\u044C\xBB");
  if (!ctx.mail?.enabled()) throw bad("\u041F\u043E\u0447\u0442\u0430 \u043D\u0435 \u043F\u043E\u0434\u043A\u043B\u044E\u0447\u0435\u043D\u0430: \u0444\u0443\u043D\u043A\u0446\u0438\u044F \u0432 \u043E\u0431\u043B\u0430\u043A\u0435 \u043D\u0435 \u043F\u043E\u043B\u0443\u0447\u0438\u043B\u0430 \u0442\u043E\u043A\u0435\u043D \u0441\u0435\u0440\u0432\u0438\u0441\u043D\u043E\u0433\u043E \u0430\u043A\u043A\u0430\u0443\u043D\u0442\u0430");
  try {
    await ctx.mail.send({
      from: `\u041A\u0430\u043D\u0430\u0432\u043A\u0430 <${s.email_from}>`,
      replyTo: s.email_reply || void 0,
      to,
      subject: "\u041F\u0440\u043E\u0432\u0435\u0440\u043A\u0430 \u043F\u043E\u0447\u0442\u044B \xAB\u041A\u0430\u043D\u0430\u0432\u043A\u0438\xBB",
      text: `\u042D\u0442\u043E \u043F\u0440\u043E\u0431\u043D\u043E\u0435 \u043F\u0438\u0441\u044C\u043C\u043E \u0441 \u0441\u0430\u0439\u0442\u0430 ${s.url || "\u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0430 \xAB\u041A\u0430\u043D\u0430\u0432\u043A\u0430\xBB"}.
\u0415\u0441\u043B\u0438 \u0432\u044B \u0435\u0433\u043E \u0447\u0438\u0442\u0430\u0435\u0442\u0435 \u2014 \u043F\u0438\u0441\u044C\u043C\u0430 \u043F\u043E\u043A\u0443\u043F\u0430\u0442\u0435\u043B\u044F\u043C \u043E \u0437\u0430\u043A\u0430\u0437\u0430\u0445 \u0431\u0443\u0434\u0443\u0442 \u0434\u043E\u0445\u043E\u0434\u0438\u0442\u044C.${s.email_reply ? `
\u041E\u0442\u0432\u0435\u0442\u044B \u043F\u043E\u043A\u0443\u043F\u0430\u0442\u0435\u043B\u0435\u0439 \u043F\u0440\u0438\u0434\u0443\u0442 \u043D\u0430 ${s.email_reply}.` : ""}`
    });
  } catch (e) {
    throw bad(String(e?.message || e));
  }
  return { ok: true };
}
async function saveSettings(ctx, me, opId2, body) {
  requireOwner(me);
  const s = cleanSettings(body, (await getSettings(ctx)).api);
  const { result } = await runOp(ctx, me, opId2, "shop.settings", s, async (t2) => {
    t2.tx.upsert(T.meta, { k: "shop", v: t2.now, s: JSON.stringify(s) });
    return { ok: true, settings: s };
  });
  cache = null;
  return result;
}
var httpsUrl = (u) => typeof u === "string" ? u.replace(/^http:\/\//i, "https://") : u;
function publicRec(r, held = 0, pop = 0, facts) {
  return {
    id: r.id,
    artist: r.artist,
    album: r.album,
    year: r.year,
    country: r.country,
    genre: r.genre,
    style: r.style,
    label: r.label,
    media: r.media,
    condition: r.condition,
    price: r.price,
    qty: Math.max(0, r.qty - held),
    cover: httpsUrl(r.cover),
    thumb: httpsUrl(r.thumb),
    discogs: !!r.discogs_id,
    added: r.created_at,
    /** свои фото экземпляра (если функция включена) — адреса большой картинки и миниатюры */
    photos: [],
    /** популярность на Discogs: в коллекциях + в списках желаний (0 — нет данных) */
    pop,
    /** жанры и стили как на Discogs: из релиза, иначе — из текста карточки (только жанры из списка Discogs) */
    genres: musicGenres(rawGenres(r, facts)),
    /** «Мелодия»: стили — свои, из поля «Стиль» карточки (если заполнено), иначе как на Discogs */
    styles: isMel(r) && stylesOf(r.style).length ? stylesOf(r.style) : rawStyles(r, facts),
    /** «Мелодия» — отдельный раздел сайта: ящик «Мелодия»; пластинка не в одном из трёх ящиков — по лейблу и стране */
    mel: isMel(r)
  };
}
var isMel = (r) => r.box === BOX_KINDS.melodiya || !MAIN_BOXES.includes(r.box) && isSovietRec(r);
var rawGenres = (r, f) => f?.genres?.length ? f.genres : discogsGenres(r.genre);
var rawStyles = (r, f) => f?.styles?.length ? f.styles : stylesOf(r.style);
var visible = (r, held = 0) => !r.archived && r.qty - held > 0 && r.price != null;
var cache = null;
function groupOthers(records, st) {
  const count = /* @__PURE__ */ new Map();
  for (const r of records) for (const g of new Set(r.genres)) count.set(g, (count.get(g) || 0) + 1);
  const listed = new Set([...ALWAYS_OTHERS, ...st.others_list.split(",")].map((x3) => x3.trim().toLowerCase()).filter(Boolean));
  const rare = (g) => g !== OTHERS && (listed.has(g.toLowerCase()) || (count.get(g) || 0) < st.others_min);
  for (const r of records) {
    const keep = [...new Set(r.genres.filter((g) => g !== OTHERS && !rare(g)))];
    r.genres = keep.length ? keep : [OTHERS];
  }
}
function publicSettings(s) {
  return {
    telegram: s.telegram,
    whatsapp: s.whatsapp,
    phone: s.phone,
    address: s.address,
    hours: s.hours,
    about: s.about,
    url: s.url,
    policy: s.policy,
    metrika: s.metrika,
    gtag: s.gtag,
    on: s.on,
    courier_price: s.courier_price,
    free_from: s.free_from,
    pickup_discount: s.pickup_discount,
    pay_sd: s.pay_sd ? 1 : 0,
    skupka_text: s.on.skupka ? s.skupka_text : "",
    gis: s.on.reviews ? { url: s.gis_url, reviews_url: gisReviewsUrl(s.gis_url), rating: s.gis_rating, count: s.gis_count, reviews: parseReviews(s.reviews), widget: gisWidget(s.gis_widget) } : null
  };
}
var CACHE_MS = 6e4;
function resetShopCache() {
  cache = null;
}
async function shopCatalog(ctx) {
  if (cache && ctx.clock() - cache.at < CACHE_MS) return cache.data;
  const [recs, settings, held, pops, hidden] = await Promise.all([allRecs(ctx.db), getSettings(ctx), reservedMap(ctx.db, ctx.clock()), popMap(ctx.db), appraisalBoxes(ctx.db)]);
  const h = (r) => held.get(r.id)?.qty || 0;
  const pp = (r) => r.discogs_id ? popScore(pops.get(Number(r.discogs_id))) : 0;
  const pf = (r) => r.discogs_id ? pops.get(Number(r.discogs_id)) : void 0;
  const on = settings.on;
  const records = recs.filter((r) => visible(r, h(r)) && !hidden.has(r.box) && (on.cassettes || !isCassette(r.media))).sort((a, b) => a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.id.localeCompare(b.id)).map((r) => publicRec(r, h(r), pp(r), pf(r)));
  const byId = new Map(recs.map((r) => [r.id, r]));
  for (const x3 of records) {
    const r = byId.get(x3.id);
    x3.genres = musicGenres(rawGenres(r, pf(r)));
    if (on.photos && r.photos.length) {
      x3.photos = r.photos.map((n) => ({ full: photoUrl(n), thumb: photoUrl(n, true) }));
      x3.cover = x3.photos[0].full;
      x3.thumb = x3.photos[0].thumb;
    }
  }
  groupOthers(records, settings);
  const have = new Set(records.map((x3) => x3.id));
  const pins = on.pins ? settings.pins.split(" ").filter((id) => have.has(id)) : [];
  const cert = on.cert && on.pay ? { min: settings.cert_min, step: settings.cert_step, days: settings.cert_days } : null;
  cache = { at: ctx.clock(), data: { records, settings, pins, cert } };
  return cache.data;
}
function publicRelease(rel) {
  if (!rel) return null;
  return {
    id: rel.id,
    uri: rel.uri,
    title: rel.title,
    artists: rel.artists,
    year: rel.year,
    released: rel.released,
    country: rel.country,
    labels: rel.labels,
    formats: rel.formats,
    genres: rel.genres,
    styles: rel.styles,
    tracklist: rel.tracklist,
    image: httpsUrl(rel.image)
  };
}
async function shopRecord(ctx, rawId) {
  const id = normCode(rawId);
  const r = id ? await getRec(ctx.db, id) : null;
  if (!r || r.archived || r.box && (await appraisalBoxes(ctx.db)).has(r.box)) throw notFound("\u0422\u0430\u043A\u043E\u0439 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u043D\u0435\u0442");
  const [rel, settings, holds] = await Promise.all([getDiscogsData(ctx.db, r.discogs_id), getSettings(ctx), readHolds(ctx.db, [r.id])]);
  const held = heldQty(holds.get(r.id) || [], ctx.clock());
  const record = publicRec(r, held, 0, rel ? { genres: rel.genres, styles: rel.styles } : void 0);
  const inCat = (await shopCatalog(ctx)).records.find((x3) => x3.id === r.id);
  if (inCat) {
    record.genres = inCat.genres;
    record.photos = inCat.photos;
    record.cover = inCat.cover;
    record.thumb = inCat.thumb;
  }
  return { record: { ...record, sold: !visible(r, held) }, release: publicRelease(rel), settings };
}
var PREVIEW_OK_MS = 30 * 864e5;
var PREVIEW_MISS_MS = 3 * 864e5;
async function shopPreviews(ctx, rawId) {
  const id = normCode(rawId);
  const r = id ? await getRec(ctx.db, id) : null;
  if (!r || r.archived) throw notFound("\u0422\u0430\u043A\u043E\u0439 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u043D\u0435\u0442");
  const rel = await getDiscogsData(ctx.db, r.discogs_id);
  const key = rel ? "rel:" + rel.id : "rec:" + r.id;
  const row = await ctx.db.get(T.previews, { key });
  if (row) {
    try {
      const v = JSON.parse(String(row.data));
      const age = ctx.clock() - Number(row.fetched_ms || 0);
      if (age < (v.source ? PREVIEW_OK_MS : PREVIEW_MISS_MS)) return v;
    } catch {
    }
  }
  const tracklist = rel?.tracklist || [];
  let out = { source: null, album: null, tracks: matchTracks(tracklist, null) };
  if (ctx.itunes) {
    try {
      let album = null, source = null;
      for (const bc of [.../* @__PURE__ */ new Set([...r.barcodes || [], ...rel?.barcodes || []])].slice(0, 3)) {
        album = await ctx.itunes.byUpc(bc);
        if (album) {
          source = "upc";
          break;
        }
      }
      if (!album) {
        album = await ctx.itunes.byName(rel?.artists || r.artist, rel?.title || r.album);
        if (album) source = "name";
      }
      out = { source, album: album ? { name: album.name, artist: album.artist, url: album.url } : null, tracks: matchTracks(tracklist, album) };
    } catch (e) {
      ctx.log("iTunes \u043D\u0435\u0434\u043E\u0441\u0442\u0443\u043F\u0435\u043D: " + String(e?.message || e));
      return out;
    }
  }
  await ctx.db.tx(async (tx) => {
    tx.upsert(T.previews, { key, data: JSON.stringify(out), fetched_ms: ctx.clock() });
  });
  return out;
}

// src/server/domain/certs.ts
var ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
var newCode = () => Array.from(crypto4.randomBytes(12), (b) => ALPHABET[b % 32]).join("");
function fromRow3(r) {
  let d = {};
  try {
    d = JSON.parse(String(r.data || "{}"));
  } catch {
  }
  return {
    code: String(r.code),
    nominal: Number(r.nominal),
    balance: Number(r.balance),
    created_at: String(r.created_at),
    created_ms: Number(r.created_ms),
    expires_ms: Number(r.expires_ms),
    order: d.order ?? null,
    order_number: d.order_number ?? null,
    by: d.by || "",
    log: d.log || []
  };
}
var toRow3 = (c) => ({
  code: c.code,
  nominal: c.nominal,
  balance: c.balance,
  created_at: c.created_at,
  created_ms: c.created_ms,
  expires_ms: c.expires_ms,
  data: JSON.stringify({ order: c.order, order_number: c.order_number, by: c.by, log: c.log })
});
var view = (c, now) => ({ ...c, code_fmt: fmtCert(c.code), expired: c.expires_ms <= now, active: c.balance > 0 && c.expires_ms > now });
function issue(tx, o) {
  const c = {
    code: newCode(),
    nominal: o.nominal,
    balance: o.nominal,
    created_at: o.iso,
    created_ms: o.now,
    expires_ms: o.now + o.days * 864e5,
    order: o.order ?? null,
    order_number: o.order_number ?? null,
    by: o.by,
    log: []
  };
  tx.upsert(T.certs, toRow3(c));
  return c;
}
async function must(r, raw) {
  const code = normCert(raw);
  const row = code.length === 12 ? await r.get(T.certs, { code }) : null;
  if (!row) throw notFound("\u0421\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442 \u0441 \u0442\u0430\u043A\u0438\u043C \u043A\u043E\u0434\u043E\u043C \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  return fromRow3(row);
}
async function redeem(t2, raw, sum) {
  const c = await must(t2.tx, raw);
  if (c.expires_ms <= t2.now) throw conflict(`\u0421\u0440\u043E\u043A \u0441\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442\u0430 ${fmtCert(c.code)} \u0438\u0441\u0442\u0451\u043A`);
  if (c.balance <= 0) throw conflict(`\u0421\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442 ${fmtCert(c.code)} \u0443\u0436\u0435 \u0438\u0441\u043F\u043E\u043B\u044C\u0437\u043E\u0432\u0430\u043D \u043F\u043E\u043B\u043D\u043E\u0441\u0442\u044C\u044E`);
  const used = Math.min(c.balance, Math.max(0, sum));
  c.balance -= used;
  c.log.push({ at: t2.iso, op: t2.opId, used, by: t2.user?.name || "" });
  t2.tx.upsert(T.certs, toRow3(c));
  return { code: c.code, code_fmt: fmtCert(c.code), used, left: c.balance };
}
async function refund(t2, code, used) {
  const row = await t2.tx.get(T.certs, { code });
  if (!row || used <= 0) return;
  const c = fromRow3(row);
  c.balance = Math.min(c.nominal, c.balance + used);
  c.log.push({ at: t2.iso, op: t2.opId, used: -used, by: t2.user?.name || "", back: true });
  t2.tx.upsert(T.certs, toRow3(c));
}
async function getCert(ctx, raw) {
  return view(await must(ctx.db, raw), ctx.clock());
}
async function listCerts(ctx, user) {
  if (user.role === "cashier") throw forbidden("\u0421\u043F\u0438\u0441\u043E\u043A \u0441\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442\u043E\u0432 \u0432\u0438\u0434\u0438\u0442 \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A \u0438\u043B\u0438 \u0432\u043B\u0430\u0434\u0435\u043B\u0435\u0446");
  const now = ctx.clock();
  const certs = (await ctx.db.scanAll(T.certs)).map(fromRow3).sort((a, b) => b.created_ms - a.created_ms).map((c) => view(c, now));
  return {
    certs,
    total: { count: certs.length, sold: certs.reduce((a, c) => a + c.nominal, 0), used: certs.reduce((a, c) => a + c.nominal - c.balance, 0), left: certs.reduce((a, c) => a + (c.active ? c.balance : 0), 0) }
  };
}
async function staffIssue(ctx, user, opId2, body) {
  if (user.role === "cashier") throw forbidden("\u0421\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442 \u0432\u044B\u043F\u0443\u0441\u043A\u0430\u0435\u0442 \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A \u0438\u043B\u0438 \u0432\u043B\u0430\u0434\u0435\u043B\u0435\u0446");
  const s = await getSettings(ctx);
  const nominal = Math.round(Number(body.nominal));
  if (!Number.isFinite(nominal) || nominal < s.cert_min || nominal % s.cert_step) throw bad(`\u041D\u043E\u043C\u0438\u043D\u0430\u043B \u2014 \u043E\u0442 ${s.cert_min} \u20BD \u0441 \u0448\u0430\u0433\u043E\u043C ${s.cert_step} \u20BD`);
  if (nominal > 1e6) throw bad("\u0421\u043B\u0438\u0448\u043A\u043E\u043C \u0431\u043E\u043B\u044C\u0448\u043E\u0439 \u043D\u043E\u043C\u0438\u043D\u0430\u043B");
  const { result } = await runOp(ctx, user, opId2, "cert.issue", { nominal }, async (t2) => view(issue(t2.tx, { nominal, days: s.cert_days, now: t2.now, iso: t2.iso, by: user.name }), t2.now));
  return result;
}

// src/server/domain/push.ts
import crypto6 from "node:crypto";
init_schema();

// src/server/domain/webpush.ts
import crypto5 from "node:crypto";
var b64u = (b) => Buffer.from(b).toString("base64url");
var hmac = (key, data) => crypto5.createHmac("sha256", key).update(data).digest();
function vapidFromEnv(key) {
  const k = (key || "").trim();
  if (!k) return null;
  let priv;
  try {
    priv = crypto5.createPrivateKey({ key: Buffer.from(k, "base64url"), format: "der", type: "pkcs8" });
  } catch {
    return null;
  }
  if (priv.asymmetricKeyType !== "ec" || priv.asymmetricKeyDetails?.namedCurve !== "prime256v1") return null;
  const jwk = crypto5.createPublicKey(priv).export({ format: "jwk" });
  const pub2 = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  return {
    publicKey: b64u(pub2),
    jwt(aud, subject, nowSec) {
      const head2 = b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
      const body = b64u(Buffer.from(JSON.stringify({ aud, exp: nowSec + 12 * 3600, sub: subject })));
      const sig = crypto5.sign("sha256", Buffer.from(`${head2}.${body}`), { key: priv, dsaEncoding: "ieee-p1363" });
      return `${head2}.${body}.${b64u(sig)}`;
    }
  };
}
function encrypt(payload, p256dh, auth, t2) {
  const uaPublic = Buffer.from(p256dh, "base64url");
  const authSecret = Buffer.from(auth, "base64url");
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error("\u043D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u043A\u043B\u044E\u0447 \u043F\u043E\u0434\u043F\u0438\u0441\u043A\u0438 p256dh");
  if (authSecret.length < 16) throw new Error("\u043D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u0441\u0435\u043A\u0440\u0435\u0442 \u043F\u043E\u0434\u043F\u0438\u0441\u043A\u0438 auth");
  const ecdh = t2?.ephemeral || crypto5.createECDH("prime256v1");
  if (!t2?.ephemeral) ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const secret = ecdh.computeSecret(uaPublic);
  const salt = t2?.salt || crypto5.randomBytes(16);
  const prkKey = hmac(authSecret, secret);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0"), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: nonce\0"), Buffer.from([1])])).subarray(0, 12);
  const cipher = crypto5.createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}
var PUSH_HOSTS = [/^web\.push\.apple\.com$/, /\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/];
function pushEndpointOk(endpoint) {
  try {
    const u = new URL(endpoint);
    return u.protocol === "https:" && !u.port && PUSH_HOSTS.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}
function createPush(o) {
  const keys = vapidFromEnv(o.key);
  const f = o.fetch || fetch;
  const now = o.now || Date.now;
  return {
    enabled: () => !!keys,
    publicKey: () => keys?.publicKey || "",
    async send(sub, msg, opts = {}) {
      if (!keys) return { ok: false, gone: false, status: 0, error: "\u043D\u0435\u0442 \u043A\u043B\u044E\u0447\u0430 VAPID_KEY" };
      if (!o.allowAnyHost && !pushEndpointOk(sub.endpoint)) return { ok: false, gone: true, status: 0, error: "\u0447\u0443\u0436\u043E\u0439 \u0430\u0434\u0440\u0435\u0441 \u043F\u043E\u0434\u043F\u0438\u0441\u043A\u0438" };
      const aud = new URL(sub.endpoint).origin;
      let body;
      try {
        body = encrypt(Buffer.from(JSON.stringify(msg)), sub.p256dh, sub.auth);
      } catch (e) {
        return { ok: false, gone: true, status: 0, error: String(e.message) };
      }
      try {
        const res = await f(sub.endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Encoding": "aes128gcm",
            TTL: String(opts.ttl ?? 86400),
            Urgency: "high",
            ...opts.topic ? { Topic: opts.topic.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) } : {},
            Authorization: `vapid t=${keys.jwt(aud, o.subject, Math.floor(now() / 1e3))}, k=${keys.publicKey}`
          },
          body: new Uint8Array(body),
          signal: AbortSignal.timeout(o.timeoutMs ?? 4e3)
        });
        if (res.status === 404 || res.status === 410) return { ok: false, gone: true, status: res.status };
        if (res.status >= 200 && res.status < 300) return { ok: true, gone: false, status: res.status };
        const text = (await res.text().catch(() => "")).slice(0, 200);
        return { ok: false, gone: false, status: res.status, error: text || res.statusText };
      } catch (e) {
        return { ok: false, gone: false, status: 0, error: String(e?.message || e) };
      }
    }
  };
}

// src/server/domain/push.ts
var PUSH_EVENTS = {
  shop: "\u041F\u0440\u043E\u0434\u0430\u0436\u0430 \u0432 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0435",
  avito: "\u041F\u0440\u043E\u0434\u0430\u0436\u0430 \u043D\u0430 \u0410\u0432\u0438\u0442\u043E",
  order: "\u0417\u0430\u043A\u0430\u0437 \u0441 \u0441\u0430\u0439\u0442\u0430"
};
var EVENTS = Object.keys(PUSH_EVENTS);
var ROLE_KEYS = Object.keys(ROLES);
var DEFAULT_POLICY = { shop: ["owner", "seller"], avito: ["owner", "seller"], order: ["owner", "seller"] };
var POLICY_KEY = "push_policy";
var MAX_DEVICES = 5;
async function getPolicy(ctx) {
  const row = await ctx.db.get(T.meta, { k: POLICY_KEY });
  let v = {};
  try {
    v = row?.s ? JSON.parse(String(row.s)) : {};
  } catch {
  }
  const out = { ...DEFAULT_POLICY };
  for (const e of EVENTS) if (Array.isArray(v[e])) out[e] = ROLE_KEYS.filter((r) => v[e].includes(r));
  return out;
}
var allowed = (p, role) => EVENTS.filter((e) => p[e].includes(role));
async function setPolicy(ctx, me, body) {
  requireOwner(me);
  const src = body.policy || {};
  const p = {};
  for (const e of EVENTS) p[e] = Array.isArray(src[e]) ? ROLE_KEYS.filter((r) => src[e].includes(r)) : [];
  await ctx.db.tx(async (tx) => {
    tx.upsert(T.meta, { k: POLICY_KEY, v: ctx.clock(), s: JSON.stringify(p) });
  });
  return pushInfo(ctx, me);
}
var subId = (endpoint) => crypto6.createHash("sha256").update(endpoint).digest("hex").slice(0, 40);
function fromRow4(r) {
  let events = [];
  try {
    events = JSON.parse(String(r.events || "[]")).filter((e) => e in PUSH_EVENTS);
  } catch {
  }
  return { id: String(r.id), login: String(r.login), endpoint: String(r.endpoint), p256dh: String(r.p256dh), auth: String(r.auth), events, device: String(r.device || ""), created_at: String(r.created_at || ""), ok_at: r.ok_at || null };
}
var toRow4 = (s) => ({ ...s, events: JSON.stringify(s.events) });
var cleanEvents = (v, may) => Array.isArray(v) ? EVENTS.filter((e) => v.includes(e) && may.includes(e)) : may;
var cleanDevice = (v) => String(v ?? "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 60) || "\u0422\u0435\u043B\u0435\u0444\u043E\u043D";
async function pushInfo(ctx, me) {
  const policy = await getPolicy(ctx);
  const subs = (await ctx.db.select(T.push)).map(fromRow4);
  const mine = subs.filter((s) => s.login === me.login).map((s) => ({ id: s.id, device: s.device, events: s.events, created_at: s.created_at, ok_at: s.ok_at, endpoint: s.endpoint }));
  const base = {
    enabled: !!ctx.push?.enabled(),
    key: ctx.push?.publicKey() || "",
    events: PUSH_EVENTS,
    allowed: allowed(policy, me.role),
    devices: mine
  };
  if (me.role !== "owner") return base;
  const names = new Map((await ctx.db.select(T.users)).map((u) => [String(u.login), String(u.name)]));
  const by = /* @__PURE__ */ new Map();
  for (const s of subs) by.set(s.login, (by.get(s.login) || 0) + 1);
  return { ...base, policy, roles: ROLES, people: [...by].map(([login2, n]) => ({ login: login2, name: names.get(login2) || login2, devices: n })).sort((a, b) => a.name.localeCompare(b.name)) };
}
async function subscribe(ctx, me, body) {
  if (!ctx.push?.enabled()) throw bad("\u0423\u0432\u0435\u0434\u043E\u043C\u043B\u0435\u043D\u0438\u044F \u043D\u0435 \u043D\u0430\u0441\u0442\u0440\u043E\u0435\u043D\u044B: \u0432\u043B\u0430\u0434\u0435\u043B\u044C\u0446\u0443 \u043D\u0443\u0436\u043D\u043E \u0432\u044B\u043F\u043E\u043B\u043D\u0438\u0442\u044C ./kanavka.sh deploy");
  const sub = body.subscription || {};
  const endpoint = String(sub.endpoint || "");
  const p256dh = String(sub.keys?.p256dh || ""), auth = String(sub.keys?.auth || "");
  if (!pushEndpointOk(endpoint) && !ctx.cfg.pushAnyHost) throw bad("\u042D\u0442\u043E\u0442 \u0431\u0440\u0430\u0443\u0437\u0435\u0440 \u043D\u0435 \u043F\u043E\u0434\u0434\u0435\u0440\u0436\u0438\u0432\u0430\u0435\u0442\u0441\u044F \u0434\u043B\u044F \u0443\u0432\u0435\u0434\u043E\u043C\u043B\u0435\u043D\u0438\u0439");
  if (!/^[A-Za-z0-9_-]{80,100}$/.test(p256dh) || !/^[A-Za-z0-9_-]{16,32}$/.test(auth)) throw bad("\u041F\u043E\u0434\u043F\u0438\u0441\u043A\u0430 \u0431\u0440\u0430\u0443\u0437\u0435\u0440\u0430 \u043F\u043E\u0432\u0440\u0435\u0436\u0434\u0435\u043D\u0430 \u2014 \u043D\u0430\u0436\u043C\u0438\u0442\u0435 \xAB\u0412\u043A\u043B\u044E\u0447\u0438\u0442\u044C\xBB \u0435\u0449\u0451 \u0440\u0430\u0437");
  const policy = await getPolicy(ctx);
  const may = allowed(policy, me.role);
  const id = subId(endpoint);
  await ctx.db.tx(async (tx) => {
    const all = (await tx.select(T.push)).map(fromRow4);
    const old = all.find((s) => s.id === id);
    const others = all.filter((s) => s.login === me.login && s.id !== id).sort((a, b) => a.created_at.localeCompare(b.created_at));
    for (const s of others.slice(0, Math.max(0, others.length - (MAX_DEVICES - 1)))) tx.delete(T.push, { id: s.id });
    const now = new Date(ctx.clock()).toISOString();
    tx.upsert(T.push, toRow4({ id, login: me.login, endpoint, p256dh, auth, events: cleanEvents(body.events, may), device: cleanDevice(body.device), created_at: old?.created_at || now, ok_at: old?.ok_at || null }));
  });
  return pushInfo(ctx, me);
}
async function unsubscribe(ctx, me, body) {
  const id = body.endpoint ? subId(String(body.endpoint)) : String(body.id || "");
  await ctx.db.tx(async (tx) => {
    const r = await tx.get(T.push, { id });
    if (r && (String(r.login) === me.login || me.role === "owner")) tx.delete(T.push, { id });
  });
  return pushInfo(ctx, me);
}
async function testPush(ctx, me, body) {
  const r = await ctx.db.get(T.push, { id: subId(String(body.endpoint || "")) });
  if (!r || String(r.login) !== me.login) throw notFound("\u042D\u0442\u043E\u0442 \u0442\u0435\u043B\u0435\u0444\u043E\u043D \u043D\u0435 \u043F\u043E\u0434\u043F\u0438\u0441\u0430\u043D \u2014 \u043D\u0430\u0436\u043C\u0438\u0442\u0435 \xAB\u0412\u043A\u043B\u044E\u0447\u0438\u0442\u044C\xBB");
  const res = await deliver(ctx, [fromRow4(r)], { title: "\u041A\u0430\u043D\u0430\u0432\u043A\u0430: \u043F\u0440\u043E\u0432\u0435\u0440\u043A\u0430", body: `\u0423\u0432\u0435\u0434\u043E\u043C\u043B\u0435\u043D\u0438\u044F \u0440\u0430\u0431\u043E\u0442\u0430\u044E\u0442, ${me.name}.`, url: "#/notify", tag: "test" });
  if (!res.sent) throw bad("\u041D\u0435 \u0434\u043E\u0441\u0442\u0430\u0432\u043B\u0435\u043D\u043E: " + (res.errors[0] || "\u0441\u043B\u0443\u0436\u0431\u0430 \u0443\u0432\u0435\u0434\u043E\u043C\u043B\u0435\u043D\u0438\u0439 \u043D\u0435 \u043E\u0442\u0432\u0435\u0442\u0438\u043B\u0430"));
  return { ok: true };
}
async function deliver(ctx, subs, msg) {
  const errors = [];
  let sent = 0;
  const gone = [], okIds = [];
  const results = await Promise.all(subs.map((s) => ctx.push.send(s, msg, { topic: msg.tag }).catch((e) => ({ ok: false, gone: false, status: 0, error: String(e) }))));
  results.forEach((r, i) => {
    if (r.ok) {
      sent++;
      okIds.push(subs[i].id);
    } else if (r.gone) gone.push(subs[i].id);
    else errors.push(`${subs[i].login}: ${r.status || ""} ${r.error || ""}`.trim());
  });
  if (gone.length || okIds.length) {
    const now = new Date(ctx.clock()).toISOString();
    await ctx.db.tx(async (tx) => {
      for (const id of gone) tx.delete(T.push, { id });
      for (const s of subs.filter((x3) => okIds.includes(x3.id))) tx.upsert(T.push, toRow4({ ...s, ok_at: now }));
    }).catch((e) => ctx.log("\u0423\u0432\u0435\u0434\u043E\u043C\u043B\u0435\u043D\u0438\u044F: \u043D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u043E\u0431\u043D\u043E\u0432\u0438\u0442\u044C \u0441\u043F\u0438\u0441\u043E\u043A \u0442\u0435\u043B\u0435\u0444\u043E\u043D\u043E\u0432 \u2014 " + String(e?.message || e)));
  }
  if (errors.length) ctx.log("\u0423\u0432\u0435\u0434\u043E\u043C\u043B\u0435\u043D\u0438\u044F: \u043D\u0435 \u0434\u043E\u0441\u0442\u0430\u0432\u043B\u0435\u043D\u043E \u2014 " + errors.join("; "));
  return { sent, gone: gone.length, errors };
}
async function notifyEvent(ctx, event, msg, actor) {
  if (!ctx.push?.enabled()) return { sent: 0 };
  try {
    const subs = (await ctx.db.select(T.push)).map(fromRow4).filter((s) => s.events.includes(event) && s.login !== actor);
    if (!subs.length) return { sent: 0 };
    const policy = await getPolicy(ctx);
    const users = new Map((await ctx.db.select(T.users)).map((u) => [String(u.login), { role: toRole(u.role), disabled: !!Number(u.disabled) }]));
    const to = subs.filter((s) => {
      const u = users.get(s.login);
      return u && !u.disabled && policy[event].includes(u.role);
    });
    if (!to.length) return { sent: 0 };
    const r = await deliver(ctx, to, msg);
    return { sent: r.sent };
  } catch (e) {
    ctx.log("\u0423\u0432\u0435\u0434\u043E\u043C\u043B\u0435\u043D\u0438\u044F: \u043E\u0448\u0438\u0431\u043A\u0430 \u2014 " + String(e?.message || e));
    return { sent: 0 };
  }
}
var short = (s, n) => s.length > n ? s.slice(0, n - 1) + "\u2026" : s;
function saleNotice(source, lines, sum, seller, receipt) {
  const event = source === "avito" ? "avito" : source === "shop" ? "shop" : null;
  if (!event || !lines.length) return null;
  const where = source === "avito" ? "\u043D\u0430 \u0410\u0432\u0438\u0442\u043E" : "\u0432 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0435";
  const copies = lines.reduce((a, l) => a + l.count, 0);
  const names = lines.slice(0, 2).map((l) => ([l.artist, l.album].filter(Boolean).join(" \u2014 ") || l.id) + (l.count > 1 ? ` \xD7 ${l.count}` : ""));
  const more = lines.length > 2 ? ` \u0438 \u0435\u0449\u0451 ${lines.length - 2}` : "";
  return {
    event,
    msg: {
      title: `\u041F\u0440\u043E\u0434\u0430\u0436\u0430 ${where} \u2014 ${rub(sum)}`,
      body: short(`${names.join("; ")}${more}${copies > 1 ? ` (${copies} \u0448\u0442.)` : ""} \xB7 ${seller}`, 180),
      url: "#/receipt/" + encodeURIComponent(receipt),
      tag: "sale-" + receipt.slice(-24)
    }
  };
}

// src/server/domain/sales.ts
var DAY2 = 864e5;
var recName = (r) => [r.artist, r.album].filter(Boolean).join(", ") || r.id;
function cleanCount(v) {
  if (v == null || v === "") return 1;
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < 1 || n > 1e3) throw bad("\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E \u2014 \u0446\u0435\u043B\u043E\u0435 \u0447\u0438\u0441\u043B\u043E \u043E\u0442 1 \u0434\u043E 1000");
  return n;
}
function cleanPrice(v) {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).replace(/\s+/g, "").replace(",", "."));
  if (!Number.isFinite(n) || n < 0 || n > 1e7) throw bad("\u0426\u0435\u043D\u0430 \u2014 \u0447\u0438\u0441\u043B\u043E \u043E\u0442 0 \u0434\u043E 10 000 000 \u20BD");
  return Math.round(n);
}
function cleanDiscount(v) {
  if (v == null || v === "" || v === 0 || v === "0") return 0;
  const n = typeof v === "number" ? v : Number(String(v).replace(/[\s%]+/g, "").replace(",", "."));
  if (!Number.isInteger(n) || n < 0 || n > MAX_DISCOUNT) throw bad(`\u0421\u043A\u0438\u0434\u043A\u0430 \u2014 \u0446\u0435\u043B\u043E\u0435 \u0447\u0438\u0441\u043B\u043E \u043E\u0442 1 \u0434\u043E ${MAX_DISCOUNT} %`);
  return n;
}
var cleanNote = (v) => String(v ?? "").trim().slice(0, 300);
var cleanSource = (v) => isSource(v) ? v : "shop";
var CASHIER_MSG = "\u041F\u0440\u043E\u0434\u0430\u0432\u0435\u0446 \u043C\u043E\u0436\u0435\u0442 \u0442\u043E\u043B\u044C\u043A\u043E \u043F\u0440\u043E\u0434\u0430\u0432\u0430\u0442\u044C. \u041F\u0440\u0438\u0445\u043E\u0434, \u0441\u043F\u0438\u0441\u0430\u043D\u0438\u0435, \u043F\u0440\u0430\u0432\u043A\u0438 \u0438 \u043E\u0442\u043C\u0435\u043D\u044B \u0434\u0435\u043B\u0430\u0435\u0442 \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A \u0438\u043B\u0438 \u0432\u043B\u0430\u0434\u0435\u043B\u0435\u0446.";
var onlySale = (user, kind) => {
  if (user.role === "cashier" && kind !== "sale") throw forbidden(CASHIER_MSG);
};
function saleLeft(op, recordId) {
  const lines = op.lines.filter((l) => l.record_id === recordId && l.kind === "sale" && !l.cancelled_by && l.delta < 0);
  const sold = lines.reduce((a, l) => a - l.delta, 0);
  const back = op.returns.filter((r) => r.record_id === recordId && !r.cancelled_by).reduce((a, r) => a + r.count, 0);
  return { sold, back, left: Math.max(0, sold - back), price: lines[0]?.price ?? null };
}
async function returnable(r, recordId, key) {
  if (key) {
    const op = await getOp(r, key);
    if (!op || op.kind !== "sale") throw notFound("\u0427\u0435\u043A \u043F\u0440\u043E\u0434\u0430\u0436\u0438 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    const s = saleLeft(op, recordId);
    if (!s.sold) throw bad("\u0412 \u044D\u0442\u043E\u043C \u0447\u0435\u043A\u0435 \u043D\u0435\u0442 \u0442\u0430\u043A\u043E\u0439 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438");
    return { left: s.left, price: s.price, source: cleanSource(op.source), sale: op };
  }
  const ms = await recordMovements(r, recordId, 1e5);
  const cancelled = new Set(ms.filter((m) => m.cancels).map((m) => m.cancels));
  const opIds = [...new Set(ms.filter((m) => m.kind === "sale" && m.delta < 0 && !cancelled.has(m.id)).map((m) => m.op_id))];
  for (const id of opIds) {
    const op = await getOp(r, id);
    if (!op || op.kind !== "sale") continue;
    const s = saleLeft(op, recordId);
    if (s.left > 0) return { left: s.left, price: s.price, source: cleanSource(op.source), sale: op };
  }
  return { left: 0, price: null, source: "shop", sale: null };
}
async function moveOne(ctx, user, opId2, rawId, body) {
  const id = normCode(rawId);
  const kind = String(body.kind ?? "");
  if (!["sale", "return", "receipt", "writeoff", "adjust"].includes(kind)) throw bad("\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u0430\u044F \u043E\u043F\u0435\u0440\u0430\u0446\u0438\u044F");
  onlySale(user, kind);
  if (isUntracked(id) && kind !== "sale" && kind !== "return") throw bad(`${untrackedName(id)} \u0431\u0435\u0437 \u0443\u0447\u0451\u0442\u0430: \u043C\u043E\u0436\u043D\u043E \u0442\u043E\u043B\u044C\u043A\u043E \u043F\u0440\u043E\u0434\u0430\u0442\u044C \u0438\u043B\u0438 \u0432\u0435\u0440\u043D\u0443\u0442\u044C`);
  const n = kind === "adjust" ? 0 : cleanCount(body.count);
  const note = cleanNote(body.note);
  const price = cleanPrice(body.price);
  const req = { id, kind, n, note, price, source: body.source ?? null, receipt: body.receipt ?? null, setQty: body.setQty ?? null };
  const sent = { notice: null };
  const { result, opId: done } = await runOp(ctx, user, opId2, "move", req, async (t2) => {
    sent.notice = null;
    const rec = await mustRec(t2.tx, id);
    const recs = /* @__PURE__ */ new Map([[rec.id, rec]]);
    let line;
    if (kind === "sale") {
      const p = price ?? rec.price;
      if (p == null) throw bad("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0446\u0435\u043D\u0443 \u043F\u0440\u043E\u0434\u0430\u0436\u0438");
      const source = cleanSource(body.source);
      line = { recordId: id, kind, delta: -n, price: p, note, source };
      t2.op = { kind, receipt: true, source, note };
      sent.notice = saleNotice(source, [{ id, artist: rec.artist, album: rec.album, count: n, price: p }], n * p, user.name, t2.opId);
    } else if (kind === "return") {
      const ret = await returnable(t2.tx, id, body.receipt ? String(body.receipt) : null);
      if (n > ret.left) throw conflict(ret.left ? `\u0412\u0435\u0440\u043D\u0443\u0442\u044C \u043C\u043E\u0436\u043D\u043E \u043D\u0435 \u0431\u043E\u043B\u044C\u0448\u0435 ${ret.left} \u0448\u0442.` : "\u042D\u0442\u0443 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0443 \u043D\u0435 \u043F\u0440\u043E\u0434\u0430\u0432\u0430\u043B\u0438, \u0432\u043E\u0437\u0432\u0440\u0430\u0449\u0430\u0442\u044C \u043D\u0435\u0447\u0435\u0433\u043E");
      const p = price ?? ret.price;
      if (p == null) throw bad("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0441\u0443\u043C\u043C\u0443 \u0432\u043E\u0437\u0432\u0440\u0430\u0442\u0430 \u0437\u0430 \u0448\u0442\u0443\u043A\u0443");
      const sl = ret.sale.lines.find((l) => l.record_id === id && !l.cancelled_by);
      line = { recordId: id, kind, delta: n, price: p, note, source: ret.source, returnOf: ret.sale.id, cost: sl?.cost ?? null };
      t2.op = { kind, receipt: false, source: ret.source, note, ref: ret.sale.id };
      const { movements: movements2, opLines: opLines2 } = applyMoves(t2, recs, [line]);
      const m = movements2[0];
      const sale = ret.sale;
      const entry = { op: t2.opId, mid: m.id, record_id: id, count: n, price: p, at: t2.iso, user: user.name, note };
      t2.extraOps.push({ ...sale, returns: [...sale.returns, entry] });
      t2.op.lines = opLines2;
      return { qty: rec.qty, receipt: sale.id, mid: m.id };
    } else if (kind === "receipt") {
      line = { recordId: id, kind, delta: n, note };
      t2.op = { kind, receipt: true, note };
    } else if (kind === "writeoff") {
      line = { recordId: id, kind, delta: -n, note };
      t2.op = { kind, receipt: true, note };
    } else {
      const target = Math.round(Number(body.setQty));
      if (body.setQty == null || body.setQty === "" || !Number.isFinite(target) || target < 0 || target > 1e5) throw bad("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E");
      const delta = target - rec.qty;
      if (delta === 0) return { qty: rec.qty, receipt: null, mid: null };
      line = { recordId: id, kind, delta, note };
      t2.op = { kind, receipt: false, note };
    }
    const { movements, opLines } = applyMoves(t2, recs, [line]);
    t2.op.lines = opLines;
    return { qty: rec.qty, receipt: t2.op.receipt ? t2.opId : null, mid: movements[0].id };
  });
  if (sent.notice) await notifyEvent(ctx, sent.notice.event, sent.notice.msg, user.login);
  return { ...result, opId: done };
}
async function moveMany(ctx, user, opId2, body) {
  const kind = String(body.kind ?? "");
  if (!["sale", "writeoff", "receipt"].includes(kind)) throw bad("\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u0430\u044F \u043E\u043F\u0435\u0440\u0430\u0446\u0438\u044F");
  onlySale(user, kind);
  const items = body.items;
  if (!Array.isArray(items) || !items.length) throw bad("\u0421\u043F\u0438\u0441\u043E\u043A \u043F\u0443\u0441\u0442");
  if (items.length > 300) throw bad("\u0421\u043B\u0438\u0448\u043A\u043E\u043C \u043C\u043D\u043E\u0433\u043E \u043F\u043E\u0437\u0438\u0446\u0438\u0439 \u0437\u0430 \u0440\u0430\u0437, \u043C\u0430\u043A\u0441\u0438\u043C\u0443\u043C 300");
  const note = cleanNote(body.note);
  const source = kind === "sale" ? cleanSource(body.source) : null;
  const disc = kind === "sale" ? cleanDiscount(body.discount) : 0;
  const merged = /* @__PURE__ */ new Map();
  for (const it of items) {
    const id = normCode(it?.id);
    if (!id) throw bad("\u041F\u0443\u0441\u0442\u043E\u0439 \u043A\u043E\u0434 \u0432 \u0441\u043F\u0438\u0441\u043A\u0435");
    const c = cleanCount(it.count);
    const p = cleanPrice(it.price);
    if (isUntracked(id)) {
      if (kind !== "sale") throw bad(`${untrackedName(id)} \u0431\u0435\u0437 \u0443\u0447\u0451\u0442\u0430: \u0442\u043E\u043B\u044C\u043A\u043E \u043F\u0440\u043E\u0434\u0430\u0436\u0430. \u0423\u0431\u0435\u0440\u0438\u0442\u0435 \u0435\u0451 \u0438\u0437 \u043D\u0430\u043A\u043E\u043F\u0438\u0442\u0435\u043B\u044F.`);
      if (p == null) throw bad(`\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0446\u0435\u043D\u0443: ${untrackedName(id)}`);
      const key = `${id} ${p}`;
      const cur2 = merged.get(key);
      if (cur2) cur2.count += c;
      else merged.set(key, { id, count: c, price: p });
      continue;
    }
    const cur = merged.get(id);
    if (cur) {
      cur.count += c;
      if (p != null) cur.price = p;
    } else merged.set(id, { id, count: c, price: p });
  }
  const list2 = [...merged.values()];
  const certCode = kind === "sale" ? normCert(body.cert) : "";
  if (body.cert && kind === "sale" && certCode.length !== 12) throw bad("\u041A\u043E\u0434 \u0441\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442\u0430 \u2014 12 \u0431\u0443\u043A\u0432 \u0438 \u0446\u0438\u0444\u0440");
  const sent = { notice: null };
  const { result, opId: done } = await runOp(ctx, user, opId2, "moves", { kind, list: list2, note, source, ...disc ? { discount: disc } : {}, ...certCode ? { cert: certCode } : {} }, async (t2) => {
    sent.notice = null;
    const recs = await getRecs(t2.tx, [...new Set(list2.map((x3) => x3.id))]);
    const prev = /* @__PURE__ */ new Map();
    for (const x3 of list2) if (isUntracked(x3.id) && !recs.has(x3.id)) {
      recs.set(x3.id, untrackedRec(x3.id, t2.now));
      prev.set(x3.id, null);
    }
    const full = [];
    const lines = list2.map((x3) => {
      const r = recs.get(x3.id);
      if (!r) throw notFound(`\u041F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430 ${x3.id} \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430`);
      let price = null;
      if (kind === "sale") {
        price = x3.price ?? r.price;
        if (price == null) throw bad(`\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0446\u0435\u043D\u0443 \u043F\u0440\u043E\u0434\u0430\u0436\u0438: ${recName(r)}`);
      }
      full.push(price);
      if (price != null && disc) price = discounted(price, disc);
      return { recordId: x3.id, kind, delta: kind === "receipt" ? x3.count : -x3.count, price, note, source };
    });
    const { opLines } = applyMoves(t2, recs, lines, { prev });
    t2.op = { kind, receipt: true, source, note, lines: disc ? opLines.map((l, i) => ({ ...l, disc, full: full[i] })) : opLines };
    const copies = list2.reduce((a, x3) => a + x3.count, 0);
    const sum = lines.reduce((a, l) => a + Math.abs(l.delta) * (l.price || 0), 0);
    const before = disc ? lines.reduce((a, l, i) => a + Math.abs(l.delta) * (full[i] || 0), 0) : sum;
    const cert = certCode ? await redeem(t2, certCode, sum) : null;
    if (kind === "sale" && source) {
      const sl = list2.map((x3, i) => {
        const r = recs.get(x3.id);
        return { id: x3.id, artist: r.artist, album: r.album, count: x3.count, price: lines[i].price || 0 };
      });
      sent.notice = saleNotice(source, sl, sum, user.name, t2.opId);
    }
    return { receipt: t2.opId, positions: list2.length, copies, sum, ...disc ? { discount: disc, before } : {}, ...cert ? { cert, to_pay: sum - cert.used } : {} };
  });
  if (sent.notice) await notifyEvent(ctx, sent.notice.event, sent.notice.msg, user.login);
  return { ...result, opId: done };
}
async function appliedStocktakes(ctx) {
  const rows = await ctx.db.select(T.stocktakes);
  return rows.filter((r) => r.status === "applied").map((r) => {
    let codes = [];
    try {
      codes = JSON.parse(String(r.summary || "{}")).codes || [];
    } catch {
    }
    return { status: String(r.status), finished_at: r.finished_at ?? null, box: r.box || null, codes };
  });
}
function undoCheck(ctx, m, rec, returned, sts) {
  if (!rec) throw notFound("\u041F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
  if (m.kind === "import" || m.kind === "stocktake") throw bad("\u042D\u0442\u0443 \u043E\u043F\u0435\u0440\u0430\u0446\u0438\u044E \u043E\u0442\u043C\u0435\u043D\u0438\u0442\u044C \u043D\u0435\u043B\u044C\u0437\u044F");
  if (m.kind === "transfer") throw bad("\u041F\u0435\u0440\u0435\u0432\u043E\u0434 \u043E\u0442\u043C\u0435\u043D\u044F\u0435\u0442\u0441\u044F \u043E\u0431\u0440\u0430\u0442\u043D\u044B\u043C \u043F\u0435\u0440\u0435\u0432\u043E\u0434\u043E\u043C: \xAB\u0415\u0449\u0451\xBB \u2192 \xAB\u041F\u0435\u0440\u0435\u0432\u043E\u0434 \u041A\u0430\u043D\u0430\u0432\u043A\u0430 \u2194 \u0421\u0442\u0435\u0440\u0435\u043E\u0434\u0435\u043B\u043E\xBB");
  if (ctx.clock() - Date.parse(m.created_at) > DAY2) throw bad("\u041E\u0442\u043C\u0435\u043D\u0438\u0442\u044C \u043C\u043E\u0436\u043D\u043E \u0442\u043E\u043B\u044C\u043A\u043E \u043E\u043F\u0435\u0440\u0430\u0446\u0438\u0438 \u0437\u0430 \u043F\u043E\u0441\u043B\u0435\u0434\u043D\u0438\u0435 \u0441\u0443\u0442\u043A\u0438. \u0414\u043B\u044F \u043F\u043E\u043A\u0443\u043F\u0430\u0442\u0435\u043B\u044F \u043E\u0444\u043E\u0440\u043C\u0438\u0442\u0435 \u0432\u043E\u0437\u0432\u0440\u0430\u0442.");
  if (m.kind === "sale" && returned > 0) throw bad("\u041F\u043E \u044D\u0442\u043E\u0439 \u043F\u0440\u043E\u0434\u0430\u0436\u0435 \u0443\u0436\u0435 \u0431\u044B\u043B \u0432\u043E\u0437\u0432\u0440\u0430\u0442. \u0421\u043D\u0430\u0447\u0430\u043B\u0430 \u043E\u0442\u043C\u0435\u043D\u0438\u0442\u0435 \u0432\u043E\u0437\u0432\u0440\u0430\u0442.");
  const later = sts.some((s) => s.finished_at && s.finished_at >= m.created_at && (!s.box || s.box === rec.box || s.codes.includes(rec.id)));
  if (later) throw bad("\u041F\u043E\u0441\u043B\u0435 \u044D\u0442\u043E\u0439 \u043E\u043F\u0435\u0440\u0430\u0446\u0438\u0438 \u0431\u044B\u043B\u0430 \u0440\u0435\u0432\u0438\u0437\u0438\u044F, \u043E\u0442\u043C\u0435\u043D\u044F\u0442\u044C \u043D\u0435\u043B\u044C\u0437\u044F. \u0418\u0441\u043F\u0440\u0430\u0432\u044C\u0442\u0435 \u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E \u0432\u0440\u0443\u0447\u043D\u0443\u044E.");
}
var activeReturns = (op, recordId) => op.returns.filter((r) => r.record_id === recordId && !r.cancelled_by).reduce((a, r) => a + r.count, 0);
function opStatus(op) {
  const active = op.lines.filter((l) => !l.cancelled_by).length;
  return active === 0 ? "cancelled" : active < op.lines.length ? "partial" : "done";
}
async function undoMovement(ctx, user, opId2, mid) {
  onlySale(user, "undo");
  const { result } = await runOp(ctx, user, opId2, "undo.movement", { mid }, async (t2) => {
    const row = await t2.tx.get(T.movements, { id: String(mid) });
    if (!row) throw notFound("\u041E\u043F\u0435\u0440\u0430\u0446\u0438\u044F \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
    const m = mvFromRow(row);
    if (m.cancels) throw bad("\u042D\u0442\u043E \u0443\u0436\u0435 \u043E\u0442\u043C\u0435\u043D\u0430 \u0434\u0440\u0443\u0433\u043E\u0439 \u043E\u043F\u0435\u0440\u0430\u0446\u0438\u0438");
    const op = await getOp(t2.tx, m.op_id);
    const line = op?.lines.find((l) => l.mid === m.id);
    if (!op || !line) throw bad("\u042D\u0442\u0443 \u043E\u043F\u0435\u0440\u0430\u0446\u0438\u044E \u043E\u0442\u043C\u0435\u043D\u0438\u0442\u044C \u043D\u0435\u043B\u044C\u0437\u044F");
    if (line.cancelled_by) throw conflict("\u042D\u0442\u0430 \u043E\u043F\u0435\u0440\u0430\u0446\u0438\u044F \u0443\u0436\u0435 \u043E\u0442\u043C\u0435\u043D\u0435\u043D\u0430");
    const recs = await getRecs(t2.tx, [m.record_id]);
    const sts = await appliedStocktakes(ctx);
    undoCheck(ctx, m, recs.get(m.record_id), m.kind === "sale" ? activeReturns(op, m.record_id) : 0, sts);
    let sale = null;
    if (m.kind === "return" && m.return_of) {
      sale = await getOp(t2.tx, m.return_of);
    }
    const { movements, opLines } = applyMoves(t2, recs, [{
      recordId: m.record_id,
      kind: m.kind,
      delta: -m.delta,
      price: m.price,
      cost: m.cost,
      source: m.source || null,
      cancels: m.id,
      returnOf: m.return_of,
      note: "\u041E\u0442\u043C\u0435\u043D\u0430: " + (KIND_RU[m.kind] || m.kind).toLowerCase(),
      statsAt: Date.parse(m.created_at)
    }]);
    const cm = movements[0];
    const lines = op.lines.map((l) => l.mid === m.id ? { ...l, cancelled_by: cm.id } : l);
    const upd = { ...op, lines };
    upd.status = opStatus(upd);
    t2.extraOps.push(upd);
    if (sale) t2.extraOps.push({ ...sale, returns: sale.returns.map((r) => r.mid === m.id ? { ...r, cancelled_by: cm.id } : r) });
    t2.op = { kind: "undo", ref: op.id, lines: opLines, note: "\u041E\u0442\u043C\u0435\u043D\u0430" };
    return { ok: true, qty: recs.get(m.record_id).qty };
  });
  return result;
}
async function undoReceipt(ctx, user, opId2, key) {
  onlySale(user, "undo");
  const { result } = await runOp(ctx, user, opId2, "undo.receipt", { key }, async (t2) => {
    const op = await getOp(t2.tx, String(key));
    if (!op || !op.lines.length) throw notFound("\u0427\u0435\u043A \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
    if (op.kind === "return" || op.kind === "undo") throw bad("\u042D\u0442\u043E\u0442 \u0447\u0435\u043A \u043E\u0442\u043C\u0435\u043D\u0438\u0442\u044C \u043D\u0435\u043B\u044C\u0437\u044F");
    const active = op.lines.filter((l) => !l.cancelled_by);
    if (!active.length) throw conflict("\u0427\u0435\u043A \u0443\u0436\u0435 \u043E\u0442\u043C\u0435\u043D\u0451\u043D");
    const recs = await getRecs(t2.tx, active.map((l) => l.record_id));
    const sts = await appliedStocktakes(ctx);
    for (const l of active) undoCheck(ctx, { kind: l.kind, created_at: op.created_at }, recs.get(l.record_id), l.kind === "sale" ? activeReturns(op, l.record_id) : 0, sts);
    const { movements, opLines } = applyMoves(t2, recs, active.map((l) => ({
      recordId: l.record_id,
      kind: l.kind,
      delta: -l.delta,
      price: l.price,
      cost: l.cost ?? null,
      source: op.source || null,
      cancels: l.mid,
      note: "\u041E\u0442\u043C\u0435\u043D\u0430 \u0447\u0435\u043A\u0430",
      statsAt: Date.parse(op.created_at)
    })));
    const byMid = new Map(active.map((l, i) => [l.mid, movements[i].id]));
    const upd = { ...op, lines: op.lines.map((l) => byMid.has(l.mid) ? { ...l, cancelled_by: byMid.get(l.mid) } : l) };
    upd.status = opStatus(upd);
    t2.extraOps.push(upd);
    t2.op = { kind: "undo", ref: op.id, lines: opLines, note: "\u041E\u0442\u043C\u0435\u043D\u0430 \u0447\u0435\u043A\u0430" };
    const cert = op.result?.cert;
    if (cert && active.length === op.lines.length) await refund(t2, cert.code, cert.used);
    return { ok: true, lines: active.length };
  });
  return result;
}
async function getReceipt(ctx, key) {
  let op = await getOp(ctx.db, String(key));
  if (op && op.kind === "return" && op.ref) op = await getOp(ctx.db, op.ref);
  if (!op || !op.lines.length || op.kind === "undo") throw notFound("\u0427\u0435\u043A \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  const recs = await getRecs(ctx.db, [.../* @__PURE__ */ new Set([...op.lines.map((l) => l.record_id), ...op.returns.map((r) => r.record_id)])]);
  let canUndo = true, why = "";
  try {
    const active2 = op.lines.filter((l) => !l.cancelled_by);
    if (!active2.length) throw bad("\u0427\u0435\u043A \u043E\u0442\u043C\u0435\u043D\u0451\u043D");
    const sts = await appliedStocktakes(ctx);
    for (const l of active2) undoCheck(ctx, { kind: l.kind, created_at: op.created_at }, recs.get(l.record_id), l.kind === "sale" ? activeReturns(op, l.record_id) : 0, sts);
  } catch (e) {
    canUndo = false;
    why = e.message;
  }
  const isSale = op.kind === "sale";
  const items = op.lines.map((l) => {
    const r = recs.get(l.record_id);
    const count = Math.abs(l.delta);
    const returned = isSale ? activeReturns(op, l.record_id) : 0;
    const cancelled = !!l.cancelled_by;
    return {
      mid: l.mid,
      ...r ? summary(r) : { id: l.record_id, artist: "", album: "" },
      id: l.record_id,
      count,
      price: l.price,
      full: l.full ?? null,
      sum: isSale && !cancelled ? count * (l.price || 0) : 0,
      returned,
      cancelled,
      returnable: isSale && !cancelled ? Math.max(0, count - returned) : 0
    };
  });
  const active = op.returns.filter((r) => !r.cancelled_by);
  const total = items.reduce((a, x3) => a + x3.sum, 0);
  const back = active.reduce((a, r) => a + r.count * (r.price || 0), 0);
  const source = isSale ? cleanSource(op.source) : null;
  return {
    key: op.id,
    kind: op.kind,
    kind_name: KIND_RU[op.kind] || op.kind,
    status: op.status,
    date: op.created_at,
    user: op.user_name || op.user_login || "",
    source,
    source_name: source ? SOURCES[source] : "",
    note: op.note || "",
    items,
    discount: op.lines.find((l) => l.disc)?.disc || 0,
    cert: op.result?.cert || null,
    total: { count: items.filter((x3) => !x3.cancelled).reduce((a, x3) => a + x3.count, 0), sum: total, returned: back, net: total - back },
    returns: op.returns.map((r) => ({
      id: r.mid,
      op: r.op,
      record_id: r.record_id,
      artist: recs.get(r.record_id)?.artist || "",
      count: r.count,
      price: r.price,
      date: r.at,
      user: r.user,
      note: r.note,
      cancelled: !!r.cancelled_by
    })),
    canUndo,
    why
  };
}

// src/server/domain/excel.ts
import ExcelJS from "exceljs";
var XL_MONEY = '#,##0 "\u20BD"';
var xlDate = (s, tz) => {
  const ms = Date.parse(s);
  return new Date(ms + tzOffsetMin(ms, tz) * 6e4);
};
function tableSheet(wb, name2, columns, rows, { money = [], date = [] } = {}) {
  const ws = wb.addWorksheet(name2);
  ws.columns = columns;
  rows.forEach((r) => ws.addRow(r));
  for (const k of money) ws.getColumn(k).numFmt = XL_MONEY;
  for (const k of date) ws.getColumn(k).numFmt = "dd.mm.yyyy hh:mm";
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: "frozen", ySplit: 1 }];
  if (rows.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
  return ws;
}
var releaseCols = [
  { header: "\u041A\u043E\u0434", key: "record_id", width: 11 },
  { header: "\u0427\u044C\u0451", key: "owner_name", width: 12 },
  { header: "\u0418\u0441\u043F\u043E\u043B\u043D\u0438\u0442\u0435\u043B\u044C", key: "artist", width: 26 },
  { header: "\u0410\u043B\u044C\u0431\u043E\u043C", key: "album", width: 30 },
  { header: "\u041B\u0435\u0439\u0431\u043B", key: "label", width: 18 },
  { header: "\u041A\u0430\u0442. \u043D\u043E\u043C\u0435\u0440", key: "catno", width: 14 },
  { header: "\u0413\u043E\u0434", key: "year", width: 7 },
  { header: "\u0421\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435", key: "condition", width: 10 }
];
var discogsLink = (x3) => x3.discogs_id ? `https://www.discogs.com/release/${x3.discogs_id}` : "";
var toBytes = async (wb) => new Uint8Array(await wb.xlsx.writeBuffer());
async function salesXlsx(ctx, q) {
  const rep = await salesReport(ctx, q);
  const tz = ctx.cfg.tz;
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("\u0418\u0442\u043E\u0433\u0438");
  ws.columns = [{ width: 28 }, { width: 12 }, { width: 16 }];
  ws.addRow([`\u041F\u0440\u043E\u0434\u0430\u0436\u0438 \u0441 ${ruDay(rep.from)} \u043F\u043E ${ruDay(rep.to)}${rep.owner ? ", " + OWNERS[rep.owner] : ""}`]).font = { bold: true, size: 14 };
  ws.addRow([]);
  const head2 = (...t2) => {
    const r = ws.addRow(t2);
    r.font = { bold: true };
    r.eachCell((c) => {
      c.border = { bottom: { style: "thin" } };
    });
  };
  head2("", "\u0428\u0442\u0443\u043A", "\u0421\u0443\u043C\u043C\u0430");
  ws.addRow(["\u0412\u0441\u0435\u0433\u043E", rep.total.count, rep.total.sum]).font = { bold: true };
  ws.addRow(["\u041F\u0440\u043E\u0434\u0430\u0436 (\u0447\u0435\u043A\u043E\u0432)", rep.total.receipts]);
  if (rep.total.returns.count) ws.addRow(["\u0412\u043E\u0437\u0432\u0440\u0430\u0442\u044B (\u0443\u0436\u0435 \u0432\u044B\u0447\u0442\u0435\u043D\u044B)", rep.total.returns.count, rep.total.returns.sum]);
  ws.addRow(["\u0421\u0440\u0435\u0434\u043D\u0438\u0439 \u0447\u0435\u043A", null, rep.total.receipts ? Math.round(rep.total.sum / rep.total.receipts) : 0]);
  if (rep.total.profit_sum) {
    ws.addRow(["\u0417\u0430\u043A\u0443\u043F\u043A\u0430 \u043F\u0440\u043E\u0434\u0430\u043D\u043D\u043E\u0433\u043E", null, rep.total.cost]);
    ws.addRow(["\u041F\u0440\u0438\u0431\u044B\u043B\u044C", null, rep.total.profit]).font = { bold: true };
    if (rep.total.no_cost) ws.addRow([`\u0411\u0435\u0437 \u0437\u0430\u043A\u0443\u043F\u043A\u0438 ${rep.total.no_cost} \u0448\u0442. \u2014 \u0432 \u043F\u0440\u0438\u0431\u044B\u043B\u044C \u043D\u0435 \u0432\u043E\u0448\u043B\u0438`]).font = { italic: true, color: { argb: "FF666666" } };
  }
  ws.addRow([]);
  head2("\u0427\u044C\u0438 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438", "\u0428\u0442\u0443\u043A", "\u0421\u0443\u043C\u043C\u0430");
  rep.byOwner.forEach((x3) => ws.addRow([x3.name, x3.count, x3.sum]));
  ws.addRow([]);
  head2("\u0413\u0434\u0435 \u043F\u0440\u043E\u0434\u0430\u043B\u0438", "\u0428\u0442\u0443\u043A", "\u0421\u0443\u043C\u043C\u0430");
  rep.bySource.forEach((x3) => ws.addRow([x3.name, x3.count, x3.sum]));
  ws.addRow([]);
  head2("\u041A\u0442\u043E \u043F\u0440\u043E\u0434\u0430\u043B", "\u0428\u0442\u0443\u043A", "\u0421\u0443\u043C\u043C\u0430");
  rep.byUser.forEach((x3) => ws.addRow([x3.user, x3.count, x3.sum]));
  ws.addRow([]);
  head2("\u041F\u043E \u0434\u043D\u044F\u043C", "\u0428\u0442\u0443\u043A", "\u0421\u0443\u043C\u043C\u0430");
  rep.byDay.forEach((x3) => ws.addRow([ruDay(x3.day), x3.count, x3.sum]));
  ws.getColumn(3).numFmt = XL_MONEY;
  tableSheet(wb, "\u041F\u0440\u043E\u0434\u0430\u0436\u0438", [
    { header: "\u0414\u0430\u0442\u0430", key: "date", width: 17 },
    { header: "\u041E\u043F\u0435\u0440\u0430\u0446\u0438\u044F", key: "kind_name", width: 10 },
    ...releaseCols,
    { header: "\u0428\u0442\u0443\u043A", key: "count", width: 7 },
    { header: "\u0426\u0435\u043D\u0430", key: "price", width: 10 },
    { header: "\u0421\u0443\u043C\u043C\u0430", key: "sum", width: 11 },
    { header: "\u0417\u0430\u043A\u0443\u043F\u043A\u0430", key: "cost", width: 10 },
    { header: "\u041F\u0440\u0438\u0431\u044B\u043B\u044C", key: "profit", width: 11 },
    { header: "\u0413\u0434\u0435", key: "source_name", width: 11 },
    { header: "\u041A\u0442\u043E", key: "user", width: 16 },
    { header: "\u041A\u043E\u043C\u043C\u0435\u043D\u0442\u0430\u0440\u0438\u0439", key: "note", width: 26 },
    { header: "Discogs", key: "discogs", width: 38 }
  ], rep.items.map((it) => ({ ...it, date: xlDate(it.date, tz), discogs: discogsLink(it) })), { money: ["price", "sum", "cost", "profit"], date: ["date"] });
  return { name: `kanavka-sales-${rep.from}_${rep.to}${rep.owner ? "-" + rep.owner : ""}.xlsx`, body: await toBytes(wb) };
}
async function movesXlsx(ctx, q) {
  const rep = await movesReport(ctx, q);
  const tz = ctx.cfg.tz;
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("\u0418\u0442\u043E\u0433\u0438");
  ws.columns = [{ width: 22 }, { width: 12 }, { width: 10 }, { width: 10 }, { width: 14 }, { width: 10 }, { width: 13 }, { width: 12 }];
  ws.addRow([`\u0414\u0432\u0438\u0436\u0435\u043D\u0438\u0435 \u0442\u043E\u0432\u0430\u0440\u0430 \u0441 ${ruDay(rep.from)} \u043F\u043E ${ruDay(rep.to)}${rep.owner ? ", " + OWNERS[rep.owner] : ""}`]).font = { bold: true, size: 14 };
  ws.addRow([]);
  ws.addRow(["", "\u041D\u0430 \u043D\u0430\u0447\u0430\u043B\u043E", "\u041F\u0440\u0438\u0445\u043E\u0434", "\u041F\u0440\u043E\u0434\u0430\u043D\u043E", "\u0412\u044B\u0440\u0443\u0447\u043A\u0430", "\u0421\u043F\u0438\u0441\u0430\u043D\u043E", "\u041A\u043E\u0440\u0440\u0435\u043A\u0442\u0438\u0440\u043E\u0432\u043A\u0438", "\u041D\u0430 \u043A\u043E\u043D\u0435\u0446"]).font = { bold: true };
  rep.byOwner.forEach((x3) => ws.addRow([x3.name, x3.start, x3.receipt, x3.sold, x3.revenue, x3.writeoff, x3.adjust, x3.end]));
  const t2 = rep.totals;
  ws.addRow(["\u0412\u0441\u0435\u0433\u043E", t2.start, t2.receipt, t2.sold, t2.revenue, t2.writeoff, t2.adjust, t2.end]).font = { bold: true };
  ws.getColumn(5).numFmt = XL_MONEY;
  ws.addRow([]);
  ws.addRow(["\u041E\u0441\u0442\u0430\u0442\u043A\u0438 \u2014 \u0432 \u044D\u043A\u0437\u0435\u043C\u043F\u043B\u044F\u0440\u0430\u0445. \u041F\u0440\u043E\u0434\u0430\u043D\u043E \u2014 \u0437\u0430 \u0432\u044B\u0447\u0435\u0442\u043E\u043C \u0432\u043E\u0437\u0432\u0440\u0430\u0442\u043E\u0432. \u041A\u043E\u0440\u0440\u0435\u043A\u0442\u0438\u0440\u043E\u0432\u043A\u0438 \u2014 \u0438\u0441\u043F\u0440\u0430\u0432\u043B\u0435\u043D\u0438\u044F \u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u0430 \u0438 \u0440\u0435\u0432\u0438\u0437\u0438\u0438, \u0441\u043E \u0437\u043D\u0430\u043A\u043E\u043C."]).font = { italic: true, color: { argb: "FF666666" } };
  tableSheet(wb, "\u0414\u0432\u0438\u0436\u0435\u043D\u0438\u044F", [
    { header: "\u0414\u0430\u0442\u0430", key: "date", width: 17 },
    ...releaseCols,
    { header: "\u041E\u043F\u0435\u0440\u0430\u0446\u0438\u044F", key: "kind_name", width: 14 },
    { header: "\u0418\u0437\u043C\u0435\u043D\u0435\u043D\u0438\u0435", key: "delta", width: 10 },
    { header: "\u041E\u0441\u0442\u0430\u0442\u043E\u043A \u043F\u043E\u0441\u043B\u0435", key: "balance", width: 13 },
    { header: "\u0426\u0435\u043D\u0430", key: "price", width: 10 },
    { header: "\u0421\u0443\u043C\u043C\u0430", key: "sum", width: 11 },
    { header: "\u0413\u0434\u0435 \u043F\u0440\u043E\u0434\u0430\u043B\u0438", key: "source_name", width: 12 },
    { header: "\u041A\u0442\u043E", key: "user", width: 16 },
    { header: "\u041A\u043E\u043C\u043C\u0435\u043D\u0442\u0430\u0440\u0438\u0439", key: "note", width: 26 },
    { header: "Discogs", key: "discogs", width: 38 }
  ], rep.items.map((it) => ({ ...it, date: xlDate(it.date, tz), discogs: discogsLink(it) })), { money: ["price", "sum"], date: ["date"] });
  tableSheet(wb, "\u041E\u0431\u043E\u0440\u043E\u0442 \u043F\u043E \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430\u043C", [
    { header: "\u041A\u043E\u0434", key: "id", width: 11 },
    { header: "\u0427\u044C\u0451", key: "owner_name", width: 12 },
    { header: "\u0418\u0441\u043F\u043E\u043B\u043D\u0438\u0442\u0435\u043B\u044C", key: "artist", width: 26 },
    { header: "\u0410\u043B\u044C\u0431\u043E\u043C", key: "album", width: 30 },
    { header: "\u041B\u0435\u0439\u0431\u043B", key: "label", width: 24 },
    { header: "\u0413\u043E\u0434", key: "year", width: 7 },
    { header: "\u041D\u0430 \u043D\u0430\u0447\u0430\u043B\u043E", key: "start", width: 10 },
    { header: "\u041F\u0440\u0438\u0445\u043E\u0434", key: "receipt", width: 9 },
    { header: "\u041F\u0440\u043E\u0434\u0430\u043D\u043E", key: "sold", width: 9 },
    { header: "\u0412\u044B\u0440\u0443\u0447\u043A\u0430", key: "revenue", width: 12 },
    { header: "\u0421\u043F\u0438\u0441\u0430\u043D\u043E", key: "writeoff", width: 9 },
    { header: "\u041A\u043E\u0440\u0440\u0435\u043A\u0442\u0438\u0440\u043E\u0432\u043A\u0438", key: "adjust", width: 13 },
    { header: "\u041D\u0430 \u043A\u043E\u043D\u0435\u0446", key: "end", width: 10 }
  ], rep.turnover, { money: ["revenue"] });
  return { name: `kanavka-movement-${rep.from}_${rep.to}${rep.owner ? "-" + rep.owner : ""}.xlsx`, body: await toBytes(wb) };
}
async function exportXlsx(ctx) {
  const tz = ctx.cfg.tz;
  const [recs, moves] = await Promise.all([allRecs(ctx.db), movementsBetween(ctx.db, 0, null)]);
  const byId = new Map(recs.map((r) => [r.id, r]));
  const wb = new ExcelJS.Workbook();
  tableSheet(wb, "\u041F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438", [
    { header: "ID", key: "id", width: 11 },
    { header: "\u0427\u044C\u0451", key: "owner_name", width: 12 },
    { header: "\u0418\u0441\u043F\u043E\u043B\u043D\u0438\u0442\u0435\u043B\u044C", key: "artist", width: 28 },
    { header: "\u0410\u043B\u044C\u0431\u043E\u043C", key: "album", width: 36 },
    { header: "\u0413\u043E\u0434", key: "year", width: 7 },
    { header: "\u0416\u0430\u043D\u0440", key: "genre", width: 22 },
    { header: "\u0421\u0442\u0438\u043B\u044C", key: "style", width: 26 },
    { header: "\u0421\u0442\u0440\u0430\u043D\u0430", key: "country", width: 12 },
    { header: "\u0421\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435", key: "condition", width: 10 },
    { header: "\u041A\u043E\u043B-\u0432\u043E", key: "qty", width: 8 },
    { header: "\u0426\u0435\u043D\u0430", key: "price", width: 9 },
    { header: "\u0417\u0430\u043A\u0443\u043F\u043A\u0430", key: "cost", width: 9 },
    { header: "\u042F\u0449\u0438\u043A", key: "box", width: 7 },
    { header: "\u041B\u0435\u0439\u0431\u043B", key: "label", width: 26 },
    { header: "\u0428\u0442\u0440\u0438\u0445\u043A\u043E\u0434", key: "barcode", width: 16 },
    { header: "Discogs", key: "discogs", width: 40 },
    { header: "\u0417\u0430\u043C\u0435\u0442\u043A\u0438", key: "notes", width: 30 },
    { header: "\u0412 \u0430\u0440\u0445\u0438\u0432\u0435", key: "arch", width: 10 },
    { header: "\u0424\u043E\u0440\u043C\u0430\u0442", key: "media", width: 8 }
  ], recs.sort((a, b) => a.id.localeCompare(b.id)).map((r) => ({
    ...r,
    owner_name: OWNERS[ownerOf(r.id)],
    barcode: (r.barcodes || []).join(", "),
    discogs: discogsLink(r),
    arch: r.archived ? "\u0434\u0430" : ""
  })));
  tableSheet(wb, "\u0414\u0432\u0438\u0436\u0435\u043D\u0438\u044F", [
    { header: "\u0414\u0430\u0442\u0430", key: "date", width: 17 },
    { header: "ID", key: "record_id", width: 11 },
    { header: "\u0418\u0441\u043F\u043E\u043B\u043D\u0438\u0442\u0435\u043B\u044C", key: "artist", width: 26 },
    { header: "\u0410\u043B\u044C\u0431\u043E\u043C", key: "album", width: 32 },
    { header: "\u041E\u043F\u0435\u0440\u0430\u0446\u0438\u044F", key: "kind", width: 18 },
    { header: "\u0418\u0437\u043C\u0435\u043D\u0435\u043D\u0438\u0435", key: "delta", width: 10 },
    { header: "\u041E\u0441\u0442\u0430\u0442\u043E\u043A \u043F\u043E\u0441\u043B\u0435", key: "qty_after", width: 13 },
    { header: "\u0426\u0435\u043D\u0430", key: "price", width: 9 },
    { header: "\u0413\u0434\u0435", key: "source", width: 10 },
    { header: "\u041A\u0442\u043E", key: "user", width: 16 },
    { header: "\u041A\u043E\u043C\u043C\u0435\u043D\u0442\u0430\u0440\u0438\u0439", key: "note", width: 30 },
    { header: "\u041D\u043E\u043C\u0435\u0440 \u0437\u0430\u043F\u0438\u0441\u0438", key: "id", width: 38 }
  ], moves.map((m) => {
    const r = byId.get(m.record_id);
    return {
      ...m,
      date: xlDate(m.created_at, tz),
      artist: r?.artist ?? "",
      album: r?.album ?? "",
      kind: kindName(m),
      user: m.user_name || m.user_login || "",
      source: MONEY_KINDS.includes(m.kind) ? SOURCES[sourceOf(m)] : ""
    };
  }), { date: ["date"] });
  const today = new Date(ctx.clock() + tzOffsetMin(ctx.clock(), tz) * 6e4).toISOString().slice(0, 10);
  return { name: `kanavka-${today}.xlsx`, body: await toBytes(wb) };
}

// src/server/domain/stocktake.ts
init_schema();
init_db();
var json3 = (s, d) => {
  try {
    return s == null ? d : JSON.parse(String(s));
  } catch {
    return d;
  }
};
var stFromRow = (r) => ({
  id: String(r.id),
  name: String(r.name ?? ""),
  box: r.box || null,
  status: r.status || "open",
  started_by: String(r.started_by ?? ""),
  started_by_name: String(r.started_by_name ?? ""),
  started_at: String(r.started_at ?? ""),
  finished_at: r.finished_at ?? null,
  scan_total: Number(r.scan_total ?? 0),
  summary: json3(r.summary, null),
  legacy_id: r.legacy_id ?? null
});
var stToRow = (s) => ({ ...s, summary: s.summary ? JSON.stringify(s.summary) : null });
var pub = (s) => {
  const { summary: sm, ...rest } = s;
  const { codes, ...short2 } = sm || {};
  void codes;
  return { ...rest, scans: s.scan_total, summary: sm ? short2 : null };
};
async function mustSt(r, id) {
  const row = await r.get(T.stocktakes, { id: String(id) });
  if (!row) throw notFound("\u0420\u0435\u0432\u0438\u0437\u0438\u044F \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430");
  return stFromRow(row);
}
async function listStocktakes(ctx) {
  const all = (await ctx.db.scanAll(T.stocktakes)).map(stFromRow).sort((a, b) => a.id < b.id ? 1 : -1);
  return all.slice(0, 50).map(pub);
}
async function createStocktake(ctx, user, opId2, body) {
  const box = body.box != null && String(body.box).trim() ? String(body.box).trim().slice(0, 40) : null;
  const { result } = await runOp(ctx, user, opId2, "stocktake.create", { box, name: body.name ?? null }, async (t2) => {
    const name2 = String(body.name ?? "").trim().slice(0, 100) || `${box ? `\u042F\u0449\u0438\u043A ${box}` : "\u0412\u0435\u0441\u044C \u043C\u0430\u0433\u0430\u0437\u0438\u043D"}, ${ruDay(localDay(t2.now, ctx.cfg.tz))}`;
    const st = {
      id: t2.mid(),
      name: name2,
      box,
      status: "open",
      started_by: user.login,
      started_by_name: user.name,
      started_at: t2.iso,
      finished_at: null,
      scan_total: 0,
      summary: null,
      legacy_id: null
    };
    t2.tx.upsert(T.stocktakes, stToRow(st));
    return pub(st);
  });
  return result;
}
var scanRow = (r) => ({
  id: String(r.id),
  code: String(r.code),
  box: r.box || null,
  user: String(r.user_name ?? r.user_login ?? ""),
  user_login: String(r.user_login ?? ""),
  created_at: String(r.created_at)
});
async function getStocktake(ctx, id, since) {
  const st = await mustSt(ctx.db, id);
  let recent;
  if (since) {
    recent = (await ctx.db.select(T.scans, { where: [["stocktake_id", "=", st.id], ["id", ">", String(since)]], order: [["id", "desc"]], limit: 200 })).map(scanRow);
  } else {
    recent = (await ctx.db.select(T.scans, { where: [["stocktake_id", "=", st.id]], order: [["id", "desc"]], limit: 30 })).map(scanRow);
  }
  return { ...pub(st), total: st.scan_total, recent };
}
var countFromRow = (r) => ({ code: String(r.code), count: Number(r.count ?? 0), scans: json3(r.scans, []) });
var countToRow = (stId, c) => ({ stocktake_id: stId, code: c.code, count: c.count, scans: JSON.stringify(c.scans) });
async function scan(ctx, user, opId2, id, body) {
  const code = normCode(body.code);
  if (!code) throw bad("\u041F\u0443\u0441\u0442\u043E\u0439 \u043A\u043E\u0434");
  if (code.length > 40) throw bad("\u0421\u043B\u0438\u0448\u043A\u043E\u043C \u0434\u043B\u0438\u043D\u043D\u044B\u0439 \u043A\u043E\u0434");
  const rec = await getRec(ctx.db, code);
  const { result } = await runOp(ctx, user, opId2, "stocktake.scan", { id, code, box: body.box ?? null }, async (t2) => {
    const st = await mustSt(t2.tx, id);
    if (st.status !== "open") throw bad("\u0420\u0435\u0432\u0438\u0437\u0438\u044F \u0443\u0436\u0435 \u0437\u0430\u043A\u0440\u044B\u0442\u0430");
    const box = body.box != null && String(body.box).trim() ? String(body.box).trim().slice(0, 40) : st.box;
    const cRow = await t2.tx.get(T.counts, { stocktake_id: st.id, code });
    const c = cRow ? countFromRow(cRow) : { code, count: 0, scans: [] };
    const scanId = t2.mid();
    c.count += 1;
    c.scans.push([scanId, box]);
    t2.tx.upsert(T.scans, { stocktake_id: st.id, id: scanId, code, box, user_login: user.login, user_name: user.name, created_at: t2.iso });
    t2.tx.upsert(T.counts, countToRow(st.id, c));
    t2.tx.upsert(T.stocktakes, stToRow({ ...st, scan_total: st.scan_total + 1 }));
    const warnings = [];
    if (!rec) warnings.push("\u041A\u043E\u0434 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D \u0432 \u0431\u0430\u0437\u0435");
    else {
      if (box && rec.box && rec.box !== box) warnings.push(`\u041F\u043E \u0431\u0430\u0437\u0435 \u043B\u0435\u0436\u0438\u0442 \u0432 \u044F\u0449\u0438\u043A\u0435 ${rec.box}`);
      if (c.count > rec.qty) warnings.push(`\u041E\u0442\u0441\u043A\u0430\u043D\u0438\u0440\u043E\u0432\u0430\u043D\u043E ${c.count}, \u043F\u043E \u0431\u0430\u0437\u0435 ${rec.qty}`);
    }
    return { scanId, code, count: c.count, record: rec ? summary(rec) : null, warnings, total: st.scan_total + 1 };
  });
  return result;
}
async function unscan(ctx, user, opId2, id, scanId) {
  const { result } = await runOp(ctx, user, opId2, "stocktake.unscan", { id, scanId }, async (t2) => {
    const st = await mustSt(t2.tx, id);
    if (st.status !== "open") throw bad("\u0420\u0435\u0432\u0438\u0437\u0438\u044F \u0443\u0436\u0435 \u0437\u0430\u043A\u0440\u044B\u0442\u0430");
    const sRow = await t2.tx.get(T.scans, { stocktake_id: st.id, id: String(scanId) });
    if (!sRow) throw notFound("\u0421\u043A\u0430\u043D \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D (\u0432\u043E\u0437\u043C\u043E\u0436\u043D\u043E, \u0435\u0433\u043E \u0443\u0436\u0435 \u0443\u0434\u0430\u043B\u0438\u043B\u0438)");
    const code = String(sRow.code);
    const cRow = await t2.tx.get(T.counts, { stocktake_id: st.id, code });
    const c = cRow ? countFromRow(cRow) : { code, count: 1, scans: [] };
    c.scans = c.scans.filter(([sid]) => sid !== String(scanId));
    c.count = Math.max(0, c.count - 1);
    t2.tx.delete(T.scans, { stocktake_id: st.id, id: String(scanId) });
    if (c.count) t2.tx.upsert(T.counts, countToRow(st.id, c));
    else t2.tx.delete(T.counts, { stocktake_id: st.id, code });
    t2.tx.upsert(T.stocktakes, stToRow({ ...st, scan_total: Math.max(0, st.scan_total - 1) }));
    return { ok: true, code, count: c.count, total: Math.max(0, st.scan_total - 1) };
  });
  return result;
}
function buildReport(st, counts, records, during) {
  const counted = /* @__PURE__ */ new Map(), foundBox = /* @__PURE__ */ new Map(), lastScan = /* @__PURE__ */ new Map();
  for (const c of counts) {
    if (!c.count) continue;
    counted.set(c.code, c.count);
    const last = [...c.scans].sort((a, b) => a[0] < b[0] ? -1 : 1).pop();
    if (last) {
      lastScan.set(c.code, last[0]);
      if (last[1]) foundBox.set(c.code, last[1]);
    }
  }
  const recs = new Map(records.map((r) => [r.id, r]));
  const changes = during.filter((m) => m.kind !== "stocktake");
  const changeAfter = (code) => {
    const after = lastScan.get(code) || st.id;
    return changes.filter((m) => m.record_id === code && m.id > after).reduce((a, m) => a + m.delta, 0);
  };
  const scope = records.filter((r) => r.qty > 0 && (!st.box || r.box === st.box));
  const ids = new Set(scope.map((r) => r.id));
  const rows = scope.map((r) => ({ r, n: counted.get(r.id) || 0, own: true }));
  const unknown = [];
  for (const [c, n] of counted) {
    if (ids.has(c)) continue;
    const r = recs.get(c);
    if (r) rows.push({ r, n, own: false });
    else unknown.push({ code: c, count: n });
  }
  const out = {
    missing: [],
    surplus: [],
    moved: [],
    partial: [],
    ok: 0,
    unknown,
    codes: [...counted.keys()],
    scanCount: [...counted.values()].reduce((a, b) => a + b, 0)
  };
  for (const { r, n, own } of rows) {
    const shift = changeAfter(r.id);
    const eff = Math.max(0, n + shift);
    const item = { ...summary(r), expected: r.qty, counted: eff, scanned: n, during: shift, foundBox: foundBox.get(r.id) || null };
    const elsewhere = !own && !!st.box && !!r.box && r.box !== st.box && r.qty > 0;
    if (elsewhere && eff < r.qty) {
      out.partial.push(item);
      continue;
    }
    if (eff < r.qty) out.missing.push(item);
    else if (eff > r.qty) out.surplus.push(item);
    else out.ok++;
    if (n > 0 && item.foundBox && item.foundBox !== r.box) out.moved.push(item);
  }
  return out;
}
async function loadForReport(r, st, inTx = false) {
  const load = [
    () => pagedScan(r, T.counts, [["stocktake_id", "=", st.id]]).then((x3) => x3.map(countFromRow)),
    () => pagedScan(r, T.records).then((x3) => x3.map(fromRow)),
    () => r.select(T.movements, { where: [["id", ">=", uuidv7Floor(uuidv7Time(st.id) || Date.parse(st.started_at))]], order: [["id", "asc"]] }).then((x3) => x3.map(mvFromRow))
  ];
  if (inTx) {
    const counts2 = await load[0]();
    const records2 = await load[1]();
    const during2 = await load[2]();
    return { counts: counts2, records: records2, during: during2 };
  }
  const [counts, records, during] = await Promise.all([load[0](), load[1](), load[2]()]);
  return { counts, records, during };
}
async function report(ctx, id) {
  const st = await mustSt(ctx.db, id);
  const { counts, records, during } = await loadForReport(ctx.db, st);
  const { codes, scanCount, ...rep } = buildReport(st, counts, records, during);
  void codes;
  return { stocktake: pub(st), scanCount, ...rep };
}
async function applyStocktake(ctx, user, opId2, id, body) {
  requireOwner(user);
  const updateBoxes = body.updateBoxes !== false;
  const { result } = await runOp(ctx, user, opId2, "stocktake.apply", { id, updateBoxes }, async (t2) => {
    const st = await mustSt(t2.tx, id);
    if (st.status !== "open") throw bad("\u0420\u0435\u0432\u0438\u0437\u0438\u044F \u0443\u0436\u0435 \u0437\u0430\u043A\u0440\u044B\u0442\u0430");
    const { counts, records, during } = await loadForReport(t2.tx, st, true);
    const rep = buildReport(st, counts, records, during);
    const recs = new Map(records.map((r) => [r.id, r]));
    const prev = new Map(records.map((r) => [r.id, { ...r, barcodes: [...r.barcodes] }]));
    let moved = 0;
    if (updateBoxes) for (const it of rep.moved) {
      const r = recs.get(it.id);
      r.box = it.foundBox || r.box;
      writeRec(t2.tx, r, prev.get(r.id), t2.now);
      moved++;
    }
    const lines = [...rep.missing, ...rep.surplus].map((it) => ({
      recordId: it.id,
      kind: "stocktake",
      delta: it.counted - it.expected,
      note: st.name,
      stocktakeId: st.id
    })).filter((l) => l.delta !== 0);
    const { opLines } = lines.length ? applyMoves(t2, recs, lines, { prev }) : { opLines: [] };
    t2.op = { kind: "stocktake", note: st.name, lines: opLines };
    const summaryData = {
      changed: lines.length,
      moved,
      missing: rep.missing.length,
      surplus: rep.surplus.length,
      ok: rep.ok,
      unknown: rep.unknown.length,
      codes: rep.codes,
      scanCount: rep.scanCount
    };
    t2.tx.upsert(T.stocktakes, stToRow({ ...st, status: "applied", finished_at: t2.iso, summary: summaryData }));
    return { changed: lines.length, moved };
  });
  return result;
}
async function cancelStocktake(ctx, user, opId2, id) {
  requireOwner(user);
  const { result } = await runOp(ctx, user, opId2, "stocktake.cancel", { id }, async (t2) => {
    const st = await mustSt(t2.tx, id);
    if (st.status !== "open") throw bad("\u0420\u0435\u0432\u0438\u0437\u0438\u044F \u0443\u0436\u0435 \u0437\u0430\u043A\u0440\u044B\u0442\u0430");
    t2.tx.upsert(T.stocktakes, stToRow({ ...st, status: "cancelled", finished_at: t2.iso }));
    return { ok: true };
  });
  return result;
}

// src/server/domain/importer.ts
import crypto7 from "node:crypto";
import ExcelJS2 from "exceljs";
var MAX_FILE = 2 * 1024 * 1024;
var CHUNK = 200;
var FIELDS = {
  id: ["id", "\u0430\u0440\u0442\u0438\u043A\u0443\u043B", "\u043A\u043E\u0434", "\u0448\u0442\u0440\u0438\u0445\u043A\u043E\u0434", "barcode", "sku"],
  artist: ["\u0438\u0441\u043F\u043E\u043B\u043D\u0438\u0442\u0435\u043B\u044C", "artist", "\u0430\u0440\u0442\u0438\u0441\u0442", "\u0433\u0440\u0443\u043F\u043F\u0430"],
  album: ["\u0430\u043B\u044C\u0431\u043E\u043C", "album", "\u043D\u0430\u0437\u0432\u0430\u043D\u0438\u0435", "title", "\u0440\u0435\u043B\u0438\u0437"],
  year: ["\u0433\u043E\u0434", "year"],
  genre: ["\u0436\u0430\u043D\u0440", "genre"],
  style: ["\u0441\u0442\u0438\u043B\u044C", "\u0441\u0442\u0438\u043B\u0438", "style", "styles"],
  country: ["\u0441\u0442\u0440\u0430\u043D\u0430", "country"],
  condition: ["\u0441\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435", "condition", "\u0441\u043E\u0441\u0442.", "grade"],
  qty: ["\u043A\u043E\u043B-\u0432\u043E", "\u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E", "\u043A\u043E\u043B \u0432\u043E", "qty", "quantity", "\u0448\u0442", "\u0448\u0442."],
  price: ["\u0446\u0435\u043D\u0430", "price", "\u0441\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u044C"],
  cost: ["\u0437\u0430\u043A\u0443\u043F\u043A\u0430", "\u0446\u0435\u043D\u0430 \u0437\u0430\u043A\u0443\u043F\u043A\u0438", "\u0437\u0430\u043A\u0443\u043F\u043E\u0447\u043D\u0430\u044F \u0446\u0435\u043D\u0430", "\u0441\u0435\u0431\u0435\u0441\u0442\u043E\u0438\u043C\u043E\u0441\u0442\u044C", "cost"],
  box: ["\u044F\u0449\u0438\u043A", "box", "\u043C\u0435\u0441\u0442\u043E", "\u043F\u043E\u043B\u043A\u0430"]
};
var NAMES = { id: "ID", artist: "\u0418\u0441\u043F\u043E\u043B\u043D\u0438\u0442\u0435\u043B\u044C", album: "\u0410\u043B\u044C\u0431\u043E\u043C", year: "\u0413\u043E\u0434", genre: "\u0416\u0430\u043D\u0440", country: "\u0421\u0442\u0440\u0430\u043D\u0430", condition: "\u0421\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435", qty: "\u041A\u043E\u043B-\u0432\u043E", price: "\u0426\u0435\u043D\u0430", box: "\u042F\u0449\u0438\u043A" };
var OPTIONAL = ["style", "cost"];
var META = ["artist", "album", "year", "genre", "style", "country", "condition", "price", "cost", "box"];
function cellText(v) {
  if (v == null) return "";
  if (typeof v === "object") {
    const o = v;
    if (Array.isArray(o.richText)) return o.richText.map((t2) => t2.text).join("");
    if ("result" in o) return cellText(o.result);
    if ("error" in o) return "";
    if (o.text != null) return String(o.text);
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    return "";
  }
  return String(v);
}
var norm2 = (s) => cellText(s).toLowerCase().replace(/\s+/g, " ").trim();
function toInt(s) {
  const raw = cellText(s).trim();
  if (!raw) return void 0;
  const t2 = raw.replace(/[\s ]/g, "").replace(/(₽|руб\.?|р\.?)$/i, "").replace(",", ".");
  if (!/^-?\d+(\.\d+)?$/.test(t2)) return NaN;
  return Math.round(parseFloat(t2));
}
function toYear(v) {
  if (v instanceof Date) {
    const y = v.getUTCFullYear();
    return y > 1900 && y < 2100 ? y : null;
  }
  const t2 = cellText(v).trim();
  if (/^\d{4}(\.0+)?$/.test(t2)) {
    const y = Number(t2);
    return y > 1900 && y < 2100 ? Math.round(y) : null;
  }
  const m = /(?<![\d-])(19\d\d|20\d\d)(?![\d-])/.exec(t2);
  return m ? Number(m[1]) : null;
}
function checkZip(buf) {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length < 22 || b.readUInt32LE(0) !== 67324752) throw bad("\u041D\u0435 \u043F\u043E\u043B\u0443\u0447\u0438\u043B\u043E\u0441\u044C \u043F\u0440\u043E\u0447\u0438\u0442\u0430\u0442\u044C \u0444\u0430\u0439\u043B. \u041D\u0443\u0436\u0435\u043D Excel \u0432 \u0444\u043E\u0440\u043C\u0430\u0442\u0435 .xlsx");
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) if (b.readUInt32LE(i) === 101010256) {
    eocd = i;
    break;
  }
  if (eocd < 0) throw bad("\u0424\u0430\u0439\u043B \u043F\u043E\u0432\u0440\u0435\u0436\u0434\u0451\u043D: \u044D\u0442\u043E \u043D\u0435 \u043F\u043E\u0445\u043E\u0436\u0435 \u043D\u0430 Excel .xlsx");
  const entries = b.readUInt16LE(eocd + 10);
  let off = b.readUInt32LE(eocd + 16);
  if (entries > 2e3) throw bad("\u0412 \u0444\u0430\u0439\u043B\u0435 \u0441\u043B\u0438\u0448\u043A\u043E\u043C \u043C\u043D\u043E\u0433\u043E \u0447\u0430\u0441\u0442\u0435\u0439 \u2014 \u044D\u0442\u043E \u043D\u0435 \u043F\u043E\u0445\u043E\u0436\u0435 \u043D\u0430 \u043E\u0431\u044B\u0447\u043D\u0443\u044E \u0442\u0430\u0431\u043B\u0438\u0446\u0443");
  let total = 0;
  for (let i = 0; i < entries; i++) {
    if (off + 46 > b.length || b.readUInt32LE(off) !== 33639248) throw bad("\u0424\u0430\u0439\u043B \u043F\u043E\u0432\u0440\u0435\u0436\u0434\u0451\u043D: \u044D\u0442\u043E \u043D\u0435 \u043F\u043E\u0445\u043E\u0436\u0435 \u043D\u0430 Excel .xlsx");
    const size = b.readUInt32LE(off + 24);
    total += size;
    if (size === 4294967295 || size > 40 * 1024 * 1024 || total > 60 * 1024 * 1024) throw bad("\u0422\u0430\u0431\u043B\u0438\u0446\u0430 \u0441\u043B\u0438\u0448\u043A\u043E\u043C \u0431\u043E\u043B\u044C\u0448\u0430\u044F \u043F\u043E\u0441\u043B\u0435 \u0440\u0430\u0441\u043F\u0430\u043A\u043E\u0432\u043A\u0438. \u0420\u0430\u0437\u0431\u0435\u0439\u0442\u0435 \u0435\u0451 \u043D\u0430 \u0447\u0430\u0441\u0442\u0438.");
    off += 46 + b.readUInt16LE(off + 28) + b.readUInt16LE(off + 30) + b.readUInt16LE(off + 32);
  }
}
async function parse(buf) {
  if (!buf.length) throw bad("\u0424\u0430\u0439\u043B \u043F\u0443\u0441\u0442\u043E\u0439");
  if (buf.length > MAX_FILE) throw bad("\u0424\u0430\u0439\u043B \u0431\u043E\u043B\u044C\u0448\u0435 2 \u041C\u0411. \u0423\u0434\u0430\u043B\u0438\u0442\u0435 \u043B\u0438\u0448\u043D\u0438\u0435 \u043B\u0438\u0441\u0442\u044B \u0438 \u043A\u0430\u0440\u0442\u0438\u043D\u043A\u0438 \u0438\u043B\u0438 \u0440\u0430\u0437\u0431\u0435\u0439\u0442\u0435 \u0442\u0430\u0431\u043B\u0438\u0446\u0443.");
  checkZip(buf);
  const wb = new ExcelJS2.Workbook();
  try {
    await wb.xlsx.load(Buffer.from(buf));
  } catch {
    throw bad("\u041D\u0435 \u043F\u043E\u043B\u0443\u0447\u0438\u043B\u043E\u0441\u044C \u043F\u0440\u043E\u0447\u0438\u0442\u0430\u0442\u044C \u0444\u0430\u0439\u043B. \u041D\u0443\u0436\u0435\u043D Excel \u0432 \u0444\u043E\u0440\u043C\u0430\u0442\u0435 .xlsx");
  }
  const ws = wb.worksheets.find((w) => norm2(w.name) === "\u0431\u0434") || wb.worksheets[0];
  if (!ws) throw bad("\u0412 \u0444\u0430\u0439\u043B\u0435 \u043D\u0435\u0442 \u043B\u0438\u0441\u0442\u043E\u0432");
  if (ws.rowCount > 2e4) throw bad("\u0421\u043B\u0438\u0448\u043A\u043E\u043C \u043C\u043D\u043E\u0433\u043E \u0441\u0442\u0440\u043E\u043A (\u0431\u043E\u043B\u044C\u0448\u0435 20 000)");
  let headerRow = 0;
  let map = {};
  for (let r = 1; r <= Math.min(10, ws.rowCount); r++) {
    const m = {};
    ws.getRow(r).eachCell((cell, col) => {
      const h = norm2(cell.value);
      for (const [field, names] of Object.entries(FIELDS)) if (!(field in m) && names.includes(h)) m[field] = col;
    });
    if (m.id && m.artist) {
      headerRow = r;
      map = m;
      break;
    }
  }
  if (!headerRow) throw bad("\u041D\u0435 \u043D\u0430\u0448\u0451\u043B \u0437\u0430\u0433\u043E\u043B\u043E\u0432\u043A\u0438: \u043D\u0443\u0436\u043D\u044B \u043A\u0430\u043A \u043C\u0438\u043D\u0438\u043C\u0443\u043C \u0441\u0442\u043E\u043B\u0431\u0446\u044B \xABID\xBB \u0438 \xAB\u0418\u0441\u043F\u043E\u043B\u043D\u0438\u0442\u0435\u043B\u044C\xBB");
  const rows = [], skipped = [], warnings = [], seen = /* @__PURE__ */ new Set();
  let qtyDefaulted = 0;
  for (let r = headerRow + 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const get = (f) => map[f] ? row.getCell(map[f]).value : null;
    const rawId = cellText(get("id")).trim();
    const id = normCode(rawId);
    const artist = cellText(get("artist")).trim();
    if (!id && !artist) continue;
    if (!id) {
      skipped.push({ row: r, reason: "\u043D\u0435\u0442 ID", artist });
      continue;
    }
    if (!CODE_RE.test(id)) {
      skipped.push({ row: r, id: rawId, artist, reason: "\u043A\u043E\u0434 \u043D\u0435 \u043F\u043E\u0445\u043E\u0436 \u043D\u0430 \u043D\u0430\u043A\u043B\u0435\u0439\u043A\u0443: \u043D\u0443\u0436\u043D\u043E KN \u0438\u043B\u0438 SD \u0438 \u0446\u0438\u0444\u0440\u044B" });
      continue;
    }
    if (!artist) {
      skipped.push({ row: r, id, reason: "\u043D\u0435\u0442 \u0438\u0441\u043F\u043E\u043B\u043D\u0438\u0442\u0435\u043B\u044F" });
      continue;
    }
    if (seen.has(id)) {
      skipped.push({ row: r, id, reason: "ID \u043F\u043E\u0432\u0442\u043E\u0440\u044F\u0435\u0442\u0441\u044F" });
      continue;
    }
    let qty = toInt(get("qty"));
    if (qty === void 0) {
      qty = 1;
      qtyDefaulted++;
    }
    if (Number.isNaN(qty)) {
      skipped.push({ row: r, id, artist, reason: "\u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E \u2014 \u043D\u0435 \u0447\u0438\u0441\u043B\u043E" });
      continue;
    }
    if (qty < 0) {
      skipped.push({ row: r, id, artist, reason: "\u043E\u0442\u0440\u0438\u0446\u0430\u0442\u0435\u043B\u044C\u043D\u043E\u0435 \u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E" });
      continue;
    }
    if (qty > 1e4) {
      skipped.push({ row: r, id, artist, reason: "\u0441\u043B\u0438\u0448\u043A\u043E\u043C \u0431\u043E\u043B\u044C\u0448\u043E\u0435 \u043A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E" });
      continue;
    }
    let price = toInt(get("price"));
    if (Number.isNaN(price) || price != null && (price < 0 || price > 1e7)) {
      warnings.push({ row: r, id, reason: `\u0446\u0435\u043D\u0430 \xAB${cellText(get("price")).slice(0, 30)}\xBB \u043D\u0435 \u043F\u043E\u0445\u043E\u0436\u0430 \u043D\u0430 \u0446\u0435\u043D\u0443 \u0432 \u0440\u0443\u0431\u043B\u044F\u0445 \u2014 \u043E\u0441\u0442\u0430\u0432\u043B\u0435\u043D\u0430 \u043F\u0443\u0441\u0442\u043E\u0439` });
      price = void 0;
    }
    let cost = map.cost ? toInt(get("cost")) : void 0;
    if (Number.isNaN(cost) || cost != null && (cost < 0 || cost > 1e7)) {
      warnings.push({ row: r, id, reason: `\u0437\u0430\u043A\u0443\u043F\u043A\u0430 \xAB${cellText(get("cost")).slice(0, 30)}\xBB \u043D\u0435 \u043F\u043E\u0445\u043E\u0436\u0430 \u043D\u0430 \u0446\u0435\u043D\u0443 \u0432 \u0440\u0443\u0431\u043B\u044F\u0445 \u2014 \u043E\u0441\u0442\u0430\u0432\u043B\u0435\u043D\u0430 \u043F\u0443\u0441\u0442\u043E\u0439` });
      cost = void 0;
    }
    const long = [artist, cellText(get("album"))].some((s) => s.length > 300);
    if (long) {
      skipped.push({ row: r, id, artist: artist.slice(0, 60), reason: "\u0441\u043B\u0438\u0448\u043A\u043E\u043C \u0434\u043B\u0438\u043D\u043D\u044B\u0439 \u0442\u0435\u043A\u0441\u0442 \u0432 \u044F\u0447\u0435\u0439\u043A\u0435" });
      continue;
    }
    seen.add(id);
    rows.push({
      id,
      artist,
      album: cellText(get("album")).trim(),
      year: toYear(get("year")),
      genre: cellText(get("genre")).trim().slice(0, 200),
      style: cellText(get("style")).trim().slice(0, 300),
      country: cellText(get("country")).trim().slice(0, 100),
      condition: cellText(get("condition")).trim().slice(0, 50),
      qty,
      price: price ?? null,
      cost: cost ?? null,
      box: cellText(get("box")).trim().slice(0, 40)
    });
  }
  const missing = Object.keys(FIELDS).filter((f) => !map[f] && !OPTIONAL.includes(f)).map((f) => NAMES[f] || f);
  return { sheet: ws.name, headerRow, rows, skipped, warnings, qtyDefaulted, missingColumns: missing };
}
var empty = (v) => v == null || v === "";
function diff(rows, current) {
  const added = [], updated = [], qtyDiff = [];
  for (const r of rows) {
    const cur = current.get(r.id);
    if (!cur) {
      added.push(r.id);
      continue;
    }
    if (META.some((k) => !empty(r[k]) && (cur[k] ?? "") !== (r[k] ?? ""))) updated.push(r.id);
    if (cur.qty !== r.qty) qtyDiff.push({ id: r.id, app: cur.qty, file: r.qty });
  }
  return { added, updated, qtyDiff };
}
async function preview(ctx, buf) {
  const parsed = await parse(buf);
  const current = new Map((await allRecs(ctx.db)).map((r) => [r.id, r]));
  const d = diff(parsed.rows, current);
  return {
    sheet: parsed.sheet,
    total: parsed.rows.length,
    missingColumns: parsed.missingColumns,
    qtyDefaulted: parsed.qtyDefaulted,
    skipped: parsed.skipped.slice(0, 50),
    skippedCount: parsed.skipped.length,
    warnings: parsed.warnings.slice(0, 50),
    warningsCount: parsed.warnings.length,
    added: d.added.length,
    updated: d.updated.length,
    qtyDiff: d.qtyDiff.slice(0, 50),
    qtyDiffCount: d.qtyDiff.length,
    fileId: crypto7.createHash("sha256").update(buf).digest("hex").slice(0, 16)
  };
}
async function apply(ctx, user, opIdRaw, buf, setQty) {
  requireOwner(user);
  const opId2 = checkOpId(opIdRaw) || crypto7.randomUUID();
  const parsed = await parse(buf);
  const fileId = crypto7.createHash("sha256").update(buf).digest("hex").slice(0, 16);
  const stats2 = { added: 0, updated: 0, qtyChanged: 0, skipped: parsed.skipped.length, warnings: parsed.warnings.length, chunks: 0, replayed: 0 };
  for (let i = 0; i * CHUNK < parsed.rows.length; i++) {
    const part = parsed.rows.slice(i * CHUNK, (i + 1) * CHUNK);
    try {
      const r = await runOp(ctx, user, `${opId2}:${i}`, "import.chunk", { fileId, i, setQty }, (t2) => applyChunk(t2, part, setQty, user));
      stats2.added += r.result.added;
      stats2.updated += r.result.updated;
      stats2.qtyChanged += r.result.qtyChanged;
      stats2.chunks++;
      if (r.replayed) stats2.replayed++;
    } catch (e) {
      const done = i * CHUNK;
      if (done === 0) throw e;
      throw Object.assign(e, { message: `${e.message}. \u0417\u0430\u043F\u0438\u0441\u0430\u043D\u043E ${done} \u0441\u0442\u0440\u043E\u043A \u0438\u0437 ${parsed.rows.length}. \u041F\u043E\u0432\u0442\u043E\u0440\u0438\u0442\u0435 \u0438\u043C\u043F\u043E\u0440\u0442 \u044D\u0442\u043E\u0433\u043E \u0436\u0435 \u0444\u0430\u0439\u043B\u0430 \u2014 \u0443\u0436\u0435 \u0437\u0430\u043F\u0438\u0441\u0430\u043D\u043D\u043E\u0435 \u043D\u0435 \u0437\u0430\u0434\u0432\u043E\u0438\u0442\u0441\u044F.` });
    }
  }
  return stats2;
}
async function applyChunk(t2, part, setQty, user) {
  void user;
  const recs = await getRecs(t2.tx, part.map((r) => r.id));
  const counters = /* @__PURE__ */ new Map();
  for (const s of ["KN", "SD"]) counters.set(s, { cur: await seriesCounter(t2.tx, s), max: 0 });
  const res = { added: 0, updated: 0, qtyChanged: 0 };
  const lines = [];
  const prev = /* @__PURE__ */ new Map();
  for (const r of part) {
    const cur = recs.get(r.id);
    const ser = counters.get(ownerOf(r.id));
    ser.max = Math.max(ser.max, codeNumber(r.id) || 0);
    if (!cur) {
      const rec = {
        ...emptyRec(r.id, t2.now),
        artist: r.artist,
        album: r.album,
        year: r.year,
        genre: r.genre,
        style: r.style,
        country: r.country,
        condition: r.condition,
        price: r.price,
        cost: r.cost,
        box: r.box
      };
      recs.set(r.id, rec);
      prev.set(r.id, null);
      if (r.qty) lines.push({ recordId: r.id, kind: "import", delta: r.qty, note: "\u0418\u043C\u043F\u043E\u0440\u0442 \u0438\u0437 Excel" });
      writeRec(t2.tx, rec, null, t2.now);
      res.added++;
      continue;
    }
    prev.set(r.id, { ...cur, barcodes: [...cur.barcodes] });
    const next = { ...cur };
    for (const k of META) if (!empty(r[k])) next[k] = r[k];
    const metaChanged = META.some((k) => next[k] !== cur[k]);
    if (metaChanged) {
      Object.assign(cur, next);
      writeRec(t2.tx, cur, prev.get(r.id), t2.now);
      res.updated++;
    }
    if (setQty && cur.qty !== r.qty) {
      lines.push({ recordId: r.id, kind: "adjust", delta: r.qty - cur.qty, note: "\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E \u0438\u0437 Excel" });
      res.qtyChanged++;
    }
  }
  if (lines.length) {
    const { opLines } = applyMoves(t2, recs, lines, { prev });
    t2.op = { kind: "import", note: "\u0418\u043C\u043F\u043E\u0440\u0442 \u0438\u0437 Excel", lines: opLines };
  } else t2.op = { kind: "import", note: "\u0418\u043C\u043F\u043E\u0440\u0442 \u0438\u0437 Excel" };
  for (const [s, c] of counters) if (c.max) bumpSeries(t2.tx, s, c.max, c.cur);
  return res;
}

// src/server/domain/labels.ts
init_schema();
async function labels(ctx, rawIds) {
  const ids = (Array.isArray(rawIds) ? rawIds : []).slice(0, 300).map(normCode).filter(Boolean);
  const recs = await getRecs(ctx.db, ids);
  const rel = /* @__PURE__ */ new Map();
  const dids = [...new Set([...recs.values()].map((r) => r.discogs_id).filter((x3) => !!x3))];
  for (const row of await ctx.db.getMany(T.discogs, dids)) {
    try {
      rel.set(Number(row.id), JSON.parse(String(row.data)));
    } catch {
    }
  }
  const out = [];
  for (const id of ids) {
    const r = recs.get(id);
    if (!r) continue;
    const d = r.discogs_id ? rel.get(r.discogs_id) : void 0;
    const l = d?.labels?.[0];
    out.push({
      id: r.id,
      owner: ownerOf(r.id),
      owner_name: OWNERS[ownerOf(r.id)],
      artist: r.artist || "",
      album: r.album || "",
      year: r.year || d?.year || null,
      country: r.country || d?.country || "",
      genre: r.genre || "",
      style: r.style || (d?.styles ? d.styles.join(", ") : ""),
      condition: r.condition || "",
      price: r.price ?? null,
      label: l ? l.name : (r.label || "").split(",")[0].trim(),
      catno: l && l.catno && l.catno.toLowerCase() !== "none" ? l.catno : ((r.label || "").split(",")[1] || "").trim(),
      // на этикетке — коротко: LP, 2LP, 7"… (из карточки, иначе из Discogs)
      format: r.media || mediaOf(d?.formats) || ""
    });
  }
  return out;
}

// src/server/domain/transfer.ts
init_schema();
var otherSeries = (s) => s === "KN" ? "SD" : "KN";
var MAX = 200;
async function transferRecords(ctx, me, opId2, body) {
  requireOwner(me);
  const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map((x3) => normCode(x3)).filter(Boolean))];
  if (!ids.length) throw bad("\u0414\u043E\u0431\u0430\u0432\u044C\u0442\u0435 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u0434\u043B\u044F \u043F\u0435\u0440\u0435\u0432\u043E\u0434\u0430");
  if (ids.length > MAX) throw bad(`\u041D\u0435 \u0431\u043E\u043B\u044C\u0448\u0435 ${MAX} \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043E\u043A \u0437\u0430 \u0440\u0430\u0437`);
  const { result } = await runOp(ctx, me, opId2, "record.transfer", { ids }, async (t2) => {
    const recs = await getRecs(t2.tx, ids);
    for (const id of ids) {
      const r = recs.get(id);
      if (!r) throw notFound(`\u041F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430 ${id} \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430`);
      if (r.archived) throw bad(r.moved_to ? `${id} \u0443\u0436\u0435 \u043F\u0435\u0440\u0435\u0432\u0435\u0434\u0435\u043D\u0430: \u0442\u0435\u043F\u0435\u0440\u044C ${r.moved_to}` : `${id} \u0432 \u0430\u0440\u0445\u0438\u0432\u0435 \u2014 \u0441\u043D\u0430\u0447\u0430\u043B\u0430 \u0432\u0435\u0440\u043D\u0438\u0442\u0435 \u0435\u0451 \u0438\u0437 \u0430\u0440\u0445\u0438\u0432\u0430`);
    }
    const counters = /* @__PURE__ */ new Map();
    const target = /* @__PURE__ */ new Map();
    for (const id of ids) {
      const to = otherSeries(ownerOf(id));
      if (!counters.has(to)) {
        const m = await t2.tx.get(T.meta, { k: "series:" + to });
        const cur = Number(m?.v ?? 0);
        counters.set(to, { cur, n: cur });
      }
      const c = counters.get(to);
      let newId = "";
      for (let i = 0; i < 100; i++) {
        c.n++;
        const cand = formatCode(to, c.n);
        if (ids.includes(cand) || [...target.values()].includes(cand)) continue;
        if (!await t2.tx.get(T.records, { id: cand })) {
          newId = cand;
          break;
        }
      }
      if (!newId) throw new Error("\u041D\u0435 \u043D\u0430\u0448\u0451\u043B \u0441\u0432\u043E\u0431\u043E\u0434\u043D\u044B\u0439 \u043A\u043E\u0434 \u0441\u0435\u0440\u0438\u0438 " + to);
      target.set(id, newId);
    }
    const all = /* @__PURE__ */ new Map();
    const prev = /* @__PURE__ */ new Map();
    const lines = [];
    const pairs = [];
    for (const id of ids) {
      const old = recs.get(id);
      const newId = target.get(id);
      const from = ownerOf(id), to = ownerOf(newId);
      prev.set(id, { ...old, barcodes: [...old.barcodes] });
      prev.set(newId, null);
      const fresh = {
        ...old,
        id: newId,
        qty: 0,
        last_mv: null,
        barcodes: [...old.barcodes],
        moved_to: "",
        archived: false,
        archived_at: null,
        archived_by: null,
        created_at: t2.iso,
        notes: [old.notes, `\u041F\u0435\u0440\u0435\u0432\u0435\u0434\u0435\u043D\u0430 \u0438\u0437 ${OWNERS[from]}: ${id}`].filter(Boolean).join("\n").slice(0, 2e3)
      };
      Object.assign(old, { barcodes: [], moved_to: newId, archived: true, archived_at: t2.iso, archived_by: me.name });
      all.set(id, old);
      all.set(newId, fresh);
      if (old.qty > 0) {
        lines.push({ recordId: id, kind: "transfer", delta: -old.qty, note: `\u041F\u0435\u0440\u0435\u0432\u043E\u0434 \u0432 ${OWNERS[to]}: ${newId}` });
        lines.push({ recordId: newId, kind: "transfer", delta: old.qty, note: `\u041F\u0435\u0440\u0435\u0432\u043E\u0434 \u0438\u0437 ${OWNERS[from]}: ${id}` });
      }
      pairs.push({ from: id, to: newId, qty: old.qty });
    }
    const { opLines } = lines.length ? applyMoves(t2, all, lines, { prev }) : { opLines: [] };
    const moved = new Set(lines.map((l) => l.recordId));
    for (const id of ids) {
      const old = all.get(id), fresh = all.get(target.get(id));
      if (!moved.has(id)) writeRec(t2.tx, old, prev.get(id), t2.now);
      if (!moved.has(fresh.id)) writeRec(t2.tx, fresh, null, t2.now);
    }
    for (const [s, c] of counters) bumpSeries(t2.tx, s, c.n, c.cur);
    t2.op = { kind: "transfer", note: `\u041F\u0435\u0440\u0435\u0432\u043E\u0434 ${pairs.length} ${pairs.length === 1 ? "\u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438" : "\u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043E\u043A"} \u043C\u0435\u0436\u0434\u0443 \u041A\u0430\u043D\u0430\u0432\u043A\u043E\u0439 \u0438 \u0421\u0442\u0435\u0440\u0435\u043E\u0434\u0435\u043B\u043E\u043C`, lines: opLines };
    return { ok: true, moved: pairs, records: [...all.values()].map(summary) };
  });
  return result;
}

// src/server/domain/orders.ts
init_schema();
import { renderSVG } from "uqr";

// src/shared/order.ts
function deliveries(s, items) {
  if (items.length && items.every((x3) => x3.cert)) return ["digital"];
  const out = ["pickup"];
  if (s.on.pay && s.on.courier) out.push("courier");
  if (s.on.pay && s.on.ozon) out.push("ozon");
  return out;
}
var mustPayOnline = (delivery, items) => delivery !== "pickup" || items.some((x3) => x3.cert);
function quote(items, delivery, s) {
  const count = items.reduce((a, x3) => a + (x3.cert ? 0 : x3.qty), 0);
  const bulk = s.free_from > 0 && count >= s.free_from;
  const pct = delivery === "pickup" && bulk && s.on.pickup_discount && s.pickup_discount > 0 ? Math.min(90, Math.round(s.pickup_discount)) : 0;
  const lines = items.map((x3) => ({ ...x3, full: x3.price, price: x3.cert ? x3.price : discounted(x3.price, pct) }));
  const goods = lines.reduce((a, x3) => a + x3.price * x3.qty, 0);
  const before = lines.reduce((a, x3) => a + x3.full * x3.qty, 0);
  const free = bulk;
  let delivery_cost = 0, delivery_note = "";
  if (delivery === "courier") {
    delivery_cost = free ? 0 : Math.max(0, s.courier_price);
    delivery_note = free ? "\u0414\u043E\u0441\u0442\u0430\u0432\u043A\u0430 \u0431\u0435\u0441\u043F\u043B\u0430\u0442\u043D\u043E" : "";
  } else if (delivery === "ozon") delivery_note = free ? "\u0414\u043E\u0441\u0442\u0430\u0432\u043A\u0443 Ozon \u043E\u043F\u043B\u0430\u0447\u0438\u0432\u0430\u0435\u043C \u043C\u044B" : "\u0414\u043E\u0441\u0442\u0430\u0432\u043A\u0443 \u043E\u043F\u043B\u0430\u0447\u0438\u0432\u0430\u0435\u0442\u0435 \u0441\u0430\u043C\u0438 \u043F\u0440\u0438 \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u0438\u0438 \u0432 Ozon";
  const parts = {};
  for (const x3 of lines) {
    const o = x3.cert || !s.pay_sd ? "KN" : ownerOf(x3.id);
    parts[o] = (parts[o] || 0) + x3.price * x3.qty;
  }
  if (delivery_cost) {
    const o = parts.KN || !parts.SD ? "KN" : "SD";
    parts[o] = (parts[o] || 0) + delivery_cost;
  }
  return { lines, count, goods, discount_pct: pct, saved: before - goods, delivery_cost, delivery_note, total: goods + delivery_cost, parts };
}

// src/server/domain/max.ts
init_schema();
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import fs from "node:fs";
function loadCa(file) {
  if (!file) return void 0;
  try {
    const pem = fs.readFileSync(file, "utf8");
    return /-----BEGIN CERTIFICATE-----/.test(pem) ? [...tls.rootCertificates, pem] : void 0;
  } catch {
    return void 0;
  }
}
function httpsTransport(ca) {
  return (method, url, headers, body, timeoutMs) => new Promise((resolve, reject) => {
    const lib = url.startsWith("http:") ? http : https;
    const req = lib.request(url, { method, headers: { ...headers, ...body ? { "Content-Length": String(Buffer.byteLength(body)) } : {} }, ...ca ? { ca } : {} }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode || 0, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error(`MAX \u043D\u0435 \u043E\u0442\u0432\u0435\u0442\u0438\u043B \u0437\u0430 ${Math.round(timeoutMs / 1e3)} \u0441`), { code: "TIMEOUT" })));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}
function fetchTransport(f) {
  return async (method, url, headers, body, timeoutMs) => {
    const r = await f(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
    return { status: r.status, text: await r.text() };
  };
}
function maxErrorText(e) {
  const code = String(e?.code || "");
  const msg = String(e?.message || e);
  if (/CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|issuer/i.test(code + " " + msg)) {
    return "\u043D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u043F\u0440\u043E\u0432\u0435\u0440\u0438\u0442\u044C \u0441\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442 \u0441\u0435\u0440\u0432\u0435\u0440\u0430 MAX \u2014 \u043D\u0443\u0436\u0435\u043D \u0441\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442 \u041C\u0438\u043D\u0446\u0438\u0444\u0440\u044B: \u043F\u043E\u0432\u0442\u043E\u0440\u0438\u0442\u0435 ./kanavka.sh deploy (\u043E\u043D \u0435\u0433\u043E \u0441\u043A\u0430\u0447\u0430\u0435\u0442)";
  }
  return msg;
}
function createMax(o) {
  const send = o.transport || (o.fetch ? fetchTransport(o.fetch) : httpsTransport(loadCa(o.caFile || "")));
  const enabled = () => !!o.token;
  const call = async (method, path5, body, timeoutMs = 6e3) => {
    const r = await send(method, o.api + path5, { Authorization: o.token, ...body ? { "Content-Type": "application/json" } : {} }, body ? JSON.stringify(body) : void 0, timeoutMs);
    if (r.status === 401) throw Object.assign(new Error("MAX \u043E\u0442\u043A\u043B\u043E\u043D\u0438\u043B \u0442\u043E\u043A\u0435\u043D \u0431\u043E\u0442\u0430: \u043F\u0440\u043E\u0432\u0435\u0440\u044C\u0442\u0435 MAX_BOT_TOKEN \u0432 kanavka.env"), { status: 401 });
    if (r.status < 200 || r.status >= 300) throw Object.assign(new Error(`MAX \u043E\u0442\u0432\u0435\u0442\u0438\u043B ${r.status} ${r.text.slice(0, 200)}`), { status: r.status });
    try {
      return JSON.parse(r.text || "{}");
    } catch {
      return {};
    }
  };
  return {
    enabled,
    async send(text, to) {
      if (!enabled() || !to) return false;
      const q = to.startsWith("user:") ? `user_id=${encodeURIComponent(to.slice(5))}` : `chat_id=${encodeURIComponent(to)}`;
      try {
        await call("POST", `/messages?${q}`, { text: text.slice(0, 4e3), notify: true });
        return true;
      } catch (e) {
        o.log?.("MAX: \u0441\u043E\u043E\u0431\u0449\u0435\u043D\u0438\u0435 \u043D\u0435 \u043E\u0442\u043F\u0440\u0430\u0432\u043B\u0435\u043D\u043E \u2014 " + maxErrorText(e));
        return false;
      }
    },
    async me() {
      const r = await call("GET", "/me");
      return { username: String(r.username || ""), name: String(r.name || r.first_name || "") };
    },
    async updates(timeoutSec) {
      const r = await call("GET", `/updates?limit=100&timeout=${Math.max(0, Math.min(30, timeoutSec))}&types=bot_started,message_created`, void 0, (timeoutSec + 10) * 1e3);
      return Array.isArray(r.updates) ? r.updates : [];
    }
  };
}
var OWNER_KEY = "max_owner";
async function maxOwner(db) {
  const row = await db.get(T.meta, { k: OWNER_KEY });
  try {
    const v = row?.s ? JSON.parse(String(row.s)) : null;
    return v && Number(v.user_id) ? v : null;
  } catch {
    return null;
  }
}
async function maxRecipient(db, chat) {
  if (chat) return chat;
  const u = await maxOwner(db);
  return u ? "user:" + u.user_id : "";
}

// src/shared/seo.ts
var SITE = "\u041A\u0430\u043D\u0430\u0432\u043A\u0430";
var CITY = "\u0422\u043E\u043C\u0441\u043A";
var PAGES = {
  melodiya: {
    path: "/melodiya",
    title: "\u0421\u043E\u0432\u0435\u0442\u0441\u043A\u0438\u0435 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \xAB\u041C\u0435\u043B\u043E\u0434\u0438\u044F\xBB \u2014 \u043A\u0443\u043F\u0438\u0442\u044C \u0432 \u0422\u043E\u043C\u0441\u043A\u0435 | \u041A\u0430\u043D\u0430\u0432\u043A\u0430",
    h1: "\u041F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u0421\u0421\u0421\u0420 \u0438 \xAB\u041C\u0435\u043B\u043E\u0434\u0438\u044F\xBB",
    intro: "\xAB\u041C\u0435\u043B\u043E\u0434\u0438\u044F\xBB \u2014 \u0433\u043B\u0430\u0432\u043D\u0430\u044F \u0444\u0438\u0440\u043C\u0430 \u0433\u0440\u0430\u043C\u0437\u0430\u043F\u0438\u0441\u0438 \u0421\u0421\u0421\u0420. \u0421\u0442\u0430\u0440\u044B\u0435 \u0441\u043E\u0432\u0435\u0442\u0441\u043A\u0438\u0435 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u0432 \xAB\u041A\u0430\u043D\u0430\u0432\u043A\u0435\xBB \u043E\u043F\u0438\u0441\u044B\u0432\u0430\u0435\u043C \u0441\u0430\u043C\u0438: \u0443 \u043A\u0430\u0436\u0434\u043E\u0439 \u2014 \u043E\u0446\u0435\u043D\u043A\u0430 \u0434\u0438\u0441\u043A\u0430 \u0438 \u043A\u043E\u043D\u0432\u0435\u0440\u0442\u0430. \u0426\u0435\u043D\u044B \u2014 \u043D\u0430 \u0441\u0430\u0439\u0442\u0435, \u0431\u0440\u043E\u043D\u044C \u043D\u0430 \u0441\u0443\u0442\u043A\u0438, \u0437\u0430\u0431\u0440\u0430\u0442\u044C \u0438 \u043E\u043F\u043B\u0430\u0442\u0438\u0442\u044C \u2014 \u0432 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0435 \u0432 \u0422\u043E\u043C\u0441\u043A\u0435."
  },
  podarok: {
    path: "/podarok",
    title: "\u0412\u0438\u043D\u0438\u043B\u043E\u0432\u0430\u044F \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430 \u0432 \u043F\u043E\u0434\u0430\u0440\u043E\u043A \u2014 \u043A\u0443\u043F\u0438\u0442\u044C \u0432 \u0422\u043E\u043C\u0441\u043A\u0435 | \u041A\u0430\u043D\u0430\u0432\u043A\u0430",
    h1: "\u041F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430 \u0432 \u043F\u043E\u0434\u0430\u0440\u043E\u043A",
    intro: "\u041F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0443 \u043C\u043E\u0436\u043D\u043E \u043F\u043E\u0434\u0435\u0440\u0436\u0430\u0442\u044C \u0432 \u0440\u0443\u043A\u0430\u0445 \u0438 \u043F\u043E\u0441\u0442\u0430\u0432\u0438\u0442\u044C \u043D\u0430 \u043F\u043E\u043B\u043A\u0443 \u2014 \u043F\u043E\u044D\u0442\u043E\u043C\u0443 \u0435\u0451 \u043F\u0440\u0438\u044F\u0442\u043D\u043E \u0434\u0430\u0440\u0438\u0442\u044C. \u041D\u0435 \u0437\u043D\u0430\u0435\u0442\u0435, \u0447\u0442\u043E \u0435\u0441\u0442\u044C \u0432 \u043A\u043E\u043B\u043B\u0435\u043A\u0446\u0438\u0438? \u041D\u0430\u0447\u043D\u0438\u0442\u0435 \u0441 \u043F\u043E\u043F\u0443\u043B\u044F\u0440\u043D\u044B\u0445: \u044D\u0442\u0438 \u0430\u043B\u044C\u0431\u043E\u043C\u044B \u0447\u0430\u0449\u0435 \u0432\u0441\u0435\u0433\u043E \u0441\u043E\u0431\u0438\u0440\u0430\u044E\u0442 \u0438 \u0445\u043E\u0442\u044F\u0442 \u043D\u0430 Discogs. \u0422\u0440\u0435\u043A\u0438 \u043C\u043E\u0436\u043D\u043E \u043F\u043E\u0441\u043B\u0443\u0448\u0430\u0442\u044C \u0432 \u043A\u0430\u0440\u0442\u043E\u0447\u043A\u0435, \u0441\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435 \u043E\u043F\u0438\u0441\u044B\u0432\u0430\u0435\u043C \u0441\u0430\u043C\u0438."
  },
  kontakty: {
    path: "/kontakty",
    title: "\u041A\u043E\u043D\u0442\u0430\u043A\u0442\u044B \u0438 \u0441\u0430\u043C\u043E\u0432\u044B\u0432\u043E\u0437 \u2014 \u043C\u0430\u0433\u0430\u0437\u0438\u043D \u0432\u0438\u043D\u0438\u043B\u043E\u0432\u044B\u0445 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043E\u043A \xAB\u041A\u0430\u043D\u0430\u0432\u043A\u0430\xBB, \u0422\u043E\u043C\u0441\u043A",
    h1: "\u041A\u043E\u043D\u0442\u0430\u043A\u0442\u044B \u0438 \u0441\u0430\u043C\u043E\u0432\u044B\u0432\u043E\u0437",
    intro: ""
  },
  kassety: {
    path: "/kassety",
    title: "\u0410\u0443\u0434\u0438\u043E\u043A\u0430\u0441\u0441\u0435\u0442\u044B \u2014 \u043A\u0443\u043F\u0438\u0442\u044C \u0432 \u0422\u043E\u043C\u0441\u043A\u0435 | \u041A\u0430\u043D\u0430\u0432\u043A\u0430",
    h1: "\u0410\u0443\u0434\u0438\u043E\u043A\u0430\u0441\u0441\u0435\u0442\u044B",
    intro: "\u0410\u0443\u0434\u0438\u043E\u043A\u0430\u0441\u0441\u0435\u0442\u044B \u0432 \xAB\u041A\u0430\u043D\u0430\u0432\u043A\u0435\xBB: \u043E\u0440\u0438\u0433\u0438\u043D\u0430\u043B\u044C\u043D\u044B\u0435 \u0438\u0437\u0434\u0430\u043D\u0438\u044F \u0438 \u0440\u0435\u0434\u043A\u043E\u0441\u0442\u0438. \u0421\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435 \u043E\u043F\u0438\u0441\u044B\u0432\u0430\u0435\u043C \u0441\u0430\u043C\u0438, \u0446\u0435\u043D\u044B \u2014 \u043D\u0430 \u0441\u0430\u0439\u0442\u0435, \u0431\u0440\u043E\u043D\u044C \u043D\u0430 \u0441\u0443\u0442\u043A\u0438, \u0437\u0430\u0431\u0440\u0430\u0442\u044C \u0438 \u043E\u043F\u043B\u0430\u0442\u0438\u0442\u044C \u043C\u043E\u0436\u043D\u043E \u0432 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0435 \u0432 \u0422\u043E\u043C\u0441\u043A\u0435."
  },
  skupka: {
    path: "/skupka",
    title: "\u041F\u0440\u043E\u0434\u0430\u0442\u044C \u0432\u0438\u043D\u0438\u043B\u043E\u0432\u044B\u0435 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u0432 \u0422\u043E\u043C\u0441\u043A\u0435 \u2014 \u0441\u043A\u0443\u043F\u043A\u0430 \u0438 \u043E\u0446\u0435\u043D\u043A\u0430 | \u041A\u0430\u043D\u0430\u0432\u043A\u0430",
    h1: "\u041F\u043E\u043A\u0443\u043F\u0430\u0435\u043C \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438",
    intro: "\u041F\u043E\u043A\u0443\u043F\u0430\u0435\u043C \u0432\u0438\u043D\u0438\u043B\u043E\u0432\u044B\u0435 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u0438 \u043A\u043E\u043B\u043B\u0435\u043A\u0446\u0438\u0438 \u0432 \u0422\u043E\u043C\u0441\u043A\u0435: \u0437\u0430\u0440\u0443\u0431\u0435\u0436\u043D\u044B\u0435 \u0438\u0437\u0434\u0430\u043D\u0438\u044F, \u0441\u043E\u0432\u0435\u0442\u0441\u043A\u0443\u044E \xAB\u041C\u0435\u043B\u043E\u0434\u0438\u044E\xBB, \u0434\u0436\u0430\u0437, \u0440\u043E\u043A, \u044D\u043B\u0435\u043A\u0442\u0440\u043E\u043D\u0438\u043A\u0443. \u041F\u0440\u0438\u0448\u043B\u0438\u0442\u0435 \u0444\u043E\u0442\u043E \u0438\u043B\u0438 \u0441\u043F\u0438\u0441\u043E\u043A \u2014 \u043E\u0446\u0435\u043D\u0438\u043C \u0438 \u043D\u0430\u0437\u043E\u0432\u0451\u043C \u0446\u0435\u043D\u0443. \u0411\u043E\u043B\u044C\u0448\u0438\u0435 \u043A\u043E\u043B\u043B\u0435\u043A\u0446\u0438\u0438 \u0441\u043C\u043E\u0442\u0440\u0438\u043C \u043D\u0430 \u043C\u0435\u0441\u0442\u0435."
  },
  sertifikat: {
    path: "/sertifikat",
    title: "\u041F\u043E\u0434\u0430\u0440\u043E\u0447\u043D\u044B\u0439 \u0441\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442 \u043D\u0430 \u0432\u0438\u043D\u0438\u043B\u043E\u0432\u044B\u0435 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u2014 \u0422\u043E\u043C\u0441\u043A | \u041A\u0430\u043D\u0430\u0432\u043A\u0430",
    h1: "\u041F\u043E\u0434\u0430\u0440\u043E\u0447\u043D\u044B\u0439 \u0441\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442",
    intro: "\u041D\u0435 \u0437\u043D\u0430\u0435\u0442\u0435, \u043A\u0430\u043A\u0443\u044E \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0443 \u0432\u044B\u0431\u0440\u0430\u0442\u044C \u0432 \u043F\u043E\u0434\u0430\u0440\u043E\u043A? \u041F\u043E\u0434\u0430\u0440\u0438\u0442\u0435 \u0441\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442: \u043D\u043E\u043C\u0438\u043D\u0430\u043B \u0432\u044B\u0431\u0438\u0440\u0430\u0435\u0442\u0435 \u0441\u0430\u043C\u0438, \u043F\u043E\u043B\u0443\u0447\u0430\u0442\u0435\u043B\u044C \u0432\u044B\u0431\u0435\u0440\u0435\u0442 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u0432 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0435. \u041A\u043E\u0434 \u0441\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442\u0430 \u043F\u043E\u044F\u0432\u0438\u0442\u0441\u044F \u043D\u0430 \u0441\u0442\u0440\u0430\u043D\u0438\u0446\u0435 \u0437\u0430\u043A\u0430\u0437\u0430, \u043A\u0430\u043A \u0442\u043E\u043B\u044C\u043A\u043E \u043C\u044B \u043F\u043E\u0434\u0442\u0432\u0435\u0440\u0434\u0438\u043C \u043E\u043F\u043B\u0430\u0442\u0443."
  }
};
var PAGE_FEATURE = { kassety: "cassettes", skupka: "skupka", sertifikat: "cert" };
var pageOn = (k, on) => {
  const f = PAGE_FEATURE[k];
  return !f || on[f] && (f !== "cert" || on.pay);
};
var pageByPath = (p) => Object.keys(PAGES).find((k) => PAGES[k].path === p.replace(/\/+$/, "")) || null;
var HOME = {
  title: "\u0412\u0438\u043D\u0438\u043B\u043E\u0432\u044B\u0435 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u0432 \u0422\u043E\u043C\u0441\u043A\u0435 \u2014 \u043A\u0443\u043F\u0438\u0442\u044C \u0432 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0435 \xAB\u041A\u0430\u043D\u0430\u0432\u043A\u0430\xBB",
  h1: "\u0412\u0438\u043D\u0438\u043B\u043E\u0432\u044B\u0435 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u0432 \u0422\u043E\u043C\u0441\u043A\u0435"
};
function street(address) {
  return address.replace(/\b6\d{5}\b,?\s*/, "").replace(new RegExp(`^\\s*(\u0433\\.?\\s*)?${CITY}\\s*,?\\s*`, "i"), "").trim();
}
function fullAddress(address) {
  const a = address.trim();
  if (!a) return "";
  return new RegExp(CITY, "i").test(a) ? a : `${CITY}, ${a}`;
}
var mapUrl = (address) => "https://yandex.ru/maps/?text=" + encodeURIComponent(fullAddress(address) || CITY);
var isVinyl = (media) => !/^(CD|MC|кассет)/i.test(media || "LP");
var fmt2 = (r) => [r.year, r.media && r.media !== "LP" && isVinyl(r.media) ? r.media : ""].filter(Boolean).join(", ");
var what = (media) => isVinyl(media) ? "\u0432\u0438\u043D\u0438\u043B\u043E\u0432\u0430\u044F \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430" : isCassette(media) ? "\u0430\u0443\u0434\u0438\u043E\u043A\u0430\u0441\u0441\u0435\u0442\u0430" : media;
var cap = (x3) => x3.charAt(0).toUpperCase() + x3.slice(1);
function homeDescription(s) {
  const st = street(s.address);
  return `\u041C\u0430\u0433\u0430\u0437\u0438\u043D \u0432\u0438\u043D\u0438\u043B\u043E\u0432\u044B\u0445 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043E\u043A \u0432 \u0422\u043E\u043C\u0441\u043A\u0435: \u043D\u043E\u0432\u044B\u0435, \u0441\u0442\u0430\u0440\u044B\u0435 \u0438 \u0441\u043E\u0432\u0435\u0442\u0441\u043A\u0438\u0435 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \xAB\u041C\u0435\u043B\u043E\u0434\u0438\u044F\xBB. \u0426\u0435\u043D\u044B \u0438 \u0441\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435 \u043D\u0430 \u0441\u0430\u0439\u0442\u0435, \u0431\u0440\u043E\u043D\u044C \u043D\u0430 ${reserveText(RESERVE_HOURS)}${st ? `, \u0441\u0430\u043C\u043E\u0432\u044B\u0432\u043E\u0437 \u2014 ${st}` : ""}.`;
}
function recordTitle(r) {
  const f = fmt2(r);
  return `${r.artist}${r.album ? " \u2014 " + r.album : ""}${f ? ` (${f})` : ""}, ${what(r.media)} \u2014 \u043A\u0443\u043F\u0438\u0442\u044C \u0432 \u0422\u043E\u043C\u0441\u043A\u0435 | ${SITE}`;
}
function recordDescription(r, s) {
  const facts = [r.year, r.country, r.label.split(",")[0]?.trim()].filter(Boolean).join(", ");
  const head2 = `${cap(what(r.media))} ${r.artist}${r.album ? ` \xAB${r.album}\xBB` : ""}${facts ? ", " + facts : ""}${r.condition ? `, \u0441\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435 ${r.condition}` : ""}.`;
  if (r.sold) return `${head2} \u041F\u0440\u043E\u0434\u0430\u043D\u0430 \u2014 \u043F\u043E\u0441\u043C\u043E\u0442\u0440\u0438\u0442\u0435 \u0434\u0440\u0443\u0433\u0438\u0435 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u0432 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0435 \xAB${SITE}\xBB, \u0422\u043E\u043C\u0441\u043A.`;
  const st = street(s.address);
  return `${head2} ${rub(r.price)}, \u0432 \u043D\u0430\u043B\u0438\u0447\u0438\u0438 \u0432 \u0422\u043E\u043C\u0441\u043A\u0435 \u2014 \u0441\u0430\u043C\u043E\u0432\u044B\u0432\u043E\u0437${st ? " \u0441 " + st.replace(/^ул\.\s*/i, "") : ""}, \u0431\u0440\u043E\u043D\u044C \u043D\u0430 ${reserveText(RESERVE_HOURS)}.`;
}
function pageDescription(k, s) {
  const st = street(s.address);
  if (k === "melodiya") return `\u0421\u0442\u0430\u0440\u044B\u0435 \u0441\u043E\u0432\u0435\u0442\u0441\u043A\u0438\u0435 \u0432\u0438\u043D\u0438\u043B\u043E\u0432\u044B\u0435 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u0444\u0438\u0440\u043C\u044B \xAB\u041C\u0435\u043B\u043E\u0434\u0438\u044F\xBB \u0432 \u0422\u043E\u043C\u0441\u043A\u0435. \u0421\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435 \u043A\u0430\u0436\u0434\u043E\u0439 \u043E\u043F\u0438\u0441\u044B\u0432\u0430\u0435\u043C \u0441\u0430\u043C\u0438, \u0446\u0435\u043D\u044B \u043D\u0430 \u0441\u0430\u0439\u0442\u0435, \u0431\u0440\u043E\u043D\u044C \u043D\u0430 ${reserveText(RESERVE_HOURS)}${st ? `, \u0441\u0430\u043C\u043E\u0432\u044B\u0432\u043E\u0437 \u2014 ${st}` : ""}.`;
  if (k === "podarok") return `\u0412\u0438\u043D\u0438\u043B\u043E\u0432\u0430\u044F \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430 \u0432 \u043F\u043E\u0434\u0430\u0440\u043E\u043A \u043C\u0435\u043B\u043E\u043C\u0430\u043D\u0443: \u043F\u043E\u043F\u0443\u043B\u044F\u0440\u043D\u044B\u0435 \u0430\u043B\u044C\u0431\u043E\u043C\u044B \u0432 \u043D\u0430\u043B\u0438\u0447\u0438\u0438 \u0432 \u0422\u043E\u043C\u0441\u043A\u0435. \u041E\u0442\u043B\u043E\u0436\u0438\u043C \u043D\u0430 ${reserveText(RESERVE_HOURS)}, \u043E\u043F\u043B\u0430\u0442\u0430 \u043F\u0440\u0438 \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u0438\u0438 \u0432 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0435.`;
  if (k === "kassety") return `\u0410\u0443\u0434\u0438\u043E\u043A\u0430\u0441\u0441\u0435\u0442\u044B \u0432 \u0422\u043E\u043C\u0441\u043A\u0435: \u043E\u0440\u0438\u0433\u0438\u043D\u0430\u043B\u044C\u043D\u044B\u0435 \u0438\u0437\u0434\u0430\u043D\u0438\u044F \u0432 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0435 \xAB${SITE}\xBB. \u0426\u0435\u043D\u044B \u0438 \u0441\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435 \u043D\u0430 \u0441\u0430\u0439\u0442\u0435, \u0431\u0440\u043E\u043D\u044C \u043D\u0430 ${reserveText(RESERVE_HOURS)}${st ? `, \u0441\u0430\u043C\u043E\u0432\u044B\u0432\u043E\u0437 \u2014 ${st}` : ""}.`;
  if (k === "skupka") return `\u0421\u043A\u0443\u043F\u043A\u0430 \u0432\u0438\u043D\u0438\u043B\u043E\u0432\u044B\u0445 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043E\u043A \u0432 \u0422\u043E\u043C\u0441\u043A\u0435: \u043E\u0446\u0435\u043D\u0438\u043C \u043F\u043E \u0444\u043E\u0442\u043E \u0438\u043B\u0438 \u0441\u043F\u0438\u0441\u043A\u0443, \u0431\u043E\u043B\u044C\u0448\u0438\u0435 \u043A\u043E\u043B\u043B\u0435\u043A\u0446\u0438\u0438 \u0441\u043C\u043E\u0442\u0440\u0438\u043C \u043D\u0430 \u043C\u0435\u0441\u0442\u0435. \u041C\u0430\u0433\u0430\u0437\u0438\u043D \xAB${SITE}\xBB${st ? ", " + st : ""}.`;
  if (k === "sertifikat") return `\u041F\u043E\u0434\u0430\u0440\u043E\u0447\u043D\u044B\u0439 \u0441\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0430 \u0432\u0438\u043D\u0438\u043B\u043E\u0432\u044B\u0445 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043E\u043A \xAB${SITE}\xBB \u0432 \u0422\u043E\u043C\u0441\u043A\u0435: \u043D\u043E\u043C\u0438\u043D\u0430\u043B \u043D\u0430 \u0432\u044B\u0431\u043E\u0440, \u043A\u043E\u0434 \u043F\u0440\u0438\u0445\u043E\u0434\u0438\u0442 \u0441\u0440\u0430\u0437\u0443 \u043F\u043E\u0441\u043B\u0435 \u043E\u043F\u043B\u0430\u0442\u044B.`;
  return `\u041C\u0430\u0433\u0430\u0437\u0438\u043D \u0432\u0438\u043D\u0438\u043B\u043E\u0432\u044B\u0445 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043E\u043A \xAB${SITE}\xBB \u0432 \u0422\u043E\u043C\u0441\u043A\u0435${st ? ": " + st : ""}.${s.hours ? " " + s.hours.replace(/\.?$/, ".") : ""} \u0411\u0440\u043E\u043D\u044C \u043D\u0430 \u0441\u0430\u0439\u0442\u0435 \u043D\u0430 ${reserveText(RESERVE_HOURS)}, \u0441\u0430\u043C\u043E\u0432\u044B\u0432\u043E\u0437 \u0438 \u043E\u043F\u043B\u0430\u0442\u0430 \u0432 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0435.`;
}
var isSoviet = (r) => typeof r.mel === "boolean" ? r.mel : /мелоди|melodi/i.test(r.label || "") || /^(USSR|СССР)$/i.test((r.country || "").trim());
var DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
var DAY_RE = [
  [/^пн|^понед/i, 0],
  [/^вт/i, 1],
  [/^ср/i, 2],
  [/^чт|^четв/i, 3],
  [/^пт|^пятн/i, 4],
  [/^сб|^субб/i, 5],
  [/^вс|^воскр/i, 6]
];
var dayIdx = (w) => DAY_RE.find(([re]) => re.test(w.trim()))?.[1];
var hhmm = (h, m) => `${h.padStart(2, "0")}:${(m || "00").padStart(2, "0")}`;
function parseHours(text) {
  const out = [];
  const re = /([^\d]*?)(\d{1,2})(?:[.:](\d{2}))?\s*(?:до|[-–—])\s*(\d{1,2})(?:[.:](\d{2}))?/g;
  for (const m of String(text || "").matchAll(re)) {
    if (Number(m[2]) > 24 || Number(m[4]) > 24 || Number(m[3] || 0) > 59 || Number(m[5] || 0) > 59) continue;
    const days = m[1].replace(/^[\s,;.]+/, "").replace(/(^|\s)с\s*$/i, "").replace(/[\s:]+$/, "").trim();
    let list2 = [];
    if (!days || /ежедн|без выходн|каждый день/i.test(days)) list2 = [0, 1, 2, 3, 4, 5, 6];
    else {
      for (const chunk of days.split(/\s*,\s*|\s+и\s+/)) {
        const [a, b] = chunk.split(/\s*[-–—]\s*/);
        const x3 = dayIdx(a || ""), y = b != null ? dayIdx(b) : void 0;
        if (x3 == null) continue;
        if (y == null) list2.push(x3);
        else for (let i = x3; ; i = (i + 1) % 7) {
          list2.push(i);
          if (i === y) break;
        }
      }
    }
    if (!list2.length) continue;
    out.push({ "@type": "OpeningHoursSpecification", dayOfWeek: [...new Set(list2)].map((i) => DAYS[i]), opens: hhmm(m[2], m[3]), closes: hhmm(m[4], m[5]) });
  }
  return out;
}
function postalAddress(address) {
  const zip = /\b(6\d{5})\b/.exec(address)?.[1];
  return { "@type": "PostalAddress", streetAddress: street(address), addressLocality: CITY, ...zip ? { postalCode: zip } : {}, addressCountry: "RU" };
}
function storeLd(origin, s) {
  const hours = parseHours(s.hours);
  return {
    "@context": "https://schema.org",
    "@type": "MusicStore",
    "@id": origin + "/#store",
    name: SITE,
    description: "\u041C\u0430\u0433\u0430\u0437\u0438\u043D \u0432\u0438\u043D\u0438\u043B\u043E\u0432\u044B\u0445 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043E\u043A \u0432 \u0422\u043E\u043C\u0441\u043A\u0435",
    url: origin + "/",
    ...s.address ? { address: postalAddress(s.address), hasMap: mapUrl(s.address) } : {},
    ...s.phone ? { telephone: s.phone } : {},
    ...hours.length ? { openingHoursSpecification: hours } : {},
    ...s.telegram ? { sameAs: ["https://t.me/" + s.telegram] } : {},
    currenciesAccepted: "RUB"
  };
}
function productLd(origin, r, s) {
  const url = `${origin}/r/${encodeURIComponent(r.id)}`;
  const disc = (r.condition || "").split("/")[0].trim();
  const img = r.cover || r.thumb;
  return {
    "@context": "https://schema.org",
    "@type": "Product",
    name: `${r.artist}${r.album ? " \u2014 " + r.album : ""}`,
    sku: r.id,
    url,
    ...img ? { image: [img] } : {},
    description: recordDescription(r, s),
    category: "\u0412\u0438\u043D\u0438\u043B\u043E\u0432\u044B\u0435 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438",
    ...r.label ? { brand: { "@type": "Brand", name: r.label.split(",")[0].trim() } } : {},
    offers: {
      "@type": "Offer",
      url,
      priceCurrency: "RUB",
      ...r.price != null ? { price: String(r.price) } : {},
      availability: r.sold ? "https://schema.org/SoldOut" : "https://schema.org/InStock",
      ...disc ? { itemCondition: disc === "M" ? "https://schema.org/NewCondition" : "https://schema.org/UsedCondition" } : {},
      availableDeliveryMethod: "https://schema.org/OnSitePickup",
      availableAtOrFrom: { "@type": "MusicStore", "@id": origin + "/#store", name: SITE, ...s.address ? { address: postalAddress(s.address) } : {} },
      seller: { "@id": origin + "/#store" }
    }
  };
}
function breadcrumbsLd(items) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map(([name2, item], i) => ({ "@type": "ListItem", position: i + 1, name: name2, item }))
  };
}

// src/server/domain/ordermail.ts
var esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
function orderMail(kind, o, s, tz) {
  const until = new Intl.DateTimeFormat("ru-RU", { timeZone: tz, day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }).format(o.hold_ms);
  const link = s.url ? `${s.url}/order/${o.id}` : "";
  const shop2 = [s.address ? fullAddress(s.address) : "", s.hours].filter(Boolean).join(". ");
  const delivery = o.delivery === "pickup" ? `\u0421\u0430\u043C\u043E\u0432\u044B\u0432\u043E\u0437: ${shop2 || "\u043C\u0430\u0433\u0430\u0437\u0438\u043D \xAB\u041A\u0430\u043D\u0430\u0432\u043A\u0430\xBB"}` : o.delivery === "digital" ? "" : `${o.delivery_name}${o.address ? ": " + o.address : ""}`;
  const codes = o.items.filter((x3) => "code" in x3 && x3.code).map((x3) => `${x3.album}: ${x3.code}`);
  let subject = "", lead = [];
  if (kind === "new") {
    subject = `\u0417\u0430\u043A\u0430\u0437 \u2116${o.number} \u043F\u0440\u0438\u043D\u044F\u0442`;
    lead = o.pay ? [
      `\u0417\u0430\u043A\u0430\u0437 \u0436\u0434\u0451\u0442 \u043E\u043F\u043B\u0430\u0442\u044B \u0434\u043E ${until}. \u041A \u043E\u043F\u043B\u0430\u0442\u0435: ${rub(o.total)}.`,
      ...o.pay.parts.length > 1 ? ["\u041F\u043B\u0430\u0442\u0435\u0436\u0435\u0439 \u0434\u0432\u0430 \u2014 \u0443 \u043A\u0430\u0436\u0434\u043E\u0433\u043E \u0441\u0432\u043E\u044F \u0441\u0441\u044B\u043B\u043A\u0430 \u0438 \u0441\u0443\u043C\u043C\u0430:"] : [],
      ...o.pay.parts.map((p) => `${o.pay.parts.length > 1 ? p.name + ", " : ""}${rub(p.amount)}: ${p.url}`),
      "\u0421\u0443\u043C\u043C\u0443 \u0432\u0432\u0435\u0434\u0438\u0442\u0435 \u0432 \u043F\u0440\u0438\u043B\u043E\u0436\u0435\u043D\u0438\u0438 \u0431\u0430\u043D\u043A\u0430 \u0441\u0430\u043C\u0438, \u0432 \u043A\u043E\u043C\u043C\u0435\u043D\u0442\u0430\u0440\u0438\u0438 \u0443\u043A\u0430\u0436\u0438\u0442\u0435 \u043D\u043E\u043C\u0435\u0440 \u0437\u0430\u043A\u0430\u0437\u0430. \u041F\u043E\u0441\u043B\u0435 \u043E\u043F\u043B\u0430\u0442\u044B \u043D\u0430\u0436\u043C\u0438\u0442\u0435 \xAB\u042F \u043E\u043F\u043B\u0430\u0442\u0438\u043B\xBB \u043D\u0430 \u0441\u0442\u0440\u0430\u043D\u0438\u0446\u0435 \u0437\u0430\u043A\u0430\u0437\u0430 \u2014 \u043C\u044B \u043F\u0440\u043E\u0432\u0435\u0440\u0438\u043C \u043F\u043E\u0441\u0442\u0443\u043F\u043B\u0435\u043D\u0438\u0435 \u0438 \u043D\u0430\u043F\u0438\u0448\u0435\u043C."
    ] : [`\u041F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u043E\u0442\u043B\u043E\u0436\u0435\u043D\u044B \u0437\u0430 \u0432\u0430\u043C\u0438 \u0434\u043E ${until}. \u041E\u043F\u043B\u0430\u0442\u0430 \u2014 \u0432 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0435 \u043F\u0440\u0438 \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u0438\u0438.`];
  } else if (kind === "paid") {
    subject = `\u0417\u0430\u043A\u0430\u0437 \u2116${o.number}: \u043E\u043F\u043B\u0430\u0442\u0430 \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u0430`;
    lead = [
      "\u0421\u043F\u0430\u0441\u0438\u0431\u043E! \u041E\u043F\u043B\u0430\u0442\u0430 \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u0430.",
      ...codes.length ? ["\u0412\u0430\u0448 \u043F\u043E\u0434\u0430\u0440\u043E\u0447\u043D\u044B\u0439 \u0441\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442 (\u043A\u043E\u0434 \u043D\u0430\u0437\u043E\u0432\u0438\u0442\u0435 \u0438\u043B\u0438 \u043F\u043E\u043A\u0430\u0436\u0438\u0442\u0435 \u0432 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0435):", ...codes] : [],
      ...o.status === "paid" ? [o.delivery === "pickup" ? "\u0417\u0430\u043A\u0430\u0437 \u0436\u0434\u0451\u0442 \u0432\u0430\u0441 \u0432 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0435 \u2014 \u043D\u0430\u0437\u043E\u0432\u0438\u0442\u0435 \u043D\u043E\u043C\u0435\u0440 \u0437\u0430\u043A\u0430\u0437\u0430." : "\u0423\u043F\u0430\u043A\u0443\u0435\u043C \u0438 \u043E\u0442\u043F\u0440\u0430\u0432\u0438\u043C \u0432 \u0431\u043B\u0438\u0436\u0430\u0439\u0448\u0438\u0435 \u0434\u043D\u0438, \u043E \u043F\u0435\u0440\u0435\u0434\u0430\u0447\u0435 \u0432 \u0434\u043E\u0441\u0442\u0430\u0432\u043A\u0443 \u043D\u0430\u043F\u0438\u0448\u0435\u043C \u043E\u0442\u0434\u0435\u043B\u044C\u043D\u043E."] : []
    ];
  } else if (kind === "done") {
    subject = o.delivery === "pickup" ? `\u0417\u0430\u043A\u0430\u0437 \u2116${o.number} \u0432\u044B\u0434\u0430\u043D` : `\u0417\u0430\u043A\u0430\u0437 \u2116${o.number} \u043E\u0442\u043F\u0440\u0430\u0432\u043B\u0435\u043D`;
    lead = [o.delivery === "pickup" ? "\u0417\u0430\u043A\u0430\u0437 \u0432\u044B\u0434\u0430\u043D. \u0421\u043F\u0430\u0441\u0438\u0431\u043E, \u0447\u0442\u043E \u0432\u044B\u0431\u0440\u0430\u043B\u0438 \xAB\u041A\u0430\u043D\u0430\u0432\u043A\u0443\xBB!" : `\u0417\u0430\u043A\u0430\u0437 \u043F\u0435\u0440\u0435\u0434\u0430\u043D \u0432 \u0434\u043E\u0441\u0442\u0430\u0432\u043A\u0443${o.track ? `. \u041D\u043E\u043C\u0435\u0440 \u0434\u043B\u044F \u043E\u0442\u0441\u043B\u0435\u0436\u0438\u0432\u0430\u043D\u0438\u044F: ${o.track}` : ""}.`];
  } else {
    subject = `\u0417\u0430\u043A\u0430\u0437 \u2116${o.number} \u043E\u0442\u043C\u0435\u043D\u0451\u043D`;
    lead = ["\u0417\u0430\u043A\u0430\u0437 \u043E\u0442\u043C\u0435\u043D\u0451\u043D, \u0431\u0440\u043E\u043D\u044C \u0441\u043D\u044F\u0442\u0430. \u0415\u0441\u043B\u0438 \u044D\u0442\u043E \u043E\u0448\u0438\u0431\u043A\u0430 \u2014 \u043E\u0442\u0432\u0435\u0442\u044C\u0442\u0435 \u043D\u0430 \u044D\u0442\u043E \u043F\u0438\u0441\u044C\u043C\u043E."];
  }
  const items = o.items.map((x3) => `${x3.artist}${x3.cert ? " " : " \u2014 "}${x3.album}${x3.qty > 1 ? ` \xD7 ${x3.qty}` : ""} \u2014 ${rub(x3.price * x3.qty)}`);
  const sums = [
    o.discount_pct ? `\u0421\u043A\u0438\u0434\u043A\u0430 \u0437\u0430 \u0441\u0430\u043C\u043E\u0432\u044B\u0432\u043E\u0437 ${o.discount_pct}%: \u2212${rub(o.saved)}` : "",
    o.delivery_cost ? `\u0414\u043E\u0441\u0442\u0430\u0432\u043A\u0430: ${rub(o.delivery_cost)}` : o.delivery_note,
    `\u0418\u0442\u043E\u0433\u043E: ${rub(o.total)}`
  ].filter(Boolean);
  const contacts = [s.phone, s.telegram ? `Telegram: @${s.telegram}` : ""].filter(Boolean).join(", ");
  const blocks = [
    [`\u0417\u0434\u0440\u0430\u0432\u0441\u0442\u0432\u0443\u0439\u0442\u0435, ${o.name}!`],
    lead,
    ["\u0421\u043E\u0441\u0442\u0430\u0432 \u0437\u0430\u043A\u0430\u0437\u0430:", ...items, ...sums],
    [delivery].filter(Boolean),
    [link ? `\u0421\u0442\u0440\u0430\u043D\u0438\u0446\u0430 \u0437\u0430\u043A\u0430\u0437\u0430: ${link}` : ""].filter(Boolean),
    [`\u041C\u0430\u0433\u0430\u0437\u0438\u043D \u0432\u0438\u043D\u0438\u043B\u043E\u0432\u044B\u0445 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043E\u043A \xAB${SITE}\xBB${contacts ? ". " + contacts : ""}`]
  ].filter((b) => b.length);
  const text = blocks.map((b) => b.join("\n")).join("\n\n");
  const linkify = (l) => esc(l).replace(/(https:\/\/[^\s<]+)/g, '<a href="$1">$1</a>');
  const html = `<div style="font:16px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;color:#1d1d1f;max-width:560px">${blocks.map((b) => `<p style="margin:0 0 16px">${b.map(linkify).join("<br>")}</p>`).join("")}</div>`;
  return { subject, text, html };
}

// src/server/domain/orders.ts
var HOLD_MS = 30 * 6e4;
var PAID_HOLD_MS = 14 * 864e5;
var RESERVE_HOLD_MS = RESERVE_HOURS * 36e5;
var holdFor = (payMode) => payMode === "fake" ? HOLD_MS : RESERVE_HOLD_MS;
var statusName = (s, payMode) => (payMode === "none" ? ORDER_STATUS_RESERVE : ORDER_STATUS)[s];
var MAX_OPEN_PER_PHONE = 3;
var ORDERS_VER = "orders";
var MAX_ITEMS = 20;
function fromRow5(r) {
  let d = {};
  try {
    d = JSON.parse(String(r.data || "{}"));
  } catch {
  }
  return {
    ...d,
    id: String(r.id),
    number: Number(r.number),
    status: String(r.status),
    created_at: String(r.created_at),
    created_ms: Number(r.created_ms),
    updated_at: String(r.updated_at),
    hold_ms: Number(r.hold_ms || 0)
  };
}
function toRow5(o) {
  const { id, number, status, created_at, created_ms, updated_at, hold_ms, ...data } = o;
  return { id, number, status, created_at, created_ms, updated_at, hold_ms, data: JSON.stringify(data) };
}
var statusOf = (o, now) => o.status === "new" && o.hold_ms <= now ? "expired" : o.status;
async function getOrder(r, id) {
  const row = await r.get(T.orders, { id });
  return row ? fromRow5(row) : null;
}
async function mustOrder(r, id) {
  const o = isUuid(id) ? await getOrder(r, id) : null;
  if (!o) throw notFound("\u0417\u0430\u043A\u0430\u0437 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D");
  return o;
}
var str = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
function normPhone(v) {
  let d = String(v ?? "").replace(/\D/g, "");
  if (d.length === 11 && d[0] === "8") d = "7" + d.slice(1);
  if (d.length === 10 && d[0] === "9") d = "7" + d;
  return d;
}
var fmtPhone = (d) => d.length === 11 && d[0] === "7" ? `+7 ${d.slice(1, 4)} ${d.slice(4, 7)}-${d.slice(7, 9)}-${d.slice(9)}` : "+" + d;
var isEmail2 = (v) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/.test(v);
function cleanOrder(body, payMode, st) {
  if (String(body.website ?? "")) throw bad("\u0417\u0430\u043A\u0430\u0437 \u043D\u0435 \u043F\u0440\u0438\u043D\u044F\u0442");
  const name2 = str(body.name, 80);
  if (name2.length < 2) throw bad("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0438\u043C\u044F");
  const phone = normPhone(body.phone);
  if (phone.length < 11 || phone.length > 15) throw bad("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0442\u0435\u043B\u0435\u0444\u043E\u043D, \u043D\u0430\u043F\u0440\u0438\u043C\u0435\u0440 +7 900 123-45-67");
  const email = str(body.email, 120).toLowerCase();
  if (email && !isEmail2(email)) throw bad("\u041F\u0440\u043E\u0432\u0435\u0440\u044C\u0442\u0435 \u0430\u0434\u0440\u0435\u0441 \u043F\u043E\u0447\u0442\u044B");
  const contact = String(body.contact || "phone") in CONTACT_PREF ? String(body.contact || "phone") : "phone";
  if (body.consent !== true) throw bad("\u041D\u0443\u0436\u043D\u043E \u0441\u043E\u0433\u043B\u0430\u0441\u0438\u0435 \u043D\u0430 \u043E\u0431\u0440\u0430\u0431\u043E\u0442\u043A\u0443 \u043F\u0435\u0440\u0441\u043E\u043D\u0430\u043B\u044C\u043D\u044B\u0445 \u0434\u0430\u043D\u043D\u044B\u0445");
  const merged = /* @__PURE__ */ new Map();
  const certs = [];
  if (!Array.isArray(body.items) || !body.items.length) throw bad("\u041A\u043E\u0440\u0437\u0438\u043D\u0430 \u043F\u0443\u0441\u0442\u0430");
  for (const it of body.items) {
    const nominal = certNominal(it?.id);
    if (nominal != null) {
      if (!st.on.cert || !st.on.pay) throw bad("\u041F\u043E\u0434\u0430\u0440\u043E\u0447\u043D\u044B\u0435 \u0441\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442\u044B \u0441\u0435\u0439\u0447\u0430\u0441 \u043D\u0435 \u043F\u0440\u043E\u0434\u0430\u044E\u0442\u0441\u044F");
      if (nominal < st.cert_min || nominal % st.cert_step || nominal > 1e6) throw bad(`\u041D\u043E\u043C\u0438\u043D\u0430\u043B \u0441\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442\u0430 \u2014 \u043E\u0442 ${st.cert_min} \u20BD \u0441 \u0448\u0430\u0433\u043E\u043C ${st.cert_step} \u20BD`);
      certs.push(nominal);
      continue;
    }
    const id = normCode(it?.id);
    const qty = Math.round(Number(it?.qty ?? 1));
    if (!id || isUntracked(id)) throw bad("\u041D\u0435\u0432\u0435\u0440\u043D\u0430\u044F \u043F\u043E\u0437\u0438\u0446\u0438\u044F \u0432 \u043A\u043E\u0440\u0437\u0438\u043D\u0435");
    if (!Number.isFinite(qty) || qty < 1 || qty > 10) throw bad("\u041A\u043E\u043B\u0438\u0447\u0435\u0441\u0442\u0432\u043E \u2014 \u043E\u0442 1 \u0434\u043E 10");
    merged.set(id, (merged.get(id) || 0) + qty);
  }
  if (merged.size + certs.length > MAX_ITEMS) throw bad(`\u0412 \u043E\u0434\u043D\u043E\u043C \u0437\u0430\u043A\u0430\u0437\u0435 \u2014 \u043D\u0435 \u0431\u043E\u043B\u044C\u0448\u0435 ${MAX_ITEMS} \u043F\u043E\u0437\u0438\u0446\u0438\u0439`);
  if (certs.length > 5) throw bad("\u0412 \u043E\u0434\u043D\u043E\u043C \u0437\u0430\u043A\u0430\u0437\u0435 \u2014 \u043D\u0435 \u0431\u043E\u043B\u044C\u0448\u0435 5 \u0441\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442\u043E\u0432");
  const kinds = [...certs.map(() => ({ cert: true })), ...[...merged].map(() => ({}))];
  let delivery = String(body.delivery || "pickup");
  if (!merged.size) delivery = "digital";
  if (!(delivery in DELIVERY)) throw bad("\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0441\u043F\u043E\u0441\u043E\u0431 \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u0438\u044F");
  if (payMode === "fake") {
    if (delivery === "digital" && merged.size) throw bad("\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0441\u043F\u043E\u0441\u043E\u0431 \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u0438\u044F");
  } else if (!deliveries(st, kinds).includes(delivery)) throw bad(DELIVERY_ACTIVE.includes(delivery) ? "\u0412\u044B\u0431\u0435\u0440\u0438\u0442\u0435 \u0441\u043F\u043E\u0441\u043E\u0431 \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u0438\u044F" : "\u042D\u0442\u043E\u0442 \u0441\u043F\u043E\u0441\u043E\u0431 \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u0438\u044F \u0441\u0435\u0439\u0447\u0430\u0441 \u043D\u0435\u0434\u043E\u0441\u0442\u0443\u043F\u0435\u043D. \u041E\u0431\u043D\u043E\u0432\u0438\u0442\u0435 \u0441\u0442\u0440\u0430\u043D\u0438\u0446\u0443.");
  const address = str(body.address, 300);
  if (delivery !== "pickup" && delivery !== "digital" && address.length < 5) throw bad(delivery === "yandex_courier" || delivery === "courier" ? "\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0430\u0434\u0440\u0435\u0441 \u0434\u043E\u0441\u0442\u0430\u0432\u043A\u0438" : "\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0433\u043E\u0440\u043E\u0434 \u0438 \u0430\u0434\u0440\u0435\u0441 \u043F\u0443\u043D\u043A\u0442\u0430 \u0432\u044B\u0434\u0430\u0447\u0438");
  const online = mustPayOnline(delivery, kinds) || st.on.pay && body.pay === "online";
  if (payMode !== "fake" && online && !st.on.pay) throw bad("\u041E\u043F\u043B\u0430\u0442\u0430 \u043D\u0430 \u0441\u0430\u0439\u0442\u0435 \u0441\u0435\u0439\u0447\u0430\u0441 \u0432\u044B\u043A\u043B\u044E\u0447\u0435\u043D\u0430");
  const mode = payMode === "fake" ? "fake" : online ? "qr" : "none";
  return {
    name: name2,
    phone,
    email,
    contact,
    delivery,
    address: delivery === "pickup" || delivery === "digital" ? "" : address,
    comment: str(body.comment, 500),
    mode,
    items: [...merged].map(([id, qty]) => ({ id, qty })),
    certs
  };
}
var recItems = (o) => o.items.filter((x3) => !x3.cert);
function payParts(o, st) {
  const parts = o.parts && Object.keys(o.parts).length ? o.parts : { KN: o.total };
  return Object.entries(parts).filter(([, sum]) => sum > 0).map(([owner, amount]) => {
    const url = owner === "SD" && st.pay_sd || st.pay_kn;
    return { owner, name: OWNERS[owner], amount, url, qr_svg: url ? renderSVG(url, { border: 2, ecc: "M" }) : "" };
  });
}
function publicOrder(o, now, payMode, st) {
  const status = statusOf(o, now);
  const mode = o.pay_mode || payMode;
  const shown = status === "paid" || status === "done";
  return {
    id: o.id,
    number: o.number,
    status,
    status_name: statusName(status, mode),
    created_at: o.created_at,
    hold_ms: o.hold_ms,
    pay_mode: mode,
    name: o.name,
    delivery: o.delivery,
    delivery_name: DELIVERY[o.delivery],
    address: o.address,
    // код сертификата виден только после оплаты
    items: o.items.map(({ code, ...x3 }) => shown && code ? { ...x3, code: fmtCert(code) } : x3),
    total: o.total,
    goods: o.goods ?? o.total,
    discount_pct: o.discount_pct || 0,
    saved: o.saved || 0,
    delivery_cost: o.delivery_cost || 0,
    delivery_note: o.delivery_note || "",
    track: o.track || "",
    claimed: !!o.claimed_at,
    pay: status !== "new" ? null : mode === "fake" ? { mode, test: true, amount: o.total, qr_svg: qrSvg(o), parts: [], claimed: false } : mode === "qr" && st ? { mode, test: false, amount: o.total, qr_svg: "", parts: payParts(o, st), claimed: !!o.claimed_at } : null
  };
}
var qrSvg = (o) => renderSVG(`\u041A\u0410\u041D\u0410\u0412\u041A\u0410: \u0422\u0415\u0421\u0422\u041E\u0412\u042B\u0419 \u0417\u0410\u041A\u0410\u0417 ${o.number}, ${o.total} RUB. \u041E\u041F\u041B\u0410\u0422\u0410 \u041D\u0415 \u041F\u0420\u041E\u0412\u041E\u0414\u0418\u0422\u0421\u042F`, { border: 2, ecc: "M" });
var ipHits = /* @__PURE__ */ new Map();
function rateLimit(ip, now) {
  const list2 = (ipHits.get(ip) || []).filter((t2) => now - t2 < 10 * 6e4);
  if (list2.length >= 6) throw new HttpError(429, "\u0421\u043B\u0438\u0448\u043A\u043E\u043C \u043C\u043D\u043E\u0433\u043E \u0437\u0430\u043A\u0430\u0437\u043E\u0432 \u043F\u043E\u0434\u0440\u044F\u0434. \u041F\u043E\u043F\u0440\u043E\u0431\u0443\u0439\u0442\u0435 \u0447\u0435\u0440\u0435\u0437 \u043D\u0435\u0441\u043A\u043E\u043B\u044C\u043A\u043E \u043C\u0438\u043D\u0443\u0442 \u0438\u043B\u0438 \u043D\u0430\u043F\u0438\u0448\u0438\u0442\u0435 \u043D\u0430\u043C.");
  list2.push(now);
  ipHits.set(ip, list2);
  if (ipHits.size > 5e3) ipHits.clear();
}
async function createOrder(ctx, body, ip = "") {
  const id = String(body.id || "");
  if (!isUuid(id)) throw bad("\u041D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u043D\u043E\u043C\u0435\u0440 \u0437\u0430\u043A\u0430\u0437\u0430. \u041E\u0431\u043D\u043E\u0432\u0438\u0442\u0435 \u0441\u0442\u0440\u0430\u043D\u0438\u0446\u0443.");
  const st = await getSettings(ctx);
  const existing = await getOrder(ctx.db, id);
  if (existing) return publicOrder(existing, ctx.clock(), ctx.cfg.payMode, st);
  const f = cleanOrder(body, ctx.cfg.payMode, st);
  rateLimit(ip || "-", ctx.clock());
  const now0 = ctx.clock();
  const recent = (await ctx.db.select(T.orders, { index: "by_created", where: [["created_ms", ">=", now0 - 3 * 864e5]] })).map(fromRow5);
  if (recent.filter((o) => o.phone === f.phone && statusOf(o, now0) === "new").length >= MAX_OPEN_PER_PHONE) {
    throw new HttpError(429, "\u0423 \u0432\u0430\u0441 \u0443\u0436\u0435 \u0435\u0441\u0442\u044C \u043D\u0435\u0441\u043A\u043E\u043B\u044C\u043A\u043E \u043D\u0435\u043E\u043F\u043B\u0430\u0447\u0435\u043D\u043D\u044B\u0445 \u0437\u0430\u043A\u0430\u0437\u043E\u0432. \u041E\u043F\u043B\u0430\u0442\u0438\u0442\u0435 \u0438\u043B\u0438 \u0434\u043E\u0436\u0434\u0438\u0442\u0435\u0441\u044C, \u043F\u043E\u043A\u0430 \u043C\u044B \u0441\u0432\u044F\u0436\u0435\u043C\u0441\u044F \u0441 \u0432\u0430\u043C\u0438.");
  }
  const { result, replayed } = await runOp(ctx, null, "order:" + id, "order.create", f, async (t2) => {
    const ids = f.items.map((x3) => x3.id);
    const recs = await getRecs(t2.tx, ids);
    const holds = await readHolds(t2.tx, ids);
    const appraisal = await appraisalBoxes(t2.tx);
    const seqRow = await t2.tx.get(T.meta, { k: "order_seq" });
    const items = [];
    for (const it of f.items) {
      const r = recs.get(it.id);
      if (!r || r.archived || r.price == null || r.box && appraisal.has(r.box)) throw conflict("\u041E\u0434\u043D\u043E\u0439 \u0438\u0437 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043E\u043A \u0443\u0436\u0435 \u043D\u0435\u0442 \u0432 \u043F\u0440\u043E\u0434\u0430\u0436\u0435. \u041E\u0431\u043D\u043E\u0432\u0438\u0442\u0435 \u043A\u043E\u0440\u0437\u0438\u043D\u0443.", { id: it.id });
      const free = r.qty - heldQty(holds.get(it.id) || [], t2.now);
      if (free < it.qty) {
        throw conflict(free > 0 ? `\xAB${r.artist} \u2014 ${r.album}\xBB: \u0434\u043E\u0441\u0442\u0443\u043F\u043D\u043E \u0442\u043E\u043B\u044C\u043A\u043E ${free} \u0448\u0442.` : `\xAB${r.artist} \u2014 ${r.album}\xBB \u0443\u0436\u0435 \u043A\u0443\u043F\u0438\u043B\u0438 \u0438\u043B\u0438 \u043E\u0442\u043B\u043E\u0436\u0438\u043B\u0438. \u0423\u0431\u0435\u0440\u0438\u0442\u0435 \u0435\u0451 \u0438\u0437 \u043A\u043E\u0440\u0437\u0438\u043D\u044B.`, { id: it.id, available: Math.max(0, free) });
      }
      items.push({ id: r.id, artist: r.artist, album: r.album, media: r.media || "LP", condition: r.condition, price: r.price, qty: it.qty, thumb: r.thumb || r.cover });
    }
    for (const n of f.certs) items.push({ id: CERT_ID, artist: "\u041F\u043E\u0434\u0430\u0440\u043E\u0447\u043D\u044B\u0439 \u0441\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442", album: `\u043D\u0430 ${rub(n)}`, media: "", condition: "", price: n, qty: 1, thumb: null, cert: true });
    const q = quote(items.map((x3) => ({ id: x3.id, price: x3.price, qty: x3.qty, cert: x3.cert })), f.mode === "fake" ? "" : f.delivery, st);
    q.lines.forEach((l, i) => {
      if (l.price !== l.full) {
        items[i].full = l.full;
        items[i].price = l.price;
      }
    });
    const number = Math.max(1e3, Number(seqRow?.v || 1e3)) + 1;
    const o = {
      id,
      number,
      status: "new",
      created_at: t2.iso,
      created_ms: t2.now,
      updated_at: t2.iso,
      hold_ms: t2.now + holdFor(f.mode),
      name: f.name,
      phone: f.phone,
      contact: f.contact,
      delivery: f.delivery,
      address: f.address,
      comment: f.comment,
      items,
      total: q.total,
      pay_mode: f.mode,
      paid_at: null,
      done_at: null,
      done_by: null,
      receipt: null,
      cancel_reason: "",
      cancelled_by: null,
      ...f.email ? { email: f.email } : {},
      ...f.mode !== "fake" ? { goods: q.goods, discount_pct: q.discount_pct, saved: q.saved, delivery_cost: q.delivery_cost, delivery_note: q.delivery_note, parts: q.parts } : {}
    };
    for (const it of recItems(o)) writeHolds(t2.tx, it.id, [...holds.get(it.id) || [], { order: id, qty: it.qty, until: o.hold_ms }], t2.now);
    t2.tx.upsert(T.orders, toRow5(o));
    t2.tx.upsert(T.meta, { k: "order_seq", v: number, s: "" });
    t2.tx.upsert(T.meta, { k: ORDERS_VER, v: t2.now, s: "" });
    return o;
  });
  resetShopCache();
  if (!replayed) {
    await notify(ctx, result, "new");
    await orderPush(ctx, result, "new");
    await mail(ctx, result, "new", st);
  }
  return publicOrder(result, ctx.clock(), ctx.cfg.payMode, st);
}
async function getPublicOrder(ctx, id) {
  return publicOrder(await mustOrder(ctx.db, id), ctx.clock(), ctx.cfg.payMode, await getSettings(ctx));
}
async function orderPush(ctx, o, what2) {
  const n = o.items.reduce((a, x3) => a + x3.qty, 0);
  const first = o.items[0];
  const what1 = first ? first.cert ? `\u0421\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442 ${first.album}` : [first.artist, first.album].filter(Boolean).join(" \u2014 ") : "";
  await notifyEvent(ctx, "order", {
    title: what2 === "new" ? `\u0417\u0430\u043A\u0430\u0437 \u0441 \u0441\u0430\u0439\u0442\u0430 \u2116${o.number} \u2014 ${rub(o.total)}` : `\u0417\u0430\u043A\u0430\u0437 \u2116${o.number}: \u043F\u043E\u043A\u0443\u043F\u0430\u0442\u0435\u043B\u044C \u043E\u043F\u043B\u0430\u0442\u0438\u043B \u2014 \u0441\u0432\u0435\u0440\u044C\u0442\u0435`,
    body: what2 === "new" ? `${o.name} \xB7 ${DELIVERY[o.delivery] || o.delivery}${o.pay_mode === "qr" ? ", \u043E\u043F\u043B\u0430\u0442\u0430 \u043F\u043E QR" : ""} \xB7 ${what1}${n > 1 ? ` \u0438 \u0435\u0449\u0451 ${n - 1}` : ""}`.slice(0, 180) : `${o.name}, ${rub(o.total)}. \u041F\u0440\u043E\u0432\u0435\u0440\u044C\u0442\u0435 \u043F\u043E\u0441\u0442\u0443\u043F\u043B\u0435\u043D\u0438\u0435 \u0432 \u0431\u0430\u043D\u043A\u0435 \u0438 \u043D\u0430\u0436\u043C\u0438\u0442\u0435 \xAB\u041E\u043F\u043B\u0430\u0442\u0430 \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u0430\xBB.`,
    url: "#/orders/" + encodeURIComponent(o.id),
    tag: "order-" + o.number
  });
}
async function claimPaid(ctx, id) {
  const st = await getSettings(ctx);
  const { result, replayed } = await runOp(ctx, null, "claim:" + id, "order.claim", { id }, async (t2) => {
    const o2 = await mustOrder(t2.tx, id);
    if (o2.status !== "new" || o2.pay_mode !== "qr" || o2.claimed_at) return { ...o2, changed: false };
    const next = { ...o2, claimed_at: t2.iso, updated_at: t2.iso };
    t2.tx.upsert(T.orders, toRow5(next));
    t2.tx.upsert(T.meta, { k: ORDERS_VER, v: t2.now, s: "" });
    return { ...next, changed: true };
  });
  const { changed, ...o } = result;
  if (changed && !replayed) {
    await notify(ctx, o, "claim");
    await orderPush(ctx, o, "claim");
  }
  return publicOrder(o, ctx.clock(), ctx.cfg.payMode, st);
}
async function payOrder(ctx, opKey, id, by) {
  const st = await getSettings(ctx);
  const { result, replayed } = await runOp(ctx, by, opKey, "order.pay", { id }, async (t2) => {
    const o2 = await mustOrder(t2.tx, id);
    if (o2.status !== "new") return { ...o2, changed: false };
    const ids = recItems(o2).map((x3) => x3.id);
    const holds = await readHolds(t2.tx, ids);
    if (o2.hold_ms <= t2.now && ids.length) {
      const recs = await getRecs(t2.tx, ids);
      for (const it of recItems(o2)) {
        const r = recs.get(it.id);
        const free = r && !r.archived ? r.qty - heldQty(holds.get(it.id) || [], t2.now, o2.id) : 0;
        if (free < it.qty) throw conflict(`\u0411\u0440\u043E\u043D\u044C \u0438\u0441\u0442\u0435\u043A\u043B\u0430, \u0430 \xAB${it.artist} \u2014 ${it.album}\xBB \u0443\u0436\u0435 \u043A\u0443\u043F\u0438\u043B\u0438. \u041E\u0444\u043E\u0440\u043C\u0438\u0442\u0435 \u0437\u0430\u043A\u0430\u0437 \u0437\u0430\u043D\u043E\u0432\u043E.`);
      }
    }
    const until = t2.now + PAID_HOLD_MS;
    for (const it of recItems(o2)) {
      const list2 = (holds.get(it.id) || []).filter((h) => h.order !== o2.id);
      writeHolds(t2.tx, it.id, [...list2, { order: o2.id, qty: it.qty, until }], t2.now);
    }
    const items = o2.items.map((x3) => x3.cert && !x3.code ? { ...x3, code: issue(t2.tx, { nominal: x3.price, days: st.cert_days, now: t2.now, iso: t2.iso, order: o2.id, order_number: o2.number, by: by?.name || "\u0441\u0430\u0439\u0442" }).code } : x3);
    const onlyCerts = !ids.length;
    const next = {
      ...o2,
      items,
      status: onlyCerts ? "done" : "paid",
      paid_at: t2.iso,
      paid_by: by?.name || null,
      updated_at: t2.iso,
      hold_ms: onlyCerts ? 0 : until,
      ...onlyCerts ? { done_at: t2.iso, done_by: by?.name || null } : {}
    };
    t2.tx.upsert(T.orders, toRow5(next));
    t2.tx.upsert(T.meta, { k: ORDERS_VER, v: t2.now, s: "" });
    return { ...next, changed: true };
  });
  resetShopCache();
  const { changed, ...o } = result;
  if (changed && !replayed) {
    if (!by) await notify(ctx, o, "paid");
    await mail(ctx, o, "paid", st);
  }
  return { order: o, st };
}
async function testPay(ctx, id) {
  if (ctx.cfg.payMode !== "fake") throw forbidden("\u0422\u0435\u0441\u0442\u043E\u0432\u0430\u044F \u043E\u043F\u043B\u0430\u0442\u0430 \u0432\u044B\u043A\u043B\u044E\u0447\u0435\u043D\u0430");
  const { order, st } = await payOrder(ctx, "pay:" + id, id, null);
  return publicOrder(order, ctx.clock(), ctx.cfg.payMode, st);
}
async function markPaid(ctx, user, opId2, id) {
  if (user.role === "cashier") throw forbidden("\u041E\u043F\u043B\u0430\u0442\u0443 \u043F\u043E\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0430\u0435\u0442 \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A \u0438\u043B\u0438 \u0432\u043B\u0430\u0434\u0435\u043B\u0435\u0446");
  void opId2;
  const { order } = await payOrder(ctx, "pay:" + id, id, user);
  return { ok: true, order: staffOrder(order, ctx.clock()) };
}
var untilText = (ms, tz) => new Intl.DateTimeFormat("ru-RU", { timeZone: tz, day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }).format(ms);
async function notify(ctx, o, what2) {
  try {
    if (!ctx.max?.enabled()) return;
    const parts = Object.entries(o.parts || {}).map(([k, v]) => `${OWNERS[k]} ${rub(v)}`).join(", ");
    const lines = [
      what2 === "paid" ? `\u2705 \u0417\u0430\u043A\u0430\u0437 \u2116${o.number} \u043E\u043F\u043B\u0430\u0447\u0435\u043D${o.pay_mode === "fake" ? " (\u0442\u0435\u0441\u0442\u043E\u0432\u0430\u044F \u043E\u043F\u043B\u0430\u0442\u0430)" : ""}` : what2 === "claim" ? `\u{1F4B3} \u0417\u0430\u043A\u0430\u0437 \u2116${o.number}: \u043F\u043E\u043A\u0443\u043F\u0430\u0442\u0435\u043B\u044C \u0441\u043E\u043E\u0431\u0449\u0438\u043B \u043E\u0431 \u043E\u043F\u043B\u0430\u0442\u0435 \u2014 \u043F\u0440\u043E\u0432\u0435\u0440\u044C\u0442\u0435 \u043F\u043E\u0441\u0442\u0443\u043F\u043B\u0435\u043D\u0438\u0435 (${parts || rub(o.total)}) \u0438 \u043D\u0430\u0436\u043C\u0438\u0442\u0435 \xAB\u041E\u043F\u043B\u0430\u0442\u0430 \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u0430\xBB` : o.pay_mode === "fake" ? `\u{1F6D2} \u041D\u043E\u0432\u044B\u0439 \u0437\u0430\u043A\u0430\u0437 \u2116${o.number}, \u0436\u0434\u0451\u0442 \u043E\u043F\u043B\u0430\u0442\u044B` : o.pay_mode === "qr" ? `\u{1F6D2} \u041D\u043E\u0432\u044B\u0439 \u0437\u0430\u043A\u0430\u0437 \u2116${o.number}: \u0436\u0434\u0451\u0442 \u043E\u043F\u043B\u0430\u0442\u044B \u043F\u043E QR \u0434\u043E ${untilText(o.hold_ms, ctx.cfg.tz)}` : `\u{1F6D2} \u041D\u043E\u0432\u044B\u0439 \u0437\u0430\u043A\u0430\u0437 \u2116${o.number}: \u0431\u0440\u043E\u043D\u044C \u0434\u043E ${untilText(o.hold_ms, ctx.cfg.tz)}, \u0441\u0430\u043C\u043E\u0432\u044B\u0432\u043E\u0437, \u043E\u043F\u043B\u0430\u0442\u0430 \u0432 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0435`,
      `${o.name}, ${fmtPhone(o.phone)}${o.contact !== "phone" ? `, \u043B\u0443\u0447\u0448\u0435 \u043F\u0438\u0441\u0430\u0442\u044C \u0432 ${CONTACT_PREF[o.contact]}` : ""}${o.email ? ", " + o.email : ""}`,
      `${DELIVERY[o.delivery]}${o.address ? ": " + o.address : ""}`,
      ...o.items.map((x3) => `\u2022 ${x3.cert ? "" : x3.id + " "}${x3.artist} ${x3.cert ? "" : "\u2014 "}${x3.album}${x3.qty > 1 ? ` \xD7 ${x3.qty}` : ""}, ${rub(x3.price * x3.qty)}`),
      o.discount_pct ? `\u0421\u043A\u0438\u0434\u043A\u0430 \u0437\u0430 \u0441\u0430\u043C\u043E\u0432\u044B\u0432\u043E\u0437 ${o.discount_pct}%: \u2212${rub(o.saved || 0)}` : "",
      o.delivery_cost ? `\u0414\u043E\u0441\u0442\u0430\u0432\u043A\u0430: ${rub(o.delivery_cost)}` : o.delivery_note ? o.delivery_note : "",
      `\u0418\u0442\u043E\u0433\u043E: ${rub(o.total)}${o.pay_mode === "fake" && o.delivery !== "pickup" ? " + \u0434\u043E\u0441\u0442\u0430\u0432\u043A\u0430" : ""}${o.pay_mode === "qr" && parts ? ` (${parts})` : ""}`,
      o.comment ? `\u041A\u043E\u043C\u043C\u0435\u043D\u0442\u0430\u0440\u0438\u0439: ${o.comment}` : "",
      ctx.cfg.appUrl ? `${ctx.cfg.appUrl}/#/orders/${o.id}` : ""
    ].filter(Boolean);
    const to = await maxRecipient(ctx.db, ctx.cfg.maxChat);
    if (to) await ctx.max.send(lines.join("\n"), to);
  } catch (e) {
    ctx.log("MAX: \u0443\u0432\u0435\u0434\u043E\u043C\u043B\u0435\u043D\u0438\u0435 \u043E \u0437\u0430\u043A\u0430\u0437\u0435 \u043D\u0435 \u043E\u0442\u043F\u0440\u0430\u0432\u043B\u0435\u043D\u043E \u2014 " + String(e?.message || e));
  }
}
async function mail(ctx, o, kind, st) {
  try {
    const s = st || await getSettings(ctx);
    if (!s.on.email || !o.email || !s.email_from || !ctx.mail?.enabled()) return;
    const m = orderMail(kind, publicOrder(o, ctx.clock(), ctx.cfg.payMode, s), s, ctx.cfg.tz);
    await ctx.mail.send({ from: `\u041A\u0430\u043D\u0430\u0432\u043A\u0430 <${s.email_from}>`, replyTo: s.email_reply || void 0, to: o.email, ...m });
  } catch (e) {
    ctx.log("\u041F\u043E\u0447\u0442\u0430: \u043F\u0438\u0441\u044C\u043C\u043E \u043E \u0437\u0430\u043A\u0430\u0437\u0435 \u043D\u0435 \u043E\u0442\u043F\u0440\u0430\u0432\u043B\u0435\u043D\u043E \u2014 " + String(e?.message || e));
  }
}
function staffOrder(o, now) {
  const status = statusOf(o, now);
  return {
    ...o,
    status,
    status_name: status === "new" && o.claimed_at ? "\u041F\u043E\u043A\u0443\u043F\u0430\u0442\u0435\u043B\u044C \u0441\u043E\u043E\u0431\u0449\u0438\u043B \u043E\u0431 \u043E\u043F\u043B\u0430\u0442\u0435" : statusName(status, o.pay_mode),
    phone_fmt: fmtPhone(o.phone),
    items: o.items.map((x3) => x3.code ? { ...x3, code: fmtCert(x3.code) } : x3),
    delivery_name: DELIVERY[o.delivery],
    contact_name: CONTACT_PREF[o.contact] || ""
  };
}
async function listOrders(ctx) {
  const now = ctx.clock();
  const rows = await ctx.db.select(T.orders, { index: "by_created", where: [["created_ms", ">=", now - 90 * 864e5]] });
  const orders = rows.map(fromRow5).sort((a, b) => b.created_ms - a.created_ms).map((o) => staffOrder(o, now));
  const reserved = {};
  for (const o of orders) if (o.status === "new" || o.status === "paid") {
    for (const it of o.items) if (!it.cert) reserved[it.id] = o.number;
  }
  return { orders, reserved, open: orders.filter((o) => o.status === "new" || o.status === "paid").length };
}
async function staffGetOrder(ctx, id) {
  return staffOrder(await mustOrder(ctx.db, id), ctx.clock());
}
async function completeOrder(ctx, user, opId2, id, track) {
  const tr = str(track, 80);
  const { result } = await runOp(ctx, user, opId2, "order.complete", { id, ...tr ? { track: tr } : {} }, async (t2) => {
    const o = await mustOrder(t2.tx, id);
    if (o.status === "done") throw conflict(`\u0417\u0430\u043A\u0430\u0437 \u2116${o.number} \u0443\u0436\u0435 \u0432\u044B\u0434\u0430\u043D`);
    if (o.status === "cancelled") throw conflict(`\u0417\u0430\u043A\u0430\u0437 \u2116${o.number} \u043E\u0442\u043C\u0435\u043D\u0451\u043D`);
    if (o.items.some((x3) => x3.cert) && o.status !== "paid") throw conflict("\u0412 \u0437\u0430\u043A\u0430\u0437\u0435 \u0441\u0435\u0440\u0442\u0438\u0444\u0438\u043A\u0430\u0442: \u0441\u043D\u0430\u0447\u0430\u043B\u0430 \u043F\u043E\u0434\u0442\u0432\u0435\u0440\u0434\u0438\u0442\u0435 \u043E\u043F\u043B\u0430\u0442\u0443");
    const ids = recItems(o).map((x3) => x3.id);
    const recs = await getRecs(t2.tx, ids);
    const holds = await readHolds(t2.tx, ids);
    const lines = recItems(o).map((x3) => ({ recordId: x3.id, kind: "sale", delta: -x3.qty, price: x3.price, source: "site", note: `\u0417\u0430\u043A\u0430\u0437 \u2116${o.number}` }));
    for (const x3 of recItems(o)) if (!recs.has(x3.id)) throw conflict(`\u041F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 ${x3.id} \u0431\u043E\u043B\u044C\u0448\u0435 \u043D\u0435\u0442 \u0432 \u043A\u0430\u0442\u0430\u043B\u043E\u0433\u0435`);
    const { opLines: raw2 } = applyMoves(t2, recs, lines);
    const fullOf = new Map(recItems(o).map((x3) => [x3.id, x3.full]));
    const opLines = o.discount_pct ? raw2.map((l) => ({ ...l, disc: o.discount_pct, full: fullOf.get(l.record_id) ?? l.price })) : raw2;
    for (const x3 of ids) writeHolds(t2.tx, x3, (holds.get(x3) || []).filter((h) => h.order !== o.id), t2.now);
    t2.op = { kind: "sale", receipt: true, source: "site", note: `\u0417\u0430\u043A\u0430\u0437 \u2116${o.number}`, lines: opLines };
    const next = { ...o, status: "done", done_at: t2.iso, done_by: user.name, receipt: t2.opId, updated_at: t2.iso, hold_ms: 0, ...tr ? { track: tr } : {} };
    t2.tx.upsert(T.orders, toRow5(next));
    t2.tx.upsert(T.meta, { k: ORDERS_VER, v: t2.now, s: "" });
    return { ok: true, receipt: t2.opId, order: staffOrder(next, t2.now), raw: next };
  });
  resetShopCache();
  const { raw, ...out } = result;
  await mail(ctx, raw, "done");
  return out;
}
async function cancelOrder(ctx, user, opId2, id, reason) {
  if (user.role === "cashier") throw forbidden("\u041E\u0442\u043C\u0435\u043D\u0438\u0442\u044C \u0437\u0430\u043A\u0430\u0437 \u043C\u043E\u0436\u0435\u0442 \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A \u0438\u043B\u0438 \u0432\u043B\u0430\u0434\u0435\u043B\u0435\u0446");
  const { result } = await runOp(ctx, user, opId2, "order.cancel", { id }, async (t2) => {
    const o = await mustOrder(t2.tx, id);
    if (o.status === "done") throw conflict("\u0417\u0430\u043A\u0430\u0437 \u0443\u0436\u0435 \u0432\u044B\u0434\u0430\u043D: \u043E\u0444\u043E\u0440\u043C\u0438\u0442\u0435 \u0432\u043E\u0437\u0432\u0440\u0430\u0442 \u043F\u043E \u0447\u0435\u043A\u0443");
    if (o.status === "cancelled") return { ok: true, order: staffOrder(o, t2.now), raw: null };
    const ids = recItems(o).map((x3) => x3.id);
    const holds = await readHolds(t2.tx, ids);
    for (const x3 of ids) writeHolds(t2.tx, x3, (holds.get(x3) || []).filter((h) => h.order !== o.id), t2.now);
    const next = { ...o, status: "cancelled", cancel_reason: str(reason, 300), cancelled_by: user.name, updated_at: t2.iso, hold_ms: 0 };
    t2.tx.upsert(T.orders, toRow5(next));
    t2.tx.upsert(T.meta, { k: ORDERS_VER, v: t2.now, s: "" });
    return { ok: true, order: staffOrder(next, t2.now), raw: next };
  });
  resetShopCache();
  const { raw, ...out } = result;
  if (raw) await mail(ctx, raw, "cancelled");
  return out;
}

// src/server/http/app.ts
init_schema();
var COOKIE = "kanavka2_sid";
var CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "font-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'"
].join("; ");
var LIMIT_JSON = 1024 * 1024;
async function json4(c) {
  const len = Number(c.req.header("content-length") || 0);
  if (len > LIMIT_JSON) throw bad("\u0421\u043B\u0438\u0448\u043A\u043E\u043C \u0431\u043E\u043B\u044C\u0448\u043E\u0439 \u0437\u0430\u043F\u0440\u043E\u0441");
  const text = await c.req.text();
  if (text.length > LIMIT_JSON) throw bad("\u0421\u043B\u0438\u0448\u043A\u043E\u043C \u0431\u043E\u043B\u044C\u0448\u043E\u0439 \u0437\u0430\u043F\u0440\u043E\u0441");
  if (!text.trim()) return {};
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
    return v;
  } catch {
    throw bad("\u041D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u0437\u0430\u043F\u0440\u043E\u0441: \u043E\u0436\u0438\u0434\u0430\u043B\u0441\u044F JSON");
  }
}
var opId = (c, b) => c.req.header("idempotency-key") || b?.opId || null;
async function fileFromRequest(c) {
  const type = c.req.header("content-type") || "";
  const len = Number(c.req.header("content-length") || 0);
  if (len > MAX_FILE * 1.5) throw bad("\u0424\u0430\u0439\u043B \u0431\u043E\u043B\u044C\u0448\u0435 2 \u041C\u0411. \u0423\u0434\u0430\u043B\u0438\u0442\u0435 \u043B\u0438\u0448\u043D\u0438\u0435 \u043B\u0438\u0441\u0442\u044B \u0438 \u043A\u0430\u0440\u0442\u0438\u043D\u043A\u0438 \u0438\u043B\u0438 \u0440\u0430\u0437\u0431\u0435\u0439\u0442\u0435 \u0442\u0430\u0431\u043B\u0438\u0446\u0443.");
  if (type.startsWith("multipart/form-data")) {
    let form;
    try {
      form = await c.req.raw.formData();
    } catch {
      throw bad("\u0424\u0430\u0439\u043B \u043D\u0435 \u043F\u043E\u043B\u0443\u0447\u0435\u043D");
    }
    const f = form.get("file");
    if (!f || typeof f === "string") throw bad("\u0424\u0430\u0439\u043B \u043D\u0435 \u043F\u043E\u043B\u0443\u0447\u0435\u043D");
    const fields = {};
    for (const [k, v] of form.entries()) if (typeof v === "string") fields[k] = v;
    return { buf: new Uint8Array(await f.arrayBuffer()), fields };
  }
  const buf = new Uint8Array(await c.req.arrayBuffer());
  if (!buf.length) throw bad("\u0424\u0430\u0439\u043B \u043D\u0435 \u043F\u043E\u043B\u0443\u0447\u0435\u043D");
  return { buf, fields: Object.fromEntries(new URL(c.req.url).searchParams) };
}
var xlsx = (c, f) => {
  c.header("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  c.header("Content-Disposition", `attachment; filename="${f.name}"`);
  return c.body(f.body);
};
function withoutCost(x3) {
  if (Array.isArray(x3)) return x3.map(withoutCost);
  if (x3 && typeof x3 === "object") {
    const o = {};
    for (const [k, v] of Object.entries(x3)) if (k !== "cost") o[k] = withoutCost(v);
    return o;
  }
  return x3;
}
function errorBody(e, log2) {
  if (e instanceof HttpError) return { status: e.status, body: { error: e.message, ...e.extra || {} } };
  if (e instanceof DbError) {
    log2("\u0411\u0430\u0437\u0430: " + e.message);
    return { status: 503, body: { error: e.message } };
  }
  const m = String(e?.message || e);
  if (/SCHEME_ERROR|no such table|Cannot find table|does not exist/i.test(m)) {
    log2("\u041D\u0435\u0442 \u0442\u0430\u0431\u043B\u0438\u0446: " + m);
    return { status: 503, body: { error: "\u0422\u0430\u0431\u043B\u0438\u0446\u044B \u0431\u0430\u0437\u044B \u043D\u0435 \u0441\u043E\u0437\u0434\u0430\u043D\u044B. \u0412\u044B\u043F\u043E\u043B\u043D\u0438\u0442\u0435 \xAB./kanavka.sh deploy\xBB \u0435\u0449\u0451 \u0440\u0430\u0437." } };
  }
  if (/UNAVAILABLE|OVERLOADED|TIMEOUT|ABORTED|TimeoutError|ECONNRESET|ETIMEDOUT|database is locked|SQLITE_BUSY|aborted/i.test(m)) {
    log2("\u0411\u0430\u0437\u0430 \u0432\u0440\u0435\u043C\u0435\u043D\u043D\u043E \u043D\u0435\u0434\u043E\u0441\u0442\u0443\u043F\u043D\u0430: " + m);
    return { status: 503, body: { error: "\u0411\u0430\u0437\u0430 \u0432\u0440\u0435\u043C\u0435\u043D\u043D\u043E \u043D\u0435 \u043E\u0442\u0432\u0435\u0447\u0430\u0435\u0442. \u041F\u043E\u0432\u0442\u043E\u0440\u0438\u0442\u0435 \u0447\u0435\u0440\u0435\u0437 \u043D\u0435\u0441\u043A\u043E\u043B\u044C\u043A\u043E \u0441\u0435\u043A\u0443\u043D\u0434." } };
  }
  log2("\u041E\u0448\u0438\u0431\u043A\u0430: " + (e?.stack || m));
  return { status: 500, body: { error: "\u041E\u0448\u0438\u0431\u043A\u0430 \u0441\u0435\u0440\u0432\u0435\u0440\u0430. \u041F\u043E\u0432\u0442\u043E\u0440\u0438\u0442\u0435; \u0435\u0441\u043B\u0438 \u043D\u0435 \u043F\u0440\u043E\u0445\u043E\u0434\u0438\u0442 \u2014 \u0441\u043E\u043E\u0431\u0449\u0438\u0442\u0435 \u0432\u043B\u0430\u0434\u0435\u043B\u044C\u0446\u0443." } };
}
var CASHIER_ALLOW = [
  ["GET", /^\/api\/(me|catalog|records|boxes|orders|push)$/],
  ["POST", /^\/api\/push\/(subscribe|unsubscribe|test)$/],
  // свои уведомления; правила — только владелец
  ["GET", /^\/api\/(records|lookup|scan|receipts|orders|certs)\/[^/]+$/],
  ["POST", /^\/api\/orders\/[^/]+\/complete$/],
  // выдать заказ с сайта — это продажа
  ["POST", /^\/api\/(logout|me\/password|moves)$/],
  ["POST", /^\/api\/records\/[^/]+\/move$/]
  // в домене: только kind=sale
];
var cashierMay = (method, path5) => CASHIER_ALLOW.some(([m, re]) => (m === method || m === "GET" && method === "HEAD") && re.test(path5));
function createApp(deps) {
  const app2 = new Hono();
  let logRef = (m, x3) => console.error(m, x3 ?? "");
  app2.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "same-origin");
    c.header("Permissions-Policy", "camera=(self), microphone=(), geolocation=()");
    if (new URL(c.req.url).protocol === "https:") c.header("Strict-Transport-Security", "max-age=31536000");
    if (c.req.path.startsWith("/api/") || c.req.path === "/healthz") c.header("Cache-Control", "no-store");
    else c.header("Content-Security-Policy", CSP);
  });
  app2.onError((e, c) => {
    const { status, body } = errorBody(e, logRef);
    if (status === 503) c.header("Retry-After", "5");
    return c.json(body, status);
  });
  app2.get("/healthz", async (c) => {
    const t0 = Date.now();
    try {
      const ctx = await deps.ctx();
      logRef = ctx.log;
      await ctx.db.get(T.meta, { k: "schema" });
      return c.json({ ok: true, storage: ctx.db.kind, version: deps.version || ctx.cfg.version, discogs: ctx.discogs.enabled(), ms: Date.now() - t0 });
    } catch (e) {
      const { body } = errorBody(e, logRef);
      c.header("Retry-After", "5");
      return c.json({ ok: false, ...body }, 503);
    }
  });
  app2.use("/api/*", async (c, next) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) {
      const origin = c.req.header("origin");
      if (origin) {
        let host = "";
        try {
          host = new URL(origin).host;
        } catch {
        }
        if (host !== (c.req.header("host") || new URL(c.req.url).host)) throw new HttpError(403, "\u0417\u0430\u043F\u0440\u043E\u0441 \u0441 \u0447\u0443\u0436\u043E\u0433\u043E \u0441\u0430\u0439\u0442\u0430 \u043E\u0442\u043A\u043B\u043E\u043D\u0451\u043D");
      }
    }
    await next();
  });
  app2.post("/api/login", async (c) => {
    const ctx = await deps.ctx();
    logRef = ctx.log;
    const b = await json4(c);
    const { token, user } = await login(ctx, b, c.env?.ip || "");
    setCookie(c, COOKIE, token, { httpOnly: true, sameSite: "Lax", secure: ctx.cfg.cookieSecure, path: "/", maxAge: SESSION_DAYS * 86400 });
    return c.json({ ...user, role_name: ROLES[user.role] });
  });
  app2.use("/api/*", async (c, next) => {
    const ctx = await deps.ctx();
    logRef = ctx.log;
    const token = getCookie(c, COOKIE) || "";
    const user = await sessionUser(ctx, token);
    if (!user) return c.json({ error: "\u041D\u0443\u0436\u043D\u043E \u0432\u043E\u0439\u0442\u0438" }, 401);
    c.set("user", user);
    c.set("token", token);
    if (user.role === "cashier" && !cashierMay(c.req.method, c.req.path)) return c.json({ error: CASHIER_MSG }, 403);
    await next();
  });
  const r = (fn) => async (c) => {
    const ctx = await deps.ctx();
    const out = await fn(ctx, c, c.get("user"));
    if (out instanceof Response) return out;
    return c.json(c.get("user")?.role === "cashier" ? withoutCost(out) : out);
  };
  const q = (c) => c.req.query();
  app2.post("/api/logout", r(async (ctx, c) => {
    await logout(ctx, c.get("token"));
    deleteCookie(c, COOKIE, { path: "/" });
    return { ok: true };
  }));
  app2.get("/api/me", r(async (ctx, _c, u) => ({
    ...u,
    role_name: ROLES[u.role],
    discogs: ctx.discogs.enabled(),
    sources: SOURCES,
    owners: OWNERS,
    roles: ROLES,
    version: deps.version || ctx.cfg.version,
    tz: ctx.cfg.tz,
    now: ctx.clock()
  })));
  app2.post("/api/me/password", r(async (ctx, c, u) => {
    const b = await json4(c);
    return changeOwnPassword(ctx, u, c.get("token"), opId(c, b), b);
  }));
  app2.get("/api/push", r(async (ctx, _c, u) => pushInfo(ctx, u)));
  app2.post("/api/push/subscribe", r(async (ctx, c, u) => subscribe(ctx, u, await json4(c))));
  app2.post("/api/push/unsubscribe", r(async (ctx, c, u) => unsubscribe(ctx, u, await json4(c))));
  app2.post("/api/push/test", r(async (ctx, c, u) => testPush(ctx, u, await json4(c))));
  app2.post("/api/push/policy", r(async (ctx, c, u) => setPolicy(ctx, u, await json4(c))));
  app2.get("/api/users", r(async (ctx, _c, u) => {
    requireOwner(u);
    return listUsers(ctx, u);
  }));
  app2.post("/api/users", r(async (ctx, c, u) => {
    const b = await json4(c);
    return createUser(ctx, u, opId(c, b), b);
  }));
  app2.post("/api/users/:login", r(async (ctx, c, u) => {
    const b = await json4(c);
    return updateUser(ctx, u, opId(c, b), c.req.param("login"), b);
  }));
  app2.get("/api/catalog", r(async (ctx, c) => catalogSync(ctx, c.req.query("since"), c.req.query("epoch"), c.req.query("boxes"))));
  app2.get("/api/records", r(async (ctx, c) => listRecords(ctx, q(c))));
  app2.post("/api/records/from-discogs", r(async (ctx, c, u) => {
    const b = await json4(c);
    return createFromDiscogs(ctx, u, opId(c, b), b);
  }));
  app2.get("/api/records/:id", r(async (ctx, c) => getCard(ctx, c.req.param("id"))));
  app2.post("/api/records", r(async (ctx, c, u) => {
    const b = await json4(c);
    return createRecord(ctx, u, opId(c, b), b);
  }));
  app2.patch("/api/records/:id", r(async (ctx, c, u) => {
    const b = await json4(c);
    return updateRecord(ctx, u, opId(c, b), c.req.param("id"), b);
  }));
  app2.post("/api/records/:id/archive", r(async (ctx, c, u) => {
    const b = await json4(c);
    return archiveRecord(ctx, u, opId(c, b), c.req.param("id"), b.archived !== false);
  }));
  app2.get("/api/lookup/:code", r(async (ctx, c) => {
    const rec = await lookup(ctx, c.req.param("code"));
    if (!rec) return c.json({ error: `\u041A\u043E\u0434 ${c.req.param("code")} \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D`, code: c.req.param("code") }, 404);
    return rec;
  }));
  app2.get("/api/scan/:code", r(async (ctx, c, u) => scanCode(ctx, c.req.param("code"), { discogs: u.role !== "cashier" })));
  app2.get("/api/boxes", r(async (ctx) => listBoxes(ctx)));
  app2.post("/api/boxes", r(async (ctx, c, u) => {
    const b = await json4(c);
    return saveBox(ctx, u, opId(c, b), b, true);
  }));
  app2.post("/api/boxes/delete", r(async (ctx, c, u) => {
    const b = await json4(c);
    return deleteBox(ctx, u, opId(c, b), b.box);
  }));
  app2.post("/api/boxes/rename", r(async (ctx, c, u) => {
    const b = await json4(c);
    return renameBox(ctx, u, opId(c, b), b.box, b.to);
  }));
  app2.post("/api/boxes/update", r(async (ctx, c, u) => {
    const b = await json4(c);
    return saveBox(ctx, u, opId(c, b), b, false);
  }));
  app2.get("/api/boxes/merge", r(async (ctx) => mergePlan(ctx)));
  app2.post("/api/boxes/merge", r(async (ctx, c, u) => {
    const b = await json4(c);
    return mergeToThree(ctx, u, opId(c, b));
  }));
  app2.get("/api/stats", r(async (ctx, c) => stats(ctx, c.req.query("catalog") !== "0")));
  app2.post("/api/records/:id/move", r(async (ctx, c, u) => {
    const b = await json4(c);
    return moveOne(ctx, u, opId(c, b), c.req.param("id"), b);
  }));
  app2.post("/api/moves", r(async (ctx, c, u) => {
    const b = await json4(c);
    return moveMany(ctx, u, opId(c, b), b);
  }));
  app2.post("/api/movements/:mid/undo", r(async (ctx, c, u) => {
    const b = await json4(c);
    return undoMovement(ctx, u, opId(c, b), c.req.param("mid"));
  }));
  app2.delete("/api/movements/:mid", r(async (ctx, c, u) => undoMovement(ctx, u, opId(c), c.req.param("mid"))));
  app2.get("/api/receipts/:key", r(async (ctx, c) => getReceipt(ctx, c.req.param("key"))));
  app2.post("/api/receipts/:key/undo", r(async (ctx, c, u) => {
    const b = await json4(c);
    return undoReceipt(ctx, u, opId(c, b), c.req.param("key"));
  }));
  app2.get("/api/movements", r(async (ctx, c) => journal(ctx, q(c))));
  app2.get("/api/discogs/search", r(async (ctx, c) => {
    const { recordId, q: text, artist, album, catno } = q(c);
    if (catno && catno.trim()) return ctx.discogs.searchCatno(catno.trim().slice(0, 60));
    const a = (artist || "").trim().slice(0, 200), t2 = (album || "").trim().slice(0, 200);
    const y = Number(q(c).year) || null;
    const ctry = String(q(c).country || "").trim().slice(0, 60);
    if (a || t2) return ctx.discogs.search({ artist: a, album: t2, year: y && y >= 1880 && y <= 2100 ? y : null, country: ctry });
    if (recordId) {
      const rec = await getCard(ctx, recordId);
      return ctx.discogs.search({ artist: rec.artist, album: rec.album, year: rec.year });
    }
    if (!text || !text.trim()) throw bad("\u041F\u0443\u0441\u0442\u043E\u0439 \u0437\u0430\u043F\u0440\u043E\u0441");
    return ctx.discogs.search({ q: text.trim().slice(0, 200) });
  }));
  app2.get("/api/discogs/release/:id", r(async (ctx, c) => {
    const rel = await ctx.discogs.release(Number(c.req.param("id")));
    return {
      id: rel.id,
      uri: rel.uri,
      artist: rel.artists,
      album: rel.title,
      year: rel.year,
      genre: rel.genres.join(", "),
      style: rel.styles.join(", "),
      country: rel.country,
      label: rel.labels.map((l) => l.name).join(", "),
      catno: rel.labels[0]?.catno || "",
      formats: rel.formats.join(", "),
      media: mediaOf(rel.formats),
      barcodes: rel.barcodes,
      image: rel.image,
      thumb: rel.thumb,
      // ориентир для цены: минимальная цена на Discogs (в долларах) и спрос
      lowest_price: rel.lowest_price,
      num_for_sale: rel.num_for_sale,
      have: rel.have ?? null,
      want: rel.want ?? null
    };
  }));
  app2.get("/api/discogs/barcode/:code", r(async (ctx, c) => {
    const code = c.req.param("code");
    if (!/^[\d\s-]+$/.test(code) || !/^\d{8,14}$/.test(code.replace(/\D/g, ""))) throw bad("\u042D\u0442\u043E \u043D\u0435 \u0448\u0442\u0440\u0438\u0445\u043A\u043E\u0434 EAN/UPC");
    return ctx.discogs.searchBarcode(code);
  }));
  app2.post("/api/records/:id/discogs", r(async (ctx, c, u) => {
    const b = await json4(c);
    return linkDiscogs(ctx, u, opId(c, b), c.req.param("id"), b.releaseId, b.barcode);
  }));
  app2.delete("/api/records/:id/discogs", r(async (ctx, c, u) => unlinkDiscogs(ctx, u, opId(c), c.req.param("id"))));
  app2.get("/api/discogs/queue", r(async (ctx, c) => discogsQueue(ctx, String(c.req.query("skip") || "").split(",").filter(Boolean))));
  app2.get("/api/stocktakes", r(async (ctx) => listStocktakes(ctx)));
  app2.post("/api/stocktakes", r(async (ctx, c, u) => {
    const b = await json4(c);
    return createStocktake(ctx, u, opId(c, b), b);
  }));
  app2.get("/api/stocktakes/:id", r(async (ctx, c) => getStocktake(ctx, c.req.param("id"), c.req.query("since") || null)));
  app2.post("/api/stocktakes/:id/scan", r(async (ctx, c, u) => {
    const b = await json4(c);
    return scan(ctx, u, opId(c, b), c.req.param("id"), b);
  }));
  app2.delete("/api/stocktakes/:id/scans/:scanId", r(async (ctx, c, u) => unscan(ctx, u, opId(c), c.req.param("id"), c.req.param("scanId"))));
  app2.get("/api/stocktakes/:id/report", r(async (ctx, c) => report(ctx, c.req.param("id"))));
  app2.post("/api/stocktakes/:id/apply", r(async (ctx, c, u) => {
    const b = await json4(c);
    return applyStocktake(ctx, u, opId(c, b), c.req.param("id"), b);
  }));
  app2.post("/api/stocktakes/:id/cancel", r(async (ctx, c, u) => {
    const b = await json4(c);
    return cancelStocktake(ctx, u, opId(c, b), c.req.param("id"));
  }));
  app2.get("/api/sales", r(async (ctx, c) => salesReport(ctx, q(c))));
  app2.get("/api/moves/report", r(async (ctx, c) => {
    const rep = await movesReport(ctx, q(c));
    const items = filterMoveItems(rep.items, String(c.req.query("kind") || ""));
    const { turnover, ...rest } = rep;
    void turnover;
    return { ...rest, items: items.slice(-500).reverse(), itemsTotal: items.length };
  }));
  app2.get("/api/sales.xlsx", r(async (ctx, c) => xlsx(c, await salesXlsx(ctx, q(c)))));
  app2.get("/api/moves.xlsx", r(async (ctx, c) => xlsx(c, await movesXlsx(ctx, q(c)))));
  app2.get("/api/export.xlsx", r(async (ctx, c) => xlsx(c, await exportXlsx(ctx))));
  app2.get("/api/orders", r(async (ctx) => listOrders(ctx)));
  app2.get("/api/orders/:id", r(async (ctx, c) => staffGetOrder(ctx, c.req.param("id"))));
  app2.post("/api/orders/:id/complete", r(async (ctx, c, u) => {
    const b = await json4(c);
    return completeOrder(ctx, u, opId(c, b), c.req.param("id"), b.track);
  }));
  app2.post("/api/orders/:id/paid", r(async (ctx, c, u) => {
    const b = await json4(c);
    return markPaid(ctx, u, opId(c, b), c.req.param("id"));
  }));
  app2.get("/api/certs", r(async (ctx, _c, u) => listCerts(ctx, u)));
  app2.get("/api/certs/:code", r(async (ctx, c) => getCert(ctx, c.req.param("code"))));
  app2.post("/api/certs", r(async (ctx, c, u) => {
    const b = await json4(c);
    return staffIssue(ctx, u, opId(c, b), b);
  }));
  app2.get("/api/photo/:file", r(async (ctx, c) => {
    const body = await readPhoto(ctx, c.req.param("file"));
    if (!body) return c.text("\u041D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u043E", 404);
    c.header("Content-Type", "image/jpeg");
    c.header("Cache-Control", "private, max-age=31536000, immutable");
    return c.body(body);
  }));
  app2.post("/api/records/:id/photos", r(async (ctx, c, u) => {
    const b = await json4(c);
    return addPhoto(ctx, u, opId(c, b), c.req.param("id"), b);
  }));
  app2.post("/api/records/:id/photos/delete", r(async (ctx, c, u) => {
    const b = await json4(c);
    return removePhoto(ctx, u, opId(c, b), c.req.param("id"), String(b.name || ""));
  }));
  app2.post("/api/orders/:id/cancel", r(async (ctx, c, u) => {
    const b = await json4(c);
    return cancelOrder(ctx, u, opId(c, b), c.req.param("id"), b.reason);
  }));
  app2.post("/api/transfer", r(async (ctx, c, u) => {
    const b = await json4(c);
    return transferRecords(ctx, u, opId(c, b), b);
  }));
  app2.get("/api/shop-settings", r(async (ctx) => getSettings(ctx)));
  app2.post("/api/shop-settings/test-mail", r(async (ctx, c, u) => testMail(ctx, u, await json4(c))));
  app2.post("/api/shop-settings", r(async (ctx, c, u) => {
    const b = await json4(c);
    return saveSettings(ctx, u, opId(c, b), b);
  }));
  app2.post("/api/labels", r(async (ctx, c) => {
    const b = await json4(c);
    return labels(ctx, b.ids);
  }));
  app2.post("/api/import/preview", r(async (ctx, c) => {
    const { buf } = await fileFromRequest(c);
    return preview(ctx, buf);
  }));
  app2.post("/api/import/apply", r(async (ctx, c, u) => {
    const { buf, fields } = await fileFromRequest(c);
    return apply(ctx, u, c.req.header("idempotency-key") || fields.opId, buf, fields.setQty === "1" || fields.setQty === "true");
  }));
  app2.all("/api/*", (c) => c.json({ error: "\u041D\u0435\u0442 \u0442\u0430\u043A\u043E\u0433\u043E \u0430\u0434\u0440\u0435\u0441\u0430" }, 404));
  app2.get("*", (c) => {
    const f = deps.files?.get(c.req.path);
    if (!f) return c.text("\u041D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u043E", 404);
    if (c.req.header("if-none-match") === f.etag) {
      c.header("ETag", f.etag);
      c.header("Cache-Control", f.cache);
      return c.body(null, 304);
    }
    c.header("Content-Type", f.type);
    c.header("ETag", f.etag);
    c.header("Cache-Control", f.cache);
    return c.body(f.body);
  });
  return app2;
}

// src/server/http/shop.ts
import fs2 from "node:fs";
import path from "node:path";
import { Hono as Hono2 } from "hono";

// src/server/http/avito.ts
var ctrl = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;
var x = (s) => String(s ?? "").replace(ctrl, "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);
var cdata = (s) => `<![CDATA[${s.replace(ctrl, "").replace(/]]>/g, "]]]]><![CDATA[>")}]]>`;
function avitoXml(recs, s, origin) {
  const abs = (u) => u.startsWith("/") ? origin + u : u;
  const ads = recs.filter((r) => r.price != null && !r.sold).map((r) => {
    const title = `${r.artist}${r.album ? " \u2014 " + r.album : ""}`.slice(0, 44) + (isCassette(r.media) ? ", \u043A\u0430\u0441\u0441\u0435\u0442\u0430" : `, ${r.media && r.media !== "LP" ? r.media : "LP"}`);
    const images = [...(r.photos || []).map((p) => p.full), ...r.photos?.length ? [] : [r.cover || r.thumb || ""]].filter(Boolean).slice(0, 10);
    const disc = (r.condition || "").split("/")[0].trim();
    const text = `${recordDescription(r, s)}

\u041A\u043E\u0434 \u0432 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0435: ${r.id}. \u0421\u0442\u0440\u0430\u043D\u0438\u0446\u0430 \u043D\u0430 \u0441\u0430\u0439\u0442\u0435: ${origin}/r/${encodeURIComponent(r.id)}`;
    return `<Ad>
<Id>${x(r.id)}</Id>
<Title>${x(title)}</Title>
<Description>${cdata(text)}</Description>
<Price>${Math.round(Number(r.price))}</Price>
<Category>${x(s.avito_category)}</Category>
<GoodsType>${x(s.avito_type)}</GoodsType>
<AdType>\u0422\u043E\u0432\u0430\u0440 \u043F\u0440\u0438\u043E\u0431\u0440\u0435\u0442\u0435\u043D \u043D\u0430 \u043F\u0440\u043E\u0434\u0430\u0436\u0443</AdType>
<Condition>${disc === "M" ? "\u041D\u043E\u0432\u043E\u0435" : "\u0411/\u0443"}</Condition>
${s.address ? `<Address>${x(fullAddress(s.address))}</Address>
` : ""}${s.phone ? `<ContactPhone>${x(s.phone)}</ContactPhone>
` : ""}${images.length ? `<Images>${images.map((u) => `<Image url="${x(abs(u))}"/>`).join("")}</Images>
` : ""}</Ad>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<Ads formatVersion="3" target="Avito.ru">
${ads.join("\n")}
</Ads>
`;
}

// src/server/config.ts
function loadConfig(env2 = process.env) {
  const tz = env2.TZ_NAME && isValidTz(env2.TZ_NAME) ? env2.TZ_NAME : DEFAULT_TZ;
  return {
    tz,
    discogsToken: (env2.DISCOGS_TOKEN || "").trim(),
    discogsApi: (env2.DISCOGS_API || "https://api.discogs.com").replace(/\/+$/, ""),
    cookieSecure: env2.COOKIE_SECURE !== "0",
    backupBucket: (env2.BACKUP_BUCKET || "").trim(),
    backupKeep: Math.max(3, Number(env2.BACKUP_KEEP) || 30),
    storageApi: (env2.STORAGE_API || "https://storage.yandexcloud.net").replace(/\/+$/, ""),
    version: env2.APP_VERSION || "2.0.0",
    itunesApi: (env2.ITUNES_API || "https://itunes.apple.com").replace(/\/+$/, ""),
    maxApi: (env2.MAX_API || "https://platform-api2.max.ru").replace(/\/+$/, ""),
    maxToken: (env2.MAX_BOT_TOKEN || "").trim(),
    maxChat: (env2.MAX_CHAT_ID || "").trim(),
    maxCaFile: (env2.MAX_CA_FILE || "").trim(),
    mailApi: (env2.MAIL_API || "https://postbox.cloud.yandex.net").replace(/\/+$/, ""),
    appUrl: (env2.APP_URL || "").trim().replace(/\/+$/, ""),
    payMode: env2.PAY_MODE === "fake" ? "fake" : "none",
    shopOrigins: (env2.SHOP_ORIGINS || "https://kanavka.store,https://www.kanavka.store").split(/[,;]/).map((s) => s.trim().replace(/\/+$/, "")).filter((s) => /^https?:\/\/[^\s/]+$/.test(s)),
    vapidKey: (env2.VAPID_KEY || "").trim(),
    pushAnyHost: env2.PUSH_ANY_HOST === "1",
    itunesCountries: (env2.ITUNES_COUNTRIES || "RU,US").split(",").map((s) => s.trim().toUpperCase()).filter((s) => /^[A-Z]{2}$/.test(s))
  };
}

// src/server/http/feed.ts
var ctrl2 = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;
var x2 = (s) => String(s ?? "").replace(ctrl2, "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);
var cdata2 = (s) => `<![CDATA[${s.replace(ctrl2, "").replace(/]]>/g, "]]]]><![CDATA[>")}]]>`;
function ymlQuality(condition) {
  const disc = (condition || "").split("/")[0].trim().toUpperCase();
  if (!disc || disc === "M") return null;
  return disc === "NM" ? "perfect" : disc === "VG+" ? "excellent" : "good";
}
function yml(recs, s, origin, now) {
  const date = now.toISOString().slice(0, 19) + "+00:00";
  const genres = [...new Set(recs.flatMap((r) => r.genres || []))].sort((a, b) => a.localeCompare(b));
  const gid = new Map(genres.map((g, i) => [g, i + 2]));
  const SOV = genres.length + 2;
  const offers = recs.filter((r) => r.price != null && !r.sold).map((r) => {
    const q = ymlQuality(r.condition);
    const cat = isSoviet(r) ? SOV : gid.get(r.genres?.[0] || "") || 1;
    const name2 = `${r.artist}${r.album ? " \u2014 " + r.album : ""}${r.year ? ` (${r.year})` : ""}, \u0432\u0438\u043D\u0438\u043B\u043E\u0432\u0430\u044F \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430${r.media && r.media !== "LP" ? " " + r.media : ""}`;
    const params = [["\u0418\u0441\u043F\u043E\u043B\u043D\u0438\u0442\u0435\u043B\u044C", r.artist], ["\u0410\u043B\u044C\u0431\u043E\u043C", r.album], ["\u0413\u043E\u0434", r.year], ["\u0421\u0442\u0440\u0430\u043D\u0430", r.country], ["\u0424\u043E\u0440\u043C\u0430\u0442", r.media || "LP"], ["\u0421\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435 (\u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430 / \u043A\u043E\u043D\u0432\u0435\u0440\u0442)", r.condition]];
    return `<offer id="${x2(r.id)}" available="true">
<name>${x2(name2)}</name>
${r.label ? `<vendor>${x2(r.label.split(",")[0].trim())}</vendor>
` : ""}<url>${x2(`${origin}/r/${encodeURIComponent(r.id)}`)}</url>
<price>${Math.round(Number(r.price))}</price>
<currencyId>RUR</currencyId>
<categoryId>${cat}</categoryId>
${r.cover || r.thumb ? `<picture>${x2(r.cover || r.thumb)}</picture>
` : ""}<description>${cdata2(recordDescription(r, s))}</description>
<sales_notes>\u0421\u0430\u043C\u043E\u0432\u044B\u0432\u043E\u0437 \u0432 \u0422\u043E\u043C\u0441\u043A\u0435, \u043E\u043F\u043B\u0430\u0442\u0430 \u043F\u0440\u0438 \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u0438\u0438</sales_notes>
${q ? `<condition type="preowned"><quality>${q}</quality></condition>
` : ""}${params.filter(([, v]) => v != null && v !== "").map(([k, v]) => `<param name="${x2(k)}">${x2(v)}</param>`).join("\n")}
</offer>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<yml_catalog date="${date}">
<shop>
<name>${SITE}</name>
<company>${SITE}</company>
<url>${x2(origin + "/")}</url>
<currencies><currency id="RUR" rate="1"/></currencies>
<categories>
<category id="1">\u0412\u0438\u043D\u0438\u043B\u043E\u0432\u044B\u0435 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438</category>
${genres.map((g) => `<category id="${gid.get(g)}" parentId="1">${x2(g)}</category>`).join("\n")}${genres.length ? "\n" : ""}<category id="${SOV}" parentId="1">\u041F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u0421\u0421\u0421\u0420 \u0438 \xAB\u041C\u0435\u043B\u043E\u0434\u0438\u044F\xBB</category>
</categories>
<offers>
${offers.join("\n")}
</offers>
</shop>
</yml_catalog>
`;
}

// src/server/http/seo.ts
var esc2 = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
var ld = (x3) => `<script type="application/ld+json">${JSON.stringify(x3).replace(/</g, "\\u003c")}</script>`;
var TECH_HOST = /\.(apigw\.yandexcloud\.net|functions\.yandexcloud\.net)$/i;
function siteOrigin(url, reqOrigin) {
  let set = "";
  try {
    if (/^https:\/\//.test(url)) set = new URL(url).origin;
  } catch {
  }
  let reqHost = "";
  try {
    reqHost = new URL(reqOrigin).hostname;
  } catch {
  }
  if (set && !(TECH_HOST.test(new URL(set).hostname) && reqHost && !TECH_HOST.test(reqHost) && reqHost !== "localhost" && !/^[\d.]+$/.test(reqHost))) return set;
  return reqOrigin;
}
function head(o) {
  return [
    `<title>${esc2(o.title)}</title>`,
    `<meta name="description" content="${esc2(o.description)}">`,
    o.robots ? `<meta name="robots" content="${esc2(o.robots)}">` : "",
    o.canonical ? `<link rel="canonical" href="${esc2(o.canonical)}">` : "",
    `<meta property="og:site_name" content="${SITE}">`,
    `<meta property="og:locale" content="ru_RU">`,
    `<meta property="og:type" content="${esc2(o.type || "website")}">`,
    `<meta property="og:title" content="${esc2(o.title)}">`,
    `<meta property="og:description" content="${esc2(o.description)}">`,
    o.canonical ? `<meta property="og:url" content="${esc2(o.canonical)}">` : "",
    o.image ? `<meta property="og:image" content="${esc2(o.image)}">` : "",
    o.s.ya_verify ? `<meta name="yandex-verification" content="${esc2(o.s.ya_verify)}">` : "",
    o.s.g_verify && !o.s.g_verify.endsWith(".html") ? `<meta name="google-site-verification" content="${esc2(o.s.g_verify)}">` : "",
    ...(o.lds || []).map(ld)
  ].filter(Boolean).join("\n  ");
}
var recLine = (r) => `<li><a href="/r/${encodeURIComponent(r.id)}">${esc2(r.artist)}${r.album ? " \u2014 " + esc2(r.album) : ""}</a>${[r.year, r.media && r.media !== "LP" ? r.media : "", r.condition].filter(Boolean).map((x3) => ", " + esc2(x3)).join("")} \u2014 ${esc2(rub(r.price))}</li>`;
var recList = (list2, max) => list2.length ? `<ul class="ssr-list">${list2.slice(0, max).map(recLine).join("")}</ul>` : "";
function shopBlock(s) {
  const rows = [
    s.address ? `<p><b>\u0410\u0434\u0440\u0435\u0441:</b> ${esc2(fullAddress(s.address))}. <a href="${esc2(mapUrl(s.address))}" rel="noopener">\u041A\u0430\u043A \u0434\u043E\u0431\u0440\u0430\u0442\u044C\u0441\u044F</a></p>` : "",
    s.hours ? `<p><b>\u0427\u0430\u0441\u044B \u0440\u0430\u0431\u043E\u0442\u044B:</b> ${esc2(s.hours)}</p>` : "",
    s.phone ? `<p><b>\u0422\u0435\u043B\u0435\u0444\u043E\u043D:</b> <a href="tel:${esc2(s.phone.replace(/[^\d+]/g, ""))}">${esc2(s.phone)}</a></p>` : "",
    s.telegram ? `<p><b>Telegram:</b> <a href="https://t.me/${esc2(s.telegram)}" rel="noopener">@${esc2(s.telegram)}</a></p>` : ""
  ].filter(Boolean).join("");
  return `<section class="wrap sec"><h2>\u041C\u0430\u0433\u0430\u0437\u0438\u043D \xAB${SITE}\xBB \u0432 \u0422\u043E\u043C\u0441\u043A\u0435</h2>${rows}
    <p>\u0421\u0430\u043C\u043E\u0432\u044B\u0432\u043E\u0437: \u043F\u043E\u043B\u043E\u0436\u0438\u0442\u0435 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u0432 \u043A\u043E\u0440\u0437\u0438\u043D\u0443 \u0438 \u043E\u0444\u043E\u0440\u043C\u0438\u0442\u0435 \u0431\u0440\u043E\u043D\u044C \u2014 \u043E\u0442\u043B\u043E\u0436\u0438\u043C \u043D\u0430 ${reserveText(RESERVE_HOURS)}, \u043F\u0440\u0435\u0434\u043E\u043F\u043B\u0430\u0442\u044B \u043D\u0435\u0442. \u041E\u043F\u043B\u0430\u0442\u0430 \u043F\u0440\u0438 \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u0438\u0438 \u0432 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0435.</p></section>`;
}
var pagesOn = (s) => Object.keys(PAGES).filter((k) => pageOn(k, s.on || noFeatures()));
var nav = (s) => `<nav class="wrap ssr-nav"><a href="/">\u0412\u0441\u0435 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438</a>${pagesOn(s).map((k) => ` \xB7 <a href="${PAGES[k].path}">${esc2(PAGES[k].h1)}</a>`).join("")}</nav>`;
var wrapBody = (inner, s) => `<div class="ks ssr">${nav(s)}${inner}</div>`;
var paras = (text) => text.split(/\n\s*\n|\n/).map((x3) => x3.trim()).filter(Boolean).map((x3) => `<p>${esc2(x3)}</p>`).join("");
function reviewsBlock(s) {
  if (!s.on?.reviews) return "";
  const list2 = parseReviews(s.reviews || "[]");
  if (!list2.length && !s.gis_url) return "";
  const head2 = `<h2>\u041E\u0442\u0437\u044B\u0432\u044B \u0432 2\u0413\u0418\u0421</h2>${s.gis_rating ? `<p>\u0420\u0435\u0439\u0442\u0438\u043D\u0433 ${esc2(s.gis_rating.replace(".", ","))} \u0438\u0437 5${s.gis_count ? `, ${s.gis_count} \u043E\u0442\u0437\u044B\u0432\u043E\u0432` : ""}.</p>` : ""}`;
  const items = list2.map((r) => `<li><p>${esc2(r.text)}</p><p>\u2014 ${esc2(r.name)}, ${r.rate} \u0438\u0437 5${r.date ? `, ${esc2(r.date)}` : ""}</p></li>`).join("");
  return `<section class="wrap sec">${head2}${items ? `<ul class="ssr-reviews">${items}</ul>` : ""}${s.gis_url ? `<p><a href="${esc2(gisReviewsUrl(s.gis_url))}" rel="noopener">\u0412\u0441\u0435 \u043E\u0442\u0437\u044B\u0432\u044B \u0432 2\u0413\u0418\u0421</a></p>` : ""}</section>`;
}
var pluralRec = (n) => {
  const a = n % 100, b = n % 10;
  return a > 10 && a < 20 ? "\u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043E\u043A" : b === 1 ? "\u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430" : b >= 2 && b <= 4 ? "\u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438" : "\u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043E\u043A";
};
var popular = (recs) => recs.slice().sort((a, b) => (b.pop || 0) - (a.pop || 0));
function renderHome(recs, s, origin) {
  const soviet2 = recs.filter(isSoviet).length;
  const body = wrapBody(`<main class="wrap sec"><h1 class="h-page">${HOME.h1}</h1>
    <p>\u0412 \xAB\u041A\u0430\u043D\u0430\u0432\u043A\u0435\xBB ${recs.length} ${pluralRec(recs.length)} \u0432 \u043D\u0430\u043B\u0438\u0447\u0438\u0438: \u043D\u043E\u0432\u044B\u0435, \u0441\u0442\u0430\u0440\u044B\u0435 \u0438 \u0441\u043E\u0432\u0435\u0442\u0441\u043A\u0438\u0435${soviet2 ? `, \u0438\u0437 \u043D\u0438\u0445 ${soviet2} \u2014 \u0421\u0421\u0421\u0420 \u0438 \xAB\u041C\u0435\u043B\u043E\u0434\u0438\u044F\xBB` : ""}. \u0421\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435 \u043A\u0430\u0436\u0434\u043E\u0439 \u043E\u043F\u0438\u0441\u044B\u0432\u0430\u0435\u043C \u0441\u0430\u043C\u0438 \u043F\u043E \u0448\u043A\u0430\u043B\u0435 Goldmine, \u0442\u0440\u0435\u043A\u0438 \u043C\u043E\u0436\u043D\u043E \u043F\u043E\u0441\u043B\u0443\u0448\u0430\u0442\u044C \u0432 \u043A\u0430\u0440\u0442\u043E\u0447\u043A\u0435.</p>
    <h2>\u041F\u043E\u043F\u0443\u043B\u044F\u0440\u043D\u044B\u0435 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438</h2>${recList(popular(recs), 60)}</main>${reviewsBlock(s)}${shopBlock(s)}`, s);
  return {
    status: 200,
    body,
    head: head({ title: HOME.title, description: homeDescription(s), canonical: origin + "/", s, lds: [storeLd(origin, s)] })
  };
}
function renderPage(k, recs, s, origin) {
  const p = PAGES[k];
  const canonical2 = origin + p.path;
  let inner = "";
  if (k === "melodiya") inner = `<p>${esc2(p.intro)}</p>${recList(popular(recs.filter(isSoviet)), 100)}`;
  else if (k === "podarok") inner = `<p>${esc2(p.intro)}</p><h2>\u041F\u043E\u043F\u0443\u043B\u044F\u0440\u043D\u044B\u0435 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438</h2>${recList(popular(recs), 60)}`;
  else if (k === "kassety") inner = `<p>${esc2(p.intro)}</p>${recList(popular(recs.filter((r) => isCassette(r.media))), 100)}`;
  else if (k === "skupka") inner = paras(s.skupka_text || p.intro);
  else if (k === "sertifikat") inner = `<p>${esc2(p.intro)}</p><p>\u041D\u043E\u043C\u0438\u043D\u0430\u043B \u2014 \u043E\u0442 ${esc2(rub(s.cert_min ?? 2e3))} \u0441 \u0448\u0430\u0433\u043E\u043C ${esc2(rub(s.cert_step ?? 500))}. \u041E\u043F\u043B\u0430\u0442\u0430 \u043F\u043E QR (\u0421\u0411\u041F).</p>`;
  const body = wrapBody(`<main class="wrap sec"><h1 class="h-page">${esc2(p.h1)}</h1>${inner}</main>${k === "kontakty" ? reviewsBlock(s) : ""}${shopBlock(s)}`, s);
  return {
    status: 200,
    body,
    head: head({
      title: p.title,
      description: pageDescription(k, s),
      canonical: canonical2,
      s,
      lds: [...k === "kontakty" ? [storeLd(origin, s)] : [], breadcrumbsLd([["\u041A\u0430\u0442\u0430\u043B\u043E\u0433", origin + "/"], [p.h1, canonical2]])]
    })
  };
}
function renderRecord(r, tracks, s, origin) {
  const canonical2 = `${origin}/r/${encodeURIComponent(r.id)}`;
  const facts = [["\u0424\u043E\u0440\u043C\u0430\u0442", r.media || "LP"], ["\u0413\u043E\u0434", r.year], ["\u0421\u0442\u0440\u0430\u043D\u0430", r.country], ["\u041B\u0435\u0439\u0431\u043B", r.label], ["\u0416\u0430\u043D\u0440", (r.genres || []).join(", ")], ["\u0421\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u0435 (\u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430 / \u043A\u043E\u043D\u0432\u0435\u0440\u0442)", r.condition], ["\u041A\u043E\u0434 \u0432 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0435", r.id]];
  const genre = r.genres?.[0];
  const body = wrapBody(`<main class="wrap sec"><h1 class="h-page">${esc2(r.artist)}${r.album ? " \u2014 " + esc2(r.album) : ""}</h1>
    <p>${r.sold ? "\u042D\u0442\u0430 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0430 \u0443\u0436\u0435 \u043F\u0440\u043E\u0434\u0430\u043D\u0430." : `<b>${esc2(rub(r.price))}</b> \u2014 \u0432 \u043D\u0430\u043B\u0438\u0447\u0438\u0438 \u0432 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0435 \u0432 \u0422\u043E\u043C\u0441\u043A\u0435. \u0421\u0430\u043C\u043E\u0432\u044B\u0432\u043E\u0437, \u0431\u0440\u043E\u043D\u044C \u043D\u0430 ${reserveText(RESERVE_HOURS)}, \u043E\u043F\u043B\u0430\u0442\u0430 \u043F\u0440\u0438 \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u0438\u0438.`}</p>
    <dl class="ssr-facts">${facts.filter(([, v]) => v != null && v !== "").map(([k, v]) => `<dt>${k}</dt><dd>${esc2(v)}</dd>`).join("")}</dl>
    ${tracks.length ? `<h2>\u0422\u0440\u0435\u043A\u0438</h2><ul class="ssr-tracks">${tracks.map((t2) => `<li>${esc2(t2.pos)} ${esc2(t2.title)}${t2.dur ? ` (${esc2(t2.dur)})` : ""}</li>`).join("")}</ul>` : ""}
    </main>${shopBlock(s)}`, s);
  const sec = isSoviet(r) && pagesOn(s).includes("melodiya") ? ["\u041C\u0435\u043B\u043E\u0434\u0438\u044F", origin + PAGES.melodiya.path] : genre ? [genre, `${origin}/?g=${encodeURIComponent(genre)}`] : null;
  const crumbs = [["\u041A\u0430\u0442\u0430\u043B\u043E\u0433", origin + "/"], ...sec ? [sec] : [], [`${r.artist}${r.album ? " \u2014 " + r.album : ""}`, canonical2]];
  return {
    status: 200,
    body,
    head: head({
      title: recordTitle(r),
      description: recordDescription(r, s),
      canonical: canonical2,
      s,
      type: "product",
      image: r.cover || r.thumb || void 0,
      // проданная остаётся по ссылке, но из поиска уходит
      robots: r.sold ? "noindex, follow" : void 0,
      lds: [productLd(origin, r, s), breadcrumbsLd(crumbs)]
    })
  };
}
function renderService(title, s, status = 200, text = "") {
  return {
    status,
    head: head({ title: `${title} \u2014 ${SITE}`, description: homeDescription(s), robots: "noindex, follow", s }),
    body: text ? wrapBody(`<main class="wrap sec"><h1 class="h-page">${esc2(title)}</h1><p>${esc2(text)}</p><p><a href="/">\u0412\u0441\u0435 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u0432 \u043D\u0430\u043B\u0438\u0447\u0438\u0438</a></p></main>`, s) : ""
  };
}
function verifyFile(path5, s) {
  const y = /^\/yandex_([A-Za-z0-9]+)\.html$/.exec(path5);
  if (y && s.ya_verify && y[1] === s.ya_verify) {
    return `<html>
    <head>
        <meta http-equiv="Content-Type" content="text/html; charset=UTF-8">
    </head>
    <body>Verification: ${esc2(s.ya_verify)}</body>
</html>
`;
  }
  if (s.g_verify?.endsWith(".html") && path5 === "/" + s.g_verify) return `google-site-verification: ${s.g_verify}`;
  return null;
}
function inject(tpl, r) {
  return tpl.replace(/<!--seo-->[\s\S]*?<!--\/seo-->/, () => r.head).replace("<!--ssr-->", () => r.body);
}

// src/server/http/shop.ts
var METRIKA = ["https://mc.yandex.ru", "https://mc.yandex.com"];
var METRIKA_FRAME = [
  "metrika.yandex.ru",
  "metrika.yandex.by",
  "metrika.yandex.kz",
  "metrika.yandex.uz",
  "metrika.yandex.com",
  "metrika.yandex.com.tr",
  "metrika.yandex",
  "metrika.ya.ru",
  "metrica.yandex.ru",
  "metrica.yandex.by",
  "metrica.yandex.kz",
  "metrica.yandex.com",
  "metrica.yandex.com.tr",
  "metrica.yandex",
  "metrica.ya.ru",
  "analytics.yandex.ru",
  "analytics.yandex.by",
  "analytics.yandex.kz",
  "analytics.yandex.com",
  "analytics.yandex.com.tr",
  "metr.yandex.ru",
  "metr.yandex.by",
  "metr.yandex.kz",
  "metr.yandex.com",
  "metr.yandex.com.tr"
].map((h) => "https://" + h);
var GOOGLE = { script: "https://*.googletagmanager.com", connect: "https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com" };
var SHOP_CSP = [
  "default-src 'self'",
  `script-src 'self' ${METRIKA[0]} https://yastatic.net ${GOOGLE.script}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "media-src 'self' https:",
  `connect-src 'self' ${METRIKA.join(" ")} wss://mc.yandex.ru https://mc.webvisor.com https://mc.webvisor.org ${GOOGLE.connect}`,
  `frame-src 'self' blob: ${METRIKA.join(" ")}`,
  `child-src blob: ${METRIKA.join(" ")}`,
  "font-src 'self'",
  "manifest-src 'self'",
  `frame-ancestors ${METRIKA_FRAME.join(" ")}`,
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
  // старые обложки могли сохраниться с http:// — браузер запросит их по https и не покажет «Не защищено»
  "upgrade-insecure-requests"
].join("; ");
var GIS_WIDGET_PATH = "/widget/2gis";
var GIS_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' https://*.2gis.com https://*.2gis.ru",
  "style-src 'unsafe-inline' https:",
  "img-src https: data: blob:",
  "font-src https: data:",
  "connect-src https: wss:",
  "frame-src https://*.2gis.com https://*.2gis.ru",
  "frame-ancestors 'self'",
  "base-uri 'none'",
  "form-action 'none'"
].join("; ");
function gisWidgetHtml(branch, org, theme) {
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>\u041E\u0442\u0437\u044B\u0432\u044B \u0432 2\u0413\u0418\u0421</title><style>html,body{margin:0;padding:0;background:transparent}</style><script>window.__size__="big";window.__theme__="${theme}";window.__branchId__="${branch}";window.__orgId__="${org}";</script><script crossorigin="anonymous" type="module" src="https://disk.2gis.com/widget-constructor/assets/iframe.js"></script><link rel="modulepreload" crossorigin="anonymous" href="https://disk.2gis.com/widget-constructor/assets/defaults.js"><link rel="stylesheet" crossorigin="anonymous" href="https://disk.2gis.com/widget-constructor/assets/defaults.css"></head><body><div id="iframe"></div></body></html>`;
}
function originAllowed(origin, list2) {
  return list2.includes(origin);
}
async function bodyJson(c) {
  const text = await c.req.text();
  if (text.length > 64 * 1024) throw bad("\u0421\u043B\u0438\u0448\u043A\u043E\u043C \u0431\u043E\u043B\u044C\u0448\u043E\u0439 \u0437\u0430\u043F\u0440\u043E\u0441");
  try {
    const v = JSON.parse(text || "{}");
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch {
  }
  throw bad("\u041D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u0437\u0430\u043F\u0440\u043E\u0441");
}
function createShopApp(deps) {
  const app2 = new Hono2();
  const origins = loadConfig(process.env).shopOrigins;
  let log2 = (m, x3) => console.error(m, x3 ?? "");
  let indexHtml = null;
  const index = () => {
    if (indexHtml == null && deps.dir) {
      try {
        indexHtml = fs2.readFileSync(path.join(deps.dir, "index.html"), "utf8");
      } catch {
        indexHtml = "";
      }
    }
    return indexHtml || "";
  };
  app2.use("*", async (c, next) => {
    const origin = c.req.header("origin") || "";
    const p = c.req.path;
    const isAsset = p.startsWith("/assets/") || p.startsWith("/photo/");
    if (c.req.method === "OPTIONS") {
      if (origin && (isAsset || originAllowed(origin, origins))) {
        c.header("Access-Control-Allow-Origin", isAsset ? "*" : origin);
        c.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        c.header("Access-Control-Allow-Headers", "Content-Type");
        c.header("Access-Control-Max-Age", "86400");
        c.header("Vary", "Origin");
      }
      return c.body(null, 204);
    }
    await next();
    if (isAsset) c.header("Access-Control-Allow-Origin", "*");
    else if (origin && p.startsWith("/api/shop/") && originAllowed(origin, origins)) {
      c.header("Access-Control-Allow-Origin", origin);
      c.header("Vary", "Origin");
    }
    c.header("X-Content-Type-Options", "nosniff");
    if (!isAsset && c.req.path.startsWith("/api/")) c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "strict-origin-when-cross-origin");
    if (new URL(c.req.url).protocol === "https:") c.header("Strict-Transport-Security", "max-age=31536000");
    if (p === GIS_WIDGET_PATH) c.header("Content-Security-Policy", GIS_CSP);
    else if (!p.startsWith("/api/")) c.header("Content-Security-Policy", SHOP_CSP);
  });
  app2.onError((e, c) => {
    const { status, body } = errorBody(e, log2);
    if (status === 503) c.header("Retry-After", "5");
    c.header("Cache-Control", "no-store");
    return c.json(body, status);
  });
  const withCtx = async () => {
    const ctx = await deps.ctx();
    log2 = ctx.log;
    return ctx;
  };
  app2.get(GIS_WIDGET_PATH, async (c) => {
    const w = gisWidget((await getSettings(await withCtx())).gis_widget);
    if (!w) return c.text("Not found", 404);
    c.header("Cache-Control", "public, max-age=300");
    return c.html(gisWidgetHtml(w.branch, w.org, c.req.query("t") === "dark" ? "dark" : "light"));
  });
  app2.get("/healthz", (c) => c.json({ ok: true, site: "shop", version: deps.version }));
  app2.get("/api/shop/catalog", async (c) => {
    const data = await shopCatalog(await withCtx());
    c.header("Cache-Control", "public, max-age=60");
    return c.json({ ...data, settings: publicSettings(data.settings) });
  });
  app2.get("/api/shop/r/:id", async (c) => {
    const data = await shopRecord(await withCtx(), c.req.param("id"));
    c.header("Cache-Control", "public, max-age=60");
    return c.json(data);
  });
  app2.get("/api/shop/r/:id/previews", async (c) => {
    const data = await shopPreviews(await withCtx(), c.req.param("id"));
    c.header("Cache-Control", data.source ? "public, max-age=3600" : "no-store");
    return c.json(data);
  });
  app2.post("/api/shop/orders", async (c) => {
    const origin = c.req.header("origin") || "";
    const self = new URL(c.req.url).origin;
    if (origin && origin !== self && !originAllowed(origin, origins)) return c.json({ error: "\u0417\u0430\u043A\u0430\u0437\u044B \u043F\u0440\u0438\u043D\u0438\u043C\u0430\u044E\u0442\u0441\u044F \u0442\u043E\u043B\u044C\u043A\u043E \u0441 \u0441\u0430\u0439\u0442\u0430 \u043C\u0430\u0433\u0430\u0437\u0438\u043D\u0430" }, 403);
    const ctx = await withCtx();
    const ip = c.env?.ip || c.req.header("x-forwarded-for")?.split(",")[0].trim() || "";
    c.header("Cache-Control", "no-store");
    return c.json(await createOrder(ctx, await bodyJson(c), ip));
  });
  app2.get("/api/shop/orders/:id", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(await getPublicOrder(await withCtx(), c.req.param("id")));
  });
  app2.post("/api/shop/orders/:id/claim", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(await claimPaid(await withCtx(), c.req.param("id")));
  });
  app2.post("/api/shop/orders/:id/test-pay", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(await testPay(await withCtx(), c.req.param("id")));
  });
  app2.all("/api/*", (c) => c.json({ error: "\u041D\u0435\u0442 \u0442\u0430\u043A\u043E\u0433\u043E \u0430\u0434\u0440\u0435\u0441\u0430" }, 404));
  app2.get("/robots.txt", async (c) => {
    const origin = await originOf(c.req.url);
    c.header("Content-Type", "text/plain; charset=utf-8");
    return c.body(`User-agent: *
Allow: /
Disallow: /api/
Disallow: /sklad/
Disallow: /cart
Disallow: /order/
Sitemap: ${origin}/sitemap.xml
`);
  });
  app2.get("/sitemap.xml", async (c) => {
    const data = await shopCatalog(await withCtx());
    const origin = siteOrigin(data.settings.url, new URL(c.req.url).origin);
    const urls = [
      `<url><loc>${origin}/</loc></url>`,
      ...pagesOn(data.settings).map((k) => `<url><loc>${origin}${PAGES[k].path}</loc></url>`),
      ...data.records.map((r) => `<url><loc>${origin}/r/${encodeURIComponent(r.id)}</loc>${r.added ? `<lastmod>${esc2(r.added.slice(0, 10))}</lastmod>` : ""}</url>`)
    ];
    c.header("Content-Type", "application/xml; charset=utf-8");
    c.header("Cache-Control", "public, max-age=3600");
    return c.body(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join("")}</urlset>
`);
  });
  app2.get("/feed.yml", async (c) => {
    const data = await shopCatalog(await withCtx());
    const origin = siteOrigin(data.settings.url, new URL(c.req.url).origin);
    c.header("Content-Type", "application/xml; charset=utf-8");
    c.header("Cache-Control", "public, max-age=3600");
    return c.body(yml(data.records, data.settings, origin, new Date(Date.now())));
  });
  app2.get("/avito.xml", async (c) => {
    const data = await shopCatalog(await withCtx());
    if (!data.settings.on.avito) return c.text("\u041D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u043E", 404);
    c.header("Content-Type", "application/xml; charset=utf-8");
    c.header("Cache-Control", "public, max-age=900");
    return c.body(avitoXml(data.records, data.settings, siteOrigin(data.settings.url, new URL(c.req.url).origin)));
  });
  app2.get("/photo/:file", async (c) => {
    const body = await readPhoto(await withCtx(), c.req.param("file"));
    if (!body) return c.text("\u041D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u043E", 404);
    c.header("Content-Type", "image/jpeg");
    c.header("Cache-Control", "public, max-age=31536000, immutable");
    return c.body(body);
  });
  const originOf = async (url) => {
    try {
      return siteOrigin((await shopCatalog(await withCtx())).settings.url, new URL(url).origin);
    } catch {
      return new URL(url).origin;
    }
  };
  const page = async (c) => {
    const tpl = index();
    if (!tpl) return c.text("\u0412\u0438\u0442\u0440\u0438\u043D\u0430 \u043D\u0435 \u0441\u043E\u0431\u0440\u0430\u043D\u0430", 503);
    c.header("Cache-Control", "no-cache");
    const p = c.req.path;
    let r;
    try {
      const ctx = await withCtx();
      const data = await shopCatalog(ctx);
      const s = data.settings;
      const origin = siteOrigin(s.url, new URL(c.req.url).origin);
      const m = /^\/r\/([^/]+)\/?$/.exec(p), key = pageByPath(p);
      if (p === "/") r = renderHome(data.records, s, origin);
      else if (key && pageOn(key, data.settings.on)) r = renderPage(key, data.records, s, origin);
      else if (key) r = renderService("\u0421\u0442\u0440\u0430\u043D\u0438\u0446\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430", s, 404, "\u0422\u0430\u043A\u043E\u0439 \u0441\u0442\u0440\u0430\u043D\u0438\u0446\u044B \u043D\u0435\u0442 \u043D\u0430 \u0441\u0430\u0439\u0442\u0435.");
      else if (m) {
        let rec = null;
        try {
          rec = await shopRecord(ctx, decodeURIComponent(m[1]));
        } catch (e) {
          if (e.status !== 404) throw e;
        }
        r = rec ? renderRecord(rec.record, rec.release?.tracklist || [], s, origin) : renderService("\u0422\u0430\u043A\u043E\u0439 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u043D\u0435\u0442", s, 404, "\u0412\u043E\u0437\u043C\u043E\u0436\u043D\u043E, \u0435\u0451 \u0443\u0436\u0435 \u043A\u0443\u043F\u0438\u043B\u0438.");
      } else if (p === "/cart") r = renderService("\u041A\u043E\u0440\u0437\u0438\u043D\u0430", s);
      else if (/^\/order\/[^/]+\/?$/.test(p)) r = renderService("\u0417\u0430\u043A\u0430\u0437", s);
      else r = renderService("\u0421\u0442\u0440\u0430\u043D\u0438\u0446\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430", s, 404, "\u0422\u0430\u043A\u043E\u0439 \u0441\u0442\u0440\u0430\u043D\u0438\u0446\u044B \u043D\u0435\u0442 \u043D\u0430 \u0441\u0430\u0439\u0442\u0435.");
    } catch (e) {
      log2("\u0421\u0442\u0440\u0430\u043D\u0438\u0446\u0430 \u0432\u0438\u0442\u0440\u0438\u043D\u044B \u0431\u0435\u0437 \u0434\u0430\u043D\u043D\u044B\u0445: " + String(e?.message || e));
      return c.html(tpl.replace("<!--ssr-->", ""));
    }
    return c.html(inject(tpl, r), r.status);
  };
  app2.get("*", async (c) => {
    if (!path.extname(c.req.path)) return page(c);
    if (/^\/(yandex_|google)[A-Za-z0-9]+\.html$/.test(c.req.path)) {
      let body = null;
      try {
        body = verifyFile(c.req.path, (await shopCatalog(await withCtx())).settings);
      } catch {
      }
      if (body == null) return c.text("\u041D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u043E", 404);
      c.header("Cache-Control", "no-cache");
      return c.html(body);
    }
    const f = deps.files?.get(c.req.path);
    if (!f) return c.text("\u041D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u043E", 404);
    if (c.req.header("if-none-match") === f.etag) return c.body(null, 304);
    c.header("Content-Type", f.type);
    c.header("ETag", f.etag);
    c.header("Cache-Control", f.cache);
    return c.body(f.body);
  });
  return app2;
}

// src/server/http/static.ts
import fs3 from "node:fs";
import path2 from "node:path";
import crypto8 from "node:crypto";
var TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json"
};
function staticFiles(dir) {
  const cache2 = /* @__PURE__ */ new Map();
  const load = (rel) => {
    if (cache2.has(rel)) return cache2.get(rel);
    let f = null;
    const full = path2.join(dir, rel);
    if (full.startsWith(path2.resolve(dir) + path2.sep) || full === path2.resolve(dir)) {
      try {
        const st = fs3.statSync(full);
        if (st.isFile()) {
          const body = new Uint8Array(fs3.readFileSync(full));
          const ext = path2.extname(full).toLowerCase();
          const hashed = rel.startsWith("assets/");
          f = {
            body,
            type: TYPES[ext] || "application/octet-stream",
            etag: '"' + crypto8.createHash("sha1").update(body).digest("base64url").slice(0, 16) + '"',
            cache: hashed ? "public, max-age=31536000, immutable" : rel === "index.html" || rel === "sw.js" ? "no-cache" : rel === "embed.js" ? "public, max-age=300" : "public, max-age=3600"
          };
        }
      } catch {
      }
    }
    cache2.set(rel, f);
    return f;
  };
  return {
    /** путь из адреса → файл; для адресов приложения без файла — index.html */
    get(urlPath) {
      let rel = decodeURIComponent(urlPath.split("?")[0]).replace(/^\/+/, "");
      if (rel.includes("\0") || rel.split("/").includes("..")) return null;
      if (!rel) rel = "index.html";
      return load(path2.normalize(rel)) || (path2.extname(rel) ? null : load("index.html"));
    }
  };
}

// src/server/http/sklad.ts
var SKLAD_PREFIX = "/sklad";
function skladRoute(pathWithQuery) {
  const i = pathWithQuery.indexOf("?");
  const p = i >= 0 ? pathWithQuery.slice(0, i) : pathWithQuery;
  const qs = i >= 0 ? pathWithQuery.slice(i) : "";
  if (p === SKLAD_PREFIX) return { redirect: SKLAD_PREFIX + "/" + qs };
  if (!p.startsWith(SKLAD_PREFIX + "/")) return null;
  return { path: p.slice(SKLAD_PREFIX.length) + qs };
}

// src/server/boot.ts
init_db();

// src/server/domain/mail.ts
function createMail(o) {
  const f = o.fetch || fetch;
  const tok = () => {
    try {
      return o.token();
    } catch {
      return "";
    }
  };
  return {
    enabled: () => !!o.api && !!tok(),
    async send(m) {
      const token = tok();
      if (!o.api || !token) throw new Error("\u041F\u043E\u0447\u0442\u0430 \u043D\u0435 \u043F\u043E\u0434\u043A\u043B\u044E\u0447\u0435\u043D\u0430: \u043D\u0435\u0442 IAM-\u0442\u043E\u043A\u0435\u043D\u0430 \u0444\u0443\u043D\u043A\u0446\u0438\u0438");
      const body = {
        FromEmailAddress: m.from,
        Destination: { ToAddresses: [m.to] },
        Content: { Simple: {
          // адрес для ответов — заголовком письма: в справочнике SendEmail у Postbox отдельного поля для него нет
          ...m.replyTo ? { Headers: [{ Name: "Reply-To", Value: m.replyTo }] } : {},
          Subject: { Data: m.subject, Charset: "UTF-8" },
          Body: { Text: { Data: m.text, Charset: "UTF-8" }, ...m.html ? { Html: { Data: m.html, Charset: "UTF-8" } } : {} }
        } }
      };
      const res = await f(`${o.api}/v2/email/outbound-emails`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-YaCloud-SubjectToken": token },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15e3)
      });
      if (!res.ok) {
        const text = (await res.text().catch(() => "")).slice(0, 300);
        const hint = res.status === 403 ? " (\u0443 \u0441\u0435\u0440\u0432\u0438\u0441\u043D\u043E\u0433\u043E \u0430\u043A\u043A\u0430\u0443\u043D\u0442\u0430 \u0444\u0443\u043D\u043A\u0446\u0438\u0438 \u043D\u0435\u0442 \u0440\u043E\u043B\u0438 postbox.sender)" : res.status === 400 && /not verified|verif/i.test(text) ? " (\u0430\u0434\u0440\u0435\u0441 \u043E\u0442\u043F\u0440\u0430\u0432\u0438\u0442\u0435\u043B\u044F \u043D\u0435 \u043F\u043E\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0451\u043D \u0432 Postbox)" : "";
        throw new Error(`Postbox: \u043F\u0438\u0441\u044C\u043C\u043E \u043D\u0435 \u043E\u0442\u043F\u0440\u0430\u0432\u043B\u0435\u043D\u043E \u2014 \u043E\u0448\u0438\u0431\u043A\u0430 ${res.status}${hint}${text ? ": " + text : ""}`);
      }
    }
  };
}

// src/server/boot.ts
function makeLog(json5) {
  return (msg, extra) => {
    const level = /^(Ошибка|База|Нет таблиц)/.test(msg) ? "ERROR" : "INFO";
    if (json5) console.log(JSON.stringify({ level, msg: extra === void 0 ? msg : `${msg} ${typeof extra === "string" ? extra : JSON.stringify(extra)}` }));
    else console.log(msg, extra ?? "");
  };
}
async function openDbFromEnv(env2, credentials, log2) {
  const cs = env2.YDB_CONNECTION_STRING || "";
  if (cs) {
    let cred;
    if (env2.YDB_ANONYMOUS === "1") {
      const { AnonymousCredentialsProvider } = await import("@ydbjs/auth/anonymous");
      cred = new AnonymousCredentialsProvider();
    } else if (env2.YDB_ACCESS_TOKEN) {
      const { AccessTokenCredentialsProvider } = await import("@ydbjs/auth/access-token");
      cred = new AccessTokenCredentialsProvider({ token: env2.YDB_ACCESS_TOKEN });
    } else if (credentials) {
      cred = await credentials();
    } else {
      throw new DbError("\u0414\u043B\u044F \u043F\u043E\u0434\u043A\u043B\u044E\u0447\u0435\u043D\u0438\u044F \u043A YDB \u0441 \u043A\u043E\u043C\u043F\u044C\u044E\u0442\u0435\u0440\u0430 \u043D\u0443\u0436\u0435\u043D IAM-\u0442\u043E\u043A\u0435\u043D: YDB_ACCESS_TOKEN=$(yc iam create-token)", "unavailable");
    }
    log2?.("\u041F\u043E\u0434\u043A\u043B\u044E\u0447\u0430\u044E\u0441\u044C \u043A \u0431\u0430\u0437\u0435 YDB\u2026");
    const { openYdb: openYdb2 } = await Promise.resolve().then(() => (init_ydb(), ydb_exports));
    return openYdb2(cs, { credentials: cred, connectTimeoutMs: Number(env2.YDB_CONNECT_TIMEOUT_MS) || 1e4 });
  }
  const path5 = await import("node:path");
  const dir = env2.DATA_DIR || path5.join(process.cwd(), "data");
  log2?.("\u041F\u043E\u0434\u043A\u043B\u044E\u0447\u0430\u044E\u0441\u044C \u043A \u0431\u0430\u0437\u0435 SQLite: " + path5.join(dir, "kanavka2.db"));
  const { openSqlite: openSqlite2 } = await Promise.resolve().then(() => (init_sqlite(), sqlite_exports));
  return openSqlite2(path5.join(dir, "kanavka2.db"));
}
var siteOf = (appUrl) => {
  try {
    return new URL(appUrl).origin;
  } catch {
    return "https://kanavka.store";
  }
};
async function makeCtx(o = {}) {
  const env2 = o.env || process.env;
  const cfg = { ...loadConfig(env2), ...o.cfg || {} };
  const log2 = o.log || makeLog(false);
  const db = o.db || await openDbFromEnv(env2, o.credentials, log2);
  if (!o.db && db.ensureColumns) {
    const { ALL_TABLES: ALL_TABLES2 } = await Promise.resolve().then(() => (init_schema(), schema_exports));
    try {
      await db.ensureColumns(ALL_TABLES2);
    } catch (e) {
      log2("\u041E\u0448\u0438\u0431\u043A\u0430: \u043D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u0434\u043E\u043F\u0438\u0441\u0430\u0442\u044C \u043A\u043E\u043B\u043E\u043D\u043A\u0438 \u0432 \u0442\u0430\u0431\u043B\u0438\u0446\u044B \u2014 " + String(e?.message || e));
    }
  }
  const clock = o.clock || Date.now;
  const discogs = createDiscogs({ token: cfg.discogsToken, api: cfg.discogsApi, fetch: o.fetch, now: clock });
  const itunes = createItunes({ api: cfg.itunesApi, countries: cfg.itunesCountries, fetch: o.fetch });
  const max = createMax({ api: cfg.maxApi, token: cfg.maxToken, caFile: cfg.maxCaFile, fetch: o.fetch, log: log2 });
  const mail2 = createMail({ api: cfg.mailApi, token: o.mailToken || (() => env2.MAIL_TOKEN || ""), fetch: o.fetch, log: log2 });
  const push = createPush({ key: cfg.vapidKey, subject: siteOf(cfg.appUrl), fetch: o.fetch, now: clock, allowAnyHost: cfg.pushAnyHost });
  return { db, cfg, clock, discogs, itunes, max, mail: mail2, push, storage: o.storage, log: log2 };
}
function lazyCtx(build, pauseMs = 5e3) {
  let p = null;
  let failedAt = 0;
  let lastErr = null;
  return () => {
    if (!p) {
      if (lastErr && Date.now() - failedAt < pauseMs) return Promise.reject(lastErr);
      p = build().then((ctx) => {
        lastErr = null;
        return ctx;
      }, (e) => {
        p = null;
        lastErr = e;
        failedAt = Date.now();
        throw e;
      });
    }
    return p;
  };
}

// src/server/admin.ts
init_schema();

// src/server/domain/check.ts
init_schema();

// src/server/domain/migrate.ts
init_schema();

// src/server/db/memory.ts
init_db();

// src/server/domain/backup.ts
init_schema();
var SKIP = /* @__PURE__ */ new Set([T.sessions.name, T.login_attempts.name, T.push.name]);

// src/server/admin.ts
async function setup(ctx) {
  await ctx.db.ensureSchema(ALL_TABLES);
  await ctx.db.tx(async (tx) => {
    tx.upsert(T.meta, { k: "schema", v: SCHEMA_VERSION, s: iso(ctx.clock()) });
  });
  return { ok: true, tables: ALL_TABLES.map((t2) => t2.name), schema: SCHEMA_VERSION };
}
var WIPE_TABLES = [T.records, T.barcodes, T.movements, T.ops, T.stocktakes, T.scans, T.counts, T.daily, T.orders, T.reserves];

// src/local/server.ts
var env = process.env;
var log = makeLog(false);
var here = path4.dirname(new URL(import.meta.url).pathname);
var publicDir = env.PUBLIC_DIR || [path4.join(here, "..", "function", "public"), path4.join(process.cwd(), "dist", "function", "public")].find((d) => fs5.existsSync(d)) || "";
var getCtx = lazyCtx(async () => {
  const filesDir = path4.join(env.DATA_DIR || path4.join(process.cwd(), "data"), "files");
  const file = (key) => {
    const f = path4.join(filesDir, key);
    if (!f.startsWith(filesDir + path4.sep)) throw new Error("\u041D\u0435\u0432\u0435\u0440\u043D\u043E\u0435 \u0438\u043C\u044F \u0444\u0430\u0439\u043B\u0430");
    return f;
  };
  const storage = {
    async put(key, body) {
      fs5.mkdirSync(path4.dirname(file(key)), { recursive: true });
      fs5.writeFileSync(file(key), body);
    },
    async get(key) {
      return new Uint8Array(fs5.readFileSync(file(key)));
    },
    async list() {
      return [];
    },
    async del(key) {
      fs5.rmSync(file(key), { force: true });
    }
  };
  const ctx = await makeCtx({ env: { COOKIE_SECURE: "0", ...env }, log, storage: () => storage });
  await setup(ctx);
  if (env.ADMIN_PASSWORD && await usersCount(ctx) === 0) {
    await ensureOwner(ctx, { login: env.ADMIN_LOGIN || "admin", name: env.ADMIN_NAME || "\u0412\u043B\u0430\u0434\u0435\u043B\u0435\u0446", password: env.ADMIN_PASSWORD });
    log("\u0421\u043E\u0437\u0434\u0430\u043D \u043F\u0435\u0440\u0432\u044B\u0439 \u0432\u043B\u0430\u0434\u0435\u043B\u0435\u0446: " + (env.ADMIN_LOGIN || "admin"));
  }
  log(`\u0413\u043E\u0442\u043E\u0432\u043E: \u0431\u0430\u0437\u0430 ${ctx.db.kind}, Discogs ${ctx.discogs.enabled() ? "\u043F\u043E\u0434\u043A\u043B\u044E\u0447\u0451\u043D" : "\u0431\u0435\u0437 \u0442\u043E\u043A\u0435\u043D\u0430"}`);
  return ctx;
}, Number(env.RETRY_PAUSE_MS) || 3e3);
var app = createApp({ ctx: getCtx, files: publicDir ? staticFiles(publicDir) : void 0 });
var shopDir = publicDir ? path4.join(publicDir, "..", "shop") : "";
var shop = createShopApp({ ctx: getCtx, files: shopDir && fs5.existsSync(shopDir) ? staticFiles(shopDir) : void 0, dir: shopDir });
var handler = (site) => async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : void 0;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) v.forEach((x3) => headers.append(k, x3));
      else if (v != null) headers.set(k, String(v));
    }
    let to = site, p = req.url || "/";
    const sk = site === "shop" ? skladRoute(p) : null;
    if (sk && "redirect" in sk) {
      res.writeHead(308, { Location: sk.redirect });
      res.end();
      return;
    }
    if (sk) {
      to = "app";
      p = sk.path;
    }
    const url = `http://${req.headers.host || "localhost"}${p}`;
    const request = new Request(url, { method: req.method, headers, body: req.method === "GET" || req.method === "HEAD" ? void 0 : body });
    const r = to === "shop" ? await shop.fetch(request, { ip: req.socket.remoteAddress || "" }) : await app.fetch(request, { ip: req.socket.remoteAddress || "" });
    const out = {};
    r.headers.forEach((v, k) => {
      if (k !== "set-cookie") out[k] = v;
    });
    const cookies = r.headers.getSetCookie();
    if (cookies.length) out["set-cookie"] = cookies;
    res.writeHead(r.status, out);
    res.end(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    log("\u041E\u0448\u0438\u0431\u043A\u0430: " + String(e?.stack || e));
    if (!res.headersSent) res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "\u041E\u0448\u0438\u0431\u043A\u0430 \u0441\u0435\u0440\u0432\u0435\u0440\u0430" }));
  }
};
var server = http2.createServer(handler("app"));
if (env.SHOP_PORT) http2.createServer(handler("shop")).listen(Number(env.SHOP_PORT), () => log(`\u0412\u0438\u0442\u0440\u0438\u043D\u0430: \u043F\u043E\u0440\u0442 ${env.SHOP_PORT}`));
var PORT = Number(env.PORT) || 3e3;
server.listen(PORT, () => {
  log(`\u041A\u0430\u043D\u0430\u0432\u043A\u0430 2: \u0441\u043B\u0443\u0448\u0430\u044E \u043F\u043E\u0440\u0442 ${PORT}, \u0431\u0430\u0437\u0430 ${env.YDB_CONNECTION_STRING ? "YDB" : "SQLite"}${publicDir ? "" : " (\u0431\u0435\u0437 \u0444\u0430\u0439\u043B\u043E\u0432 \u043F\u0440\u0438\u043B\u043E\u0436\u0435\u043D\u0438\u044F: \u0441\u043E\u0431\u0435\u0440\u0438\u0442\u0435 npm run build)"}`);
  getCtx().catch((e) => log("\u041E\u0448\u0438\u0431\u043A\u0430 \u0437\u0430\u043F\u0443\u0441\u043A\u0430: " + String(e?.message || e)));
});
var stop = async () => {
  server.close();
  try {
    const ctx = await Promise.race([getCtx(), new Promise((r) => setTimeout(() => r(null), 500))]);
    await ctx?.db.close();
  } catch {
  }
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
