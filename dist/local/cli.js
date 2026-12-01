var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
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
        const name = "p" + params.length;
        params.push({ name, type, value: list2, list: true });
        conds.push(`${col} IN $${name}`);
      } else {
        const names = list2.map((v) => {
          const name = "p" + params.length;
          params.push({ name, type, value: v, list: false });
          return "$" + name;
        });
        conds.push(`${col} IN (${names.join(", ")})`);
      }
    } else {
      if (value == null) throw new Error("\u0421\u0440\u0430\u0432\u043D\u0435\u043D\u0438\u0435 \u0441 \u043F\u0443\u0441\u0442\u044B\u043C \u0437\u043D\u0430\u0447\u0435\u043D\u0438\u0435\u043C: " + col);
      const name = "p" + params.length;
      params.push({ name, type, value, list: false });
      conds.push(`${col} ${op} $${name}`);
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
    t = (name, key, cols, indexes) => ({ name, key, cols, indexes });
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
    const name = "d" + i++;
    params[name] = new List(...[...rows.values()].map((r) => keyStruct(table, r)));
    parts.push(`DELETE FROM ${table.name} ON SELECT * FROM AS_TABLE($${name});`);
  }
  for (const [table, rows] of buf.upserts) {
    if (!rows.size) continue;
    const name = "w" + i++;
    params[name] = new List(...[...rows.values()].map((r) => rowStruct(table, r)));
    parts.push(`UPSERT INTO ${table.name} SELECT * FROM AS_TABLE($${name});`);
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
  const stats = newStats();
  const txTimeout = opts.txTimeoutMs ?? 25e3;
  async function run(q, text, params, readOnly = false) {
    let x = q`${unsafe(text)}`;
    for (const [k, v] of Object.entries(params)) x = x.parameter(k, v);
    if (readOnly && q === sql) x = x.idempotent(true).timeout(15e3);
    stats.queries++;
    const res = await x;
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
    stats.rowsRead += rows.length;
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
    stats,
    ...base,
    async tx(fn) {
      stats.txs++;
      let attempt = 0;
      let after = [];
      const result = await sql.begin({ isolation: "serializableReadWrite", idempotent: true, signal: AbortSignal.timeout(txTimeout) }, async (tq) => {
        if (attempt++) stats.retries++;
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
          stats.rowsWritten += buf.size;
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
    async hasTable(name) {
      if (!/^[a-z_][a-z0-9_]*$/i.test(name)) return false;
      try {
        await run(sql, `SELECT * FROM ${name} LIMIT 0;`, {}, true);
        return true;
      } catch (e) {
        if (/SCHEME_ERROR|not found|Cannot find table|does not exist/i.test(String(e.message))) return false;
        throw e;
      }
    },
    async readLegacy(name, keyCols, types, where = []) {
      if (!/^[a-z_][a-z0-9_]*$/i.test(name)) throw new Error("\u041D\u0435\u0432\u0435\u0440\u043D\u043E\u0435 \u0438\u043C\u044F \u0442\u0430\u0431\u043B\u0438\u0446\u044B");
      const def = { name, key: keyCols, cols: types };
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
import fs2 from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
function openSqlite(file) {
  if (file !== ":memory:") fs2.mkdirSync(path.dirname(file), { recursive: true });
  let db;
  try {
    db = new DatabaseSync(file);
  } catch (e) {
    throw new DbError(`\u041D\u0435 \u043E\u0442\u043A\u0440\u044B\u0432\u0430\u0435\u0442\u0441\u044F \u0444\u0430\u0439\u043B \u0431\u0430\u0437\u044B ${file}: ${e.message}`, "unavailable");
  }
  db.exec("PRAGMA busy_timeout = 15000");
  if (file !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  const stats = newStats();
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
  const norm2 = (r) => {
    const out = {};
    for (const [k, v] of Object.entries(r)) out[k] = typeof v === "bigint" ? Number(v) : v;
    return out;
  };
  const reader = {
    async get(table, key) {
      const k = keyRow(table, key);
      const sql = `SELECT * FROM ${table.name} WHERE ${table.key.map((c) => `${c} = $${c}`).join(" AND ")}`;
      stats.queries++;
      const r = prep(sql).get(k);
      if (r) stats.rowsRead++;
      return r ? norm2(r) : null;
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
      stats.queries++;
      const rows = prep(b.text).all(toParams(b)).map(norm2);
      stats.rowsRead += rows.length;
      return rows;
    }
  };
  function flush(buf) {
    for (const [table, rows] of buf.deletes) {
      const sql = `DELETE FROM ${table.name} WHERE ${table.key.map((c) => `${c} = $${c}`).join(" AND ")}`;
      for (const r of rows.values()) {
        prep(sql).run(r);
        stats.rowsWritten++;
      }
    }
    for (const [table, rows] of buf.upserts) {
      const cols = Object.keys(table.cols);
      const sql = `INSERT OR REPLACE INTO ${table.name} (${cols.join(", ")}) VALUES (${cols.map((c) => "$" + c).join(", ")})`;
      for (const r of rows.values()) {
        prep(sql).run(r);
        stats.rowsWritten++;
      }
    }
    if (buf.size) stats.queries++;
  }
  let queue = Promise.resolve();
  let closed = false;
  const api = {
    kind: "sqlite",
    stats,
    ...reader,
    tx(fn) {
      const run = queue.then(async () => {
        if (closed) throw new DbError("\u0411\u0430\u0437\u0430 \u0437\u0430\u043A\u0440\u044B\u0442\u0430", "unavailable");
        stats.txs++;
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
        for (const [name, cols2] of Object.entries(t2.indexes || {})) {
          cols2.forEach((c) => colType(t2, c));
          db.exec(`CREATE INDEX IF NOT EXISTS ${t2.name}_${name} ON ${t2.name} (${cols2.join(", ")})`);
        }
      }
    },
    async clearTable(table) {
      await api.tx(async () => {
        db.exec(`DELETE FROM ${table.name}`);
      });
    },
    async hasTable(name) {
      return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = $n`).get({ n: name });
    },
    async readLegacy(name, _keyCols, _types, where = []) {
      if (!/^[a-z_][a-z0-9_]*$/i.test(name)) throw new Error("\u041D\u0435\u0432\u0435\u0440\u043D\u043E\u0435 \u0438\u043C\u044F \u0442\u0430\u0431\u043B\u0438\u0446\u044B");
      stats.queries++;
      const rows = db.prepare(`SELECT * FROM ${name}`).all().map(norm2).filter((r) => where.every(([c, op, v]) => op === "=" && r[c] === v));
      stats.rowsRead += rows.length;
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

// src/local/cli.ts
import fs3 from "node:fs";
import path2 from "node:path";
import readline from "node:readline";

// src/server/boot.ts
init_db();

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
  for (const x of fmt(tz).formatToParts(new Date(ms))) if (x.type !== "literal") p[x.type] = Number(x.value);
  return { y: p.year, m: p.month, d: p.day, h: p.hour % 24, min: p.minute, s: p.second };
}
var pad = (n) => String(n).padStart(2, "0");
function localDay(t2, tz = DEFAULT_TZ) {
  const ms = typeof t2 === "number" ? t2 : new Date(t2).getTime();
  const p = localParts(ms, tz);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
}
var localMonth = (t2, tz = DEFAULT_TZ) => localDay(t2, tz).slice(0, 7);

// src/server/config.ts
function loadConfig(env = process.env) {
  const tz = env.TZ_NAME && isValidTz(env.TZ_NAME) ? env.TZ_NAME : DEFAULT_TZ;
  return {
    tz,
    discogsToken: (env.DISCOGS_TOKEN || "").trim(),
    discogsApi: (env.DISCOGS_API || "https://api.discogs.com").replace(/\/+$/, ""),
    cookieSecure: env.COOKIE_SECURE !== "0",
    backupBucket: (env.BACKUP_BUCKET || "").trim(),
    backupKeep: Math.max(3, Number(env.BACKUP_KEEP) || 30),
    storageApi: (env.STORAGE_API || "https://storage.yandexcloud.net").replace(/\/+$/, ""),
    version: env.APP_VERSION || "2.0.0",
    itunesApi: (env.ITUNES_API || "https://itunes.apple.com").replace(/\/+$/, ""),
    maxApi: (env.MAX_API || "https://platform-api2.max.ru").replace(/\/+$/, ""),
    maxToken: (env.MAX_BOT_TOKEN || "").trim(),
    maxChat: (env.MAX_CHAT_ID || "").trim(),
    maxCaFile: (env.MAX_CA_FILE || "").trim(),
    mailApi: (env.MAIL_API || "https://postbox.cloud.yandex.net").replace(/\/+$/, ""),
    appUrl: (env.APP_URL || "").trim().replace(/\/+$/, ""),
    payMode: env.PAY_MODE === "fake" ? "fake" : "none",
    shopOrigins: (env.SHOP_ORIGINS || "https://kanavka.store,https://www.kanavka.store").split(/[,;]/).map((s) => s.trim().replace(/\/+$/, "")).filter((s) => /^https?:\/\/[^\s/]+$/.test(s)),
    vapidKey: (env.VAPID_KEY || "").trim(),
    pushAnyHost: env.PUSH_ANY_HOST === "1",
    itunesCountries: (env.ITUNES_COUNTRIES || "RU,US").split(",").map((s) => s.trim().toUpperCase()).filter((s) => /^[A-Z]{2}$/.test(s))
  };
}

// src/server/errors.ts
var HttpError = class extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
};
var bad = (m, extra) => new HttpError(400, m, extra);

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
  return list2.map((r, i) => ({ r, i, s: score(r) })).sort((a, b) => a.s - b.s || a.i - b.i).map((x) => x.r);
}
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
  async function call(path3, notFoundMessage) {
    if (!o.token) throw new HttpError(503, "Discogs \u043D\u0435 \u043F\u043E\u0434\u043A\u043B\u044E\u0447\u0451\u043D: \u043D\u0430 \u0441\u0435\u0440\u0432\u0435\u0440\u0435 \u043D\u0435 \u0437\u0430\u0434\u0430\u043D \u0442\u043E\u043A\u0435\u043D DISCOGS_TOKEN");
    for (let attempt = 0; ; attempt++) {
      await slot();
      let res;
      try {
        res = await f(o.api + path3, {
          headers: { Authorization: `Discogs token=${o.token}`, "User-Agent": UA, Accept: "application/json" },
          signal: AbortSignal.timeout(timeout)
        });
      } catch (e) {
        const name = e?.name;
        if (name === "TimeoutError" || name === "AbortError") throw new HttpError(504, `Discogs \u043D\u0435 \u043E\u0442\u0432\u0435\u0442\u0438\u043B \u0437\u0430 ${Math.round(timeout / 1e3)} \u0441\u0435\u043A\u0443\u043D\u0434. \u041F\u043E\u043F\u0440\u043E\u0431\u0443\u0439\u0442\u0435 \u0435\u0449\u0451 \u0440\u0430\u0437.`);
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
        return [...seen.values()].map((r, i) => ({ r, i })).sort((a, b) => Number(isMelodiya(b.r)) - Number(isMelodiya(a.r)) || a.i - b.i).map((x) => x.r).slice(0, 16);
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
        return [...seen.values()].map((r, i) => ({ r, i })).sort((a, b) => vinyl(a.r) - vinyl(b.r) || a.i - b.i).map((x) => x.r).slice(0, 12);
      });
    },
    async release(id) {
      if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, "\u041D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u043D\u043E\u043C\u0435\u0440 \u0440\u0435\u043B\u0438\u0437\u0430 Discogs");
      return trimRelease(await call(`/releases/${id}`, "\u0420\u0435\u043B\u0438\u0437 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D \u043D\u0430 Discogs"), new Date(now()).toISOString());
    }
  };
}

// src/server/domain/itunes.ts
function norm(s) {
  return String(s ?? "").toLowerCase().replace(/ё/g, "\u0435").replace(/\(.*?\)|\[.*?\]/g, " ").replace(/\b(remaster(ed)?|\d{4} remaster(ed)?|mono|stereo|version|edit|bonus track)\b/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}
function similar(a, b) {
  const x = norm(a), y = norm(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) return 0.9;
  const A = new Set(x.split(" ")), B = new Set(y.split(" "));
  const common = [...A].filter((w) => B.has(w)).length;
  return common / Math.max(A.size, B.size);
}
function createItunes(o = {}) {
  const api = (o.api || "https://itunes.apple.com").replace(/\/+$/, "");
  const countries = o.countries?.length ? o.countries : ["RU", "US"];
  const f = o.fetch || fetch;
  const timeout = o.timeoutMs ?? 6e3;
  async function get(path3, params) {
    const res = await f(`${api}${path3}?${new URLSearchParams(params)}`, { signal: AbortSignal.timeout(timeout), headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`iTunes \u043E\u0442\u0432\u0435\u0442\u0438\u043B ${res.status}`);
    const data = await res.json();
    return data.results || [];
  }
  const toAlbum = (items) => {
    const col = items.find((x) => x.wrapperType === "collection");
    const songs = items.filter((x) => x.wrapperType === "track" && x.kind === "song" && x.previewUrl && /^https:\/\//.test(String(x.previewUrl))).map((x) => ({ title: String(x.trackName || ""), n: Number(x.trackNumber) || 0, disc: Number(x.discNumber) || 1, ms: Number(x.trackTimeMillis) || 0, preview: String(x.previewUrl) })).sort((a, b) => a.disc - b.disc || a.n - b.n);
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
        const best = found.map((x) => ({ x, s: similar(x.collectionName, album) + (artist ? similar(x.artistName, artist) : 1) })).filter((c) => c.s >= 1.5 && similar(c.x.artistName, artist || c.x.artistName) >= 0.6).sort((a2, b) => b.s - a2.s)[0];
        if (!best) continue;
        const a = toAlbum(await get("/lookup", { id: String(best.x.collectionId), entity: "song", country, limit: "200" }));
        if (a) return a;
      }
      return null;
    }
  };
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
  const call = async (method, path3, body, timeoutMs = 6e3) => {
    const r = await send(method, o.api + path3, { Authorization: o.token, ...body ? { "Content-Type": "application/json" } : {} }, body ? JSON.stringify(body) : void 0, timeoutMs);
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
function findByCode(updates, code) {
  for (const u of [...updates].reverse()) {
    if (u.update_type === "bot_started" && u.user && String(u.payload || "") === code) return { user_id: Number(u.user.user_id), name: String(u.user.name || u.user.first_name || "") };
    const m = u.message;
    if (u.update_type === "message_created" && m?.sender && new RegExp(`(^|\\D)${code}(\\D|$)`).test(String(m.body?.text || ""))) {
      return { user_id: Number(m.sender.user_id), name: String(m.sender.name || m.sender.first_name || "") };
    }
  }
  return null;
}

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

// src/server/domain/webpush.ts
import crypto from "node:crypto";
var b64u = (b) => Buffer.from(b).toString("base64url");
var hmac = (key, data) => crypto.createHmac("sha256", key).update(data).digest();
function vapidFromEnv(key) {
  const k = (key || "").trim();
  if (!k) return null;
  let priv;
  try {
    priv = crypto.createPrivateKey({ key: Buffer.from(k, "base64url"), format: "der", type: "pkcs8" });
  } catch {
    return null;
  }
  if (priv.asymmetricKeyType !== "ec" || priv.asymmetricKeyDetails?.namedCurve !== "prime256v1") return null;
  const jwk = crypto.createPublicKey(priv).export({ format: "jwk" });
  const pub = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  return {
    publicKey: b64u(pub),
    jwt(aud, subject, nowSec) {
      const head = b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
      const body = b64u(Buffer.from(JSON.stringify({ aud, exp: nowSec + 12 * 3600, sub: subject })));
      const sig = crypto.sign("sha256", Buffer.from(`${head}.${body}`), { key: priv, dsaEncoding: "ieee-p1363" });
      return `${head}.${body}.${b64u(sig)}`;
    }
  };
}
function encrypt(payload, p256dh, auth, t2) {
  const uaPublic = Buffer.from(p256dh, "base64url");
  const authSecret = Buffer.from(auth, "base64url");
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error("\u043D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u043A\u043B\u044E\u0447 \u043F\u043E\u0434\u043F\u0438\u0441\u043A\u0438 p256dh");
  if (authSecret.length < 16) throw new Error("\u043D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u0441\u0435\u043A\u0440\u0435\u0442 \u043F\u043E\u0434\u043F\u0438\u0441\u043A\u0438 auth");
  const ecdh = t2?.ephemeral || crypto.createECDH("prime256v1");
  if (!t2?.ephemeral) ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const secret = ecdh.computeSecret(uaPublic);
  const salt = t2?.salt || crypto.randomBytes(16);
  const prkKey = hmac(authSecret, secret);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0"), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: nonce\0"), Buffer.from([1])])).subarray(0, 12);
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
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

// src/server/boot.ts
function makeLog(json3) {
  return (msg, extra) => {
    const level = /^(Ошибка|База|Нет таблиц)/.test(msg) ? "ERROR" : "INFO";
    if (json3) console.log(JSON.stringify({ level, msg: extra === void 0 ? msg : `${msg} ${typeof extra === "string" ? extra : JSON.stringify(extra)}` }));
    else console.log(msg, extra ?? "");
  };
}
async function openDbFromEnv(env, credentials, log) {
  const cs = env.YDB_CONNECTION_STRING || "";
  if (cs) {
    let cred;
    if (env.YDB_ANONYMOUS === "1") {
      const { AnonymousCredentialsProvider } = await import("@ydbjs/auth/anonymous");
      cred = new AnonymousCredentialsProvider();
    } else if (env.YDB_ACCESS_TOKEN) {
      const { AccessTokenCredentialsProvider } = await import("@ydbjs/auth/access-token");
      cred = new AccessTokenCredentialsProvider({ token: env.YDB_ACCESS_TOKEN });
    } else if (credentials) {
      cred = await credentials();
    } else {
      throw new DbError("\u0414\u043B\u044F \u043F\u043E\u0434\u043A\u043B\u044E\u0447\u0435\u043D\u0438\u044F \u043A YDB \u0441 \u043A\u043E\u043C\u043F\u044C\u044E\u0442\u0435\u0440\u0430 \u043D\u0443\u0436\u0435\u043D IAM-\u0442\u043E\u043A\u0435\u043D: YDB_ACCESS_TOKEN=$(yc iam create-token)", "unavailable");
    }
    log?.("\u041F\u043E\u0434\u043A\u043B\u044E\u0447\u0430\u044E\u0441\u044C \u043A \u0431\u0430\u0437\u0435 YDB\u2026");
    const { openYdb: openYdb2 } = await Promise.resolve().then(() => (init_ydb(), ydb_exports));
    return openYdb2(cs, { credentials: cred, connectTimeoutMs: Number(env.YDB_CONNECT_TIMEOUT_MS) || 1e4 });
  }
  const path3 = await import("node:path");
  const dir = env.DATA_DIR || path3.join(process.cwd(), "data");
  log?.("\u041F\u043E\u0434\u043A\u043B\u044E\u0447\u0430\u044E\u0441\u044C \u043A \u0431\u0430\u0437\u0435 SQLite: " + path3.join(dir, "kanavka2.db"));
  const { openSqlite: openSqlite2 } = await Promise.resolve().then(() => (init_sqlite(), sqlite_exports));
  return openSqlite2(path3.join(dir, "kanavka2.db"));
}
var siteOf = (appUrl) => {
  try {
    return new URL(appUrl).origin;
  } catch {
    return "https://kanavka.store";
  }
};
async function makeCtx(o = {}) {
  const env = o.env || process.env;
  const cfg = { ...loadConfig(env), ...o.cfg || {} };
  const log = o.log || makeLog(false);
  const db = o.db || await openDbFromEnv(env, o.credentials, log);
  if (!o.db && db.ensureColumns) {
    const { ALL_TABLES: ALL_TABLES2 } = await Promise.resolve().then(() => (init_schema(), schema_exports));
    try {
      await db.ensureColumns(ALL_TABLES2);
    } catch (e) {
      log("\u041E\u0448\u0438\u0431\u043A\u0430: \u043D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u0434\u043E\u043F\u0438\u0441\u0430\u0442\u044C \u043A\u043E\u043B\u043E\u043D\u043A\u0438 \u0432 \u0442\u0430\u0431\u043B\u0438\u0446\u044B \u2014 " + String(e?.message || e));
    }
  }
  const clock = o.clock || Date.now;
  const discogs = createDiscogs({ token: cfg.discogsToken, api: cfg.discogsApi, fetch: o.fetch, now: clock });
  const itunes = createItunes({ api: cfg.itunesApi, countries: cfg.itunesCountries, fetch: o.fetch });
  const max = createMax({ api: cfg.maxApi, token: cfg.maxToken, caFile: cfg.maxCaFile, fetch: o.fetch, log });
  const mail = createMail({ api: cfg.mailApi, token: o.mailToken || (() => env.MAIL_TOKEN || ""), fetch: o.fetch, log });
  const push = createPush({ key: cfg.vapidKey, subject: siteOf(cfg.appUrl), fetch: o.fetch, now: clock, allowAnyHost: cfg.pushAnyHost });
  return { db, cfg, clock, discogs, itunes, max, mail, push, storage: o.storage, log };
}

// src/server/admin.ts
import { randomInt } from "node:crypto";

// src/server/domain/popularity.ts
init_schema();

// src/server/domain/records.ts
init_schema();

// src/shared/codes.ts
var barcodeKey = (s) => String(s ?? "").replace(/\D/g, "").replace(/^0+/, "");
function parseBarcodes(v) {
  const parts = Array.isArray(v) ? v : String(v ?? "").split(/[,;\n]+/);
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const x of parts) {
    const d = String(x ?? "").replace(/\D/g, "");
    if (d.length < 8 || d.length > 14) continue;
    const k = barcodeKey(d);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(d);
  }
  return out;
}
var isCassette = (media) => /^(кассет|MC$|cass)/i.test(String(media ?? ""));
var ownerOf = (id) => /^SD/i.test(String(id ?? "")) ? "SD" : "KN";
var SOURCES = { shop: "\u041C\u0430\u0433\u0430\u0437\u0438\u043D", avito: "\u0410\u0432\u0438\u0442\u043E", fair: "\u042F\u0440\u043C\u0430\u0440\u043A\u0430", site: "\u0421\u0430\u0439\u0442" };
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
  for (const part of s.split(/[,;]/).map((x) => x.trim()).filter(Boolean)) {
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
var stylesOf = (text) => [...new Set(String(text || "").split(",").map((x) => x.trim()).filter(Boolean))];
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
var toRole = (v) => v === "owner" || v === "cashier" ? v : "seller";
var UNTRACKED = {
  MELODIYA: { name: "\u041C\u0435\u043B\u043E\u0434\u0438\u044F", album: "\u0411\u0435\u0437 \u0443\u0447\u0451\u0442\u0430, \u0431\u0435\u0437 \u0448\u0442\u0440\u0438\u0445\u043A\u043E\u0434\u0430", mark: "\u041C" },
  CASSETTE: { name: "\u041A\u0430\u0441\u0441\u0435\u0442\u0430", album: "\u0411\u0435\u0437 \u0443\u0447\u0451\u0442\u0430", mark: "\u041A" }
};
var UNTRACKED_NAME = UNTRACKED.MELODIYA.name;
var isUntracked = (id) => typeof id === "string" && Object.prototype.hasOwnProperty.call(UNTRACKED, id);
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

// src/server/domain/context.ts
var iso = (ms) => new Date(ms).toISOString();

// src/server/domain/records.ts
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
async function allRecs(db, opts = {}) {
  const all = (await db.scanAll(T.records)).map(fromRow);
  return opts.untracked ? all : all.filter((r) => !isUntracked(r.id));
}
var codeNumber = (id) => {
  const m = /^(KN|SD)(\d+)$/.exec(id);
  return m ? Number(m[2]) : null;
};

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
async function refreshPop(ctx, o = {}) {
  const limit = Math.max(0, Math.min(Number(o.limit ?? 200) || 0, 1e3));
  const budget = o.budgetMs ?? 24e4;
  const maxAge = o.maxAgeMs ?? POP_MAX_AGE_MS;
  if (!ctx.discogs.enabled()) return { ok: true, updated: 0, remaining: 0, failed: 0, total: 0, text: "Discogs \u043D\u0435 \u043F\u043E\u0434\u043A\u043B\u044E\u0447\u0451\u043D (\u043D\u0435\u0442 DISCOGS_TOKEN) \u2014 \u043F\u043E\u043F\u0443\u043B\u044F\u0440\u043D\u043E\u0441\u0442\u044C \u043D\u0435 \u043E\u0431\u043D\u043E\u0432\u043B\u044F\u043B\u0430\u0441\u044C." };
  const start = ctx.clock();
  const [recs, pops] = await Promise.all([allRecs(ctx.db), popMap(ctx.db)]);
  const ids = [...new Set(recs.filter((r) => !r.archived && r.qty > 0 && r.discogs_id).map((r) => Number(r.discogs_id)))];
  const due = ids.filter((id) => {
    const p = pops.get(id);
    return !p || !p.genres || start - p.at > maxAge;
  }).sort((a, b) => (pops.get(a)?.at ?? -1) - (pops.get(b)?.at ?? -1));
  let updated = 0, failed = 0, stop = "";
  for (const id of due) {
    if (updated + failed >= limit) break;
    if (ctx.clock() - start > budget) {
      stop = "\u0432\u0440\u0435\u043C\u044F";
      break;
    }
    try {
      const rel = await ctx.discogs.release(id);
      const now = ctx.clock();
      await ctx.db.tx(async (tx) => {
        tx.upsert(T.discogs, { id: rel.id, data: JSON.stringify(rel), fetched_at: rel.fetched_at });
        tx.upsert(T.pop, popRow(rel, now));
      });
      updated++;
    } catch (e) {
      const st = e.status;
      if (st === 429 || st === 502 || st === 503 || st === 504) {
        stop = String(e.message || "Discogs \u043D\u0435\u0434\u043E\u0441\u0442\u0443\u043F\u0435\u043D");
        break;
      }
      failed++;
      if (st === 404 || st === 400) await ctx.db.tx(async (tx) => {
        tx.upsert(T.pop, { id, n_have: 0, n_want: 0, fetched_ms: ctx.clock(), genres: "[]", styles: "[]" });
      });
    }
  }
  const remaining = Math.max(0, due.length - updated - failed);
  return {
    ok: true,
    updated,
    failed,
    remaining,
    total: ids.length,
    text: `\u041F\u043E\u043F\u0443\u043B\u044F\u0440\u043D\u043E\u0441\u0442\u044C Discogs: \u043E\u0431\u043D\u043E\u0432\u043B\u0435\u043D\u043E ${updated}${failed ? `, \u043D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C ${failed}` : ""}, \u043E\u0441\u0442\u0430\u043B\u043E\u0441\u044C ${remaining} \u0438\u0437 ${ids.length} \u0440\u0435\u043B\u0438\u0437\u043E\u0432 \u0432 \u043D\u0430\u043B\u0438\u0447\u0438\u0438.` + (stop ? ` \u041E\u0441\u0442\u0430\u043D\u043E\u0432\u0438\u043B\u0441\u044F: ${stop}.` : "")
  };
}

// src/server/admin.ts
init_schema();

// src/server/domain/users.ts
init_schema();
import crypto2 from "node:crypto";

// src/server/domain/ops.ts
init_schema();

// src/shared/uuid.ts
var hex = (n, len) => n.toString(16).padStart(len, "0");
function format(ms, randA, tail) {
  const t2 = hex(ms, 12);
  const b = Array.from(tail, (x) => hex(x, 2)).join("");
  const variant = (tail[0] & 63 | 128).toString(16).padStart(2, "0");
  return `${t2.slice(0, 8)}-${t2.slice(8, 12)}-7${hex(randA & 4095, 3)}-${variant}${b.slice(2, 4)}-${b.slice(4, 16)}`;
}
function uuidv7FromBytes(ms, bytes) {
  const randA = (bytes[0] << 8 | bytes[1]) & 4095;
  return format(ms, randA, bytes.subarray(2, 10));
}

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

// src/server/domain/users.ts
var MIN_PASSWORD = 8;
var WINDOW_MS = 15 * 6e4;
function hashPassword(pw) {
  const salt = crypto2.randomBytes(16).toString("hex");
  return `${salt}:${crypto2.scryptSync(pw, salt, 64).toString("hex")}`;
}
var DUMMY = hashPassword(crypto2.randomBytes(12).toString("hex"));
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
async function dropSessions(tx, login, keep) {
  const rows = await tx.select(T.sessions, { index: "by_login", where: [["login", "=", login]] });
  for (const r of rows) if (r.id !== keep) tx.delete(T.sessions, { id: String(r.id) });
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
    const name = String(body.name ?? "").trim().slice(0, 60) || prev?.name || l;
    tx.upsert(T.users, toRow2({ login: l, name, pass_hash: hash, role: "owner", disabled: false, created_at: prev?.created_at || iso(now), updated_at: iso(now) }));
    if (prev) await dropSessions(tx, l);
    return { ok: true, login: l, created: !prev };
  });
}
async function usersCount(ctx) {
  return (await ctx.db.scanAll(T.users)).length;
}

// src/server/domain/check.ts
init_schema();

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

// src/server/domain/check.ts
function checksums(recs, moves, tz) {
  const byMonth = {};
  const cancelled = new Set(moves.filter((m) => m.cancels).map((m) => m.cancels));
  for (const m of moves) {
    if (!MONEY_KINDS.includes(m.kind) || m.cancels || cancelled.has(m.id)) continue;
    const k = `${localMonth(m.created_at, tz)} ${ownerOf(m.record_id)}`;
    const x = byMonth[k] || (byMonth[k] = { count: 0, sum: 0 });
    x.count += -m.delta;
    x.sum += -m.delta * (m.price || 0);
  }
  return {
    records: recs.length,
    archived: recs.filter((r) => r.archived).length,
    qty_total: recs.reduce((a, r) => a + r.qty, 0),
    value_total: recs.reduce((a, r) => a + r.qty * (r.price || 0), 0),
    linked: recs.filter((r) => r.discogs_id).length,
    barcodes: recs.reduce((a, r) => a + new Set(r.barcodes.map(barcodeKey)).size, 0),
    movements: moves.length,
    revenue_by_month: Object.fromEntries(Object.entries(byMonth).sort())
  };
}
async function checkData(db, tz) {
  const problems = [];
  const add = (kind, message) => {
    if (problems.length < 500) problems.push({ kind, message });
  };
  const [recRows, mvRows, opRows, bcRows, stRows, scanRows, countRows, dailyRows, userRows] = await Promise.all([
    db.scanAll(T.records),
    db.scanAll(T.movements),
    db.scanAll(T.ops),
    db.scanAll(T.barcodes),
    db.scanAll(T.stocktakes),
    db.scanAll(T.scans),
    db.scanAll(T.counts),
    db.scanAll(T.daily),
    db.scanAll(T.users)
  ]);
  const recs = recRows.map(fromRow);
  const moves = mvRows.map(mvFromRow).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const ops = new Map(opRows.map((r) => {
    const o = opFromRow(r);
    return [o.id, o];
  }));
  const recById = new Map(recs.map((r) => [r.id, r]));
  const mvById = new Map(moves.map((m) => [m.id, m]));
  const run = /* @__PURE__ */ new Map(), lastMv = /* @__PURE__ */ new Map();
  for (const m of moves) {
    if (!recById.has(m.record_id)) add("\u0436\u0443\u0440\u043D\u0430\u043B", `\u0417\u0430\u043F\u0438\u0441\u044C ${m.id}: \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 ${m.record_id} \u043D\u0435\u0442 \u0432 \u043A\u0430\u0442\u0430\u043B\u043E\u0433\u0435`);
    const q = isUntracked(m.record_id) ? 0 : (run.get(m.record_id) || 0) + m.delta;
    run.set(m.record_id, q);
    lastMv.set(m.record_id, m.id);
    if (q !== m.qty_after) add("\u0436\u0443\u0440\u043D\u0430\u043B", `${m.record_id}: \u043F\u043E\u0441\u043B\u0435 \u0437\u0430\u043F\u0438\u0441\u0438 ${m.id} \u043E\u0441\u0442\u0430\u0442\u043E\u043A \u043F\u043E \u0436\u0443\u0440\u043D\u0430\u043B\u0443 ${q}, \u0430 \u0437\u0430\u043F\u0438\u0441\u0430\u043D\u043E ${m.qty_after}`);
    if (q < 0 && m.legacy_id == null) add("\u0436\u0443\u0440\u043D\u0430\u043B", `${m.record_id}: \u043E\u0441\u0442\u0430\u0442\u043E\u043A \u0443\u0445\u043E\u0434\u0438\u0442 \u0432 \u043C\u0438\u043D\u0443\u0441 (${q}) \u043F\u043E\u0441\u043B\u0435 \u0437\u0430\u043F\u0438\u0441\u0438 ${m.id}`);
  }
  for (const r of recs) {
    if (!Number.isSafeInteger(r.qty) || r.qty < 0) add("\u043E\u0441\u0442\u0430\u0442\u043E\u043A", `${r.id}: \u043D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u043E\u0441\u0442\u0430\u0442\u043E\u043A ${r.qty}`);
    const j = run.get(r.id) || 0;
    if (j !== r.qty) add("\u043E\u0441\u0442\u0430\u0442\u043E\u043A", `${r.id}: \u0432 \u043A\u0430\u0440\u0442\u043E\u0447\u043A\u0435 ${r.qty} \u0448\u0442., \u043F\u043E \u0436\u0443\u0440\u043D\u0430\u043B\u0443 ${j} \u0448\u0442.`);
    if ((lastMv.get(r.id) || null) !== (r.last_mv || null)) add("\u043E\u0441\u0442\u0430\u0442\u043E\u043A", `${r.id}: \u043F\u043E\u0441\u043B\u0435\u0434\u043D\u044F\u044F \u0437\u0430\u043F\u0438\u0441\u044C \u0436\u0443\u0440\u043D\u0430\u043B\u0430 \u043D\u0435 \u0441\u043E\u0432\u043F\u0430\u0434\u0430\u0435\u0442 \u0441 \u043A\u0430\u0440\u0442\u043E\u0447\u043A\u043E\u0439`);
  }
  for (const m of moves) {
    const op = ops.get(m.op_id);
    if (!op) {
      add("\u0447\u0435\u043A\u0438", `\u0417\u0430\u043F\u0438\u0441\u044C ${m.id}: \u043D\u0435\u0442 \u043E\u043F\u0435\u0440\u0430\u0446\u0438\u0438 ${m.op_id}`);
      continue;
    }
    if (!op.lines.some((l) => l.mid === m.id)) add("\u0447\u0435\u043A\u0438", `\u0417\u0430\u043F\u0438\u0441\u044C ${m.id} \u043D\u0435 \u0432\u0445\u043E\u0434\u0438\u0442 \u0432 \u0441\u0442\u0440\u043E\u043A\u0438 \u043E\u043F\u0435\u0440\u0430\u0446\u0438\u0438 ${m.op_id}`);
    if (m.cancels) {
      const orig = mvById.get(m.cancels);
      if (!orig) add("\u043E\u0442\u043C\u0435\u043D\u044B", `\u0417\u0430\u043F\u0438\u0441\u044C ${m.id} \u043E\u0442\u043C\u0435\u043D\u044F\u0435\u0442 \u043D\u0435\u0441\u0443\u0449\u0435\u0441\u0442\u0432\u0443\u044E\u0449\u0443\u044E ${m.cancels}`);
      else if (orig.delta !== -m.delta || orig.record_id !== m.record_id) add("\u043E\u0442\u043C\u0435\u043D\u044B", `\u0417\u0430\u043F\u0438\u0441\u044C ${m.id} \u043D\u0435 \u0437\u0435\u0440\u043A\u0430\u043B\u044C\u043D\u0430 \u043E\u0442\u043C\u0435\u043D\u0451\u043D\u043D\u043E\u0439 ${m.cancels}`);
    }
  }
  for (const op of ops.values()) {
    for (const l of op.lines) {
      const m = mvById.get(l.mid);
      if (!m) {
        add("\u0447\u0435\u043A\u0438", `\u041E\u043F\u0435\u0440\u0430\u0446\u0438\u044F ${op.id}: \u0441\u0442\u0440\u043E\u043A\u0438 ${l.mid} \u043D\u0435\u0442 \u0432 \u0436\u0443\u0440\u043D\u0430\u043B\u0435`);
        continue;
      }
      if (m.op_id !== op.id) add("\u0447\u0435\u043A\u0438", `\u041E\u043F\u0435\u0440\u0430\u0446\u0438\u044F ${op.id}: \u0441\u0442\u0440\u043E\u043A\u0430 ${l.mid} \u0437\u0430\u043F\u0438\u0441\u0430\u043D\u0430 \u0441 \u0434\u0440\u0443\u0433\u043E\u0439 \u043E\u043F\u0435\u0440\u0430\u0446\u0438\u0435\u0439`);
      if (l.cancelled_by) {
        const c = mvById.get(l.cancelled_by);
        if (!c || c.cancels !== l.mid) add("\u043E\u0442\u043C\u0435\u043D\u044B", `\u041E\u043F\u0435\u0440\u0430\u0446\u0438\u044F ${op.id}: \u043E\u0442\u043C\u0435\u043D\u0430 \u0441\u0442\u0440\u043E\u043A\u0438 ${l.mid} \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430 \u0432 \u0436\u0443\u0440\u043D\u0430\u043B\u0435`);
      }
    }
    if (op.kind === "sale") {
      const sold = /* @__PURE__ */ new Map(), back = /* @__PURE__ */ new Map();
      for (const l of op.lines) if (!l.cancelled_by) sold.set(l.record_id, (sold.get(l.record_id) || 0) - l.delta);
      for (const r of op.returns) if (!r.cancelled_by) back.set(r.record_id, (back.get(r.record_id) || 0) + r.count);
      for (const [id, n] of back) if (n > (sold.get(id) || 0)) add("\u0432\u043E\u0437\u0432\u0440\u0430\u0442\u044B", `\u0427\u0435\u043A ${op.id}: \u043F\u043E ${id} \u0432\u0435\u0440\u043D\u0443\u043B\u0438 ${n}, \u0430 \u043F\u0440\u043E\u0434\u0430\u043B\u0438 ${sold.get(id) || 0}`);
    }
  }
  const want = /* @__PURE__ */ new Set();
  for (const r of recs) for (const b of r.barcodes) {
    const k = barcodeKey(b);
    if (k) want.add(k + " " + r.id);
  }
  const have = new Set(bcRows.map((b) => `${b.code} ${b.record_id}`));
  for (const k of want) if (!have.has(k)) add("\u0448\u0442\u0440\u0438\u0445\u043A\u043E\u0434\u044B", `\u041D\u0435\u0442 \u0441\u0442\u0440\u043E\u043A\u0438 \u043F\u043E\u0438\u0441\u043A\u0430 \u0434\u043B\u044F \u0448\u0442\u0440\u0438\u0445\u043A\u043E\u0434\u0430 ${k}`);
  for (const k of have) if (!want.has(k)) add("\u0448\u0442\u0440\u0438\u0445\u043A\u043E\u0434\u044B", `\u041B\u0438\u0448\u043D\u044F\u044F \u0441\u0442\u0440\u043E\u043A\u0430 \u043F\u043E\u0438\u0441\u043A\u0430 \u0448\u0442\u0440\u0438\u0445\u043A\u043E\u0434\u0430 ${k}`);
  const scansBy = /* @__PURE__ */ new Map(), totalBy = /* @__PURE__ */ new Map();
  for (const s of scanRows) {
    scansBy.set(`${s.stocktake_id} ${s.code}`, (scansBy.get(`${s.stocktake_id} ${s.code}`) || 0) + 1);
    totalBy.set(String(s.stocktake_id), (totalBy.get(String(s.stocktake_id)) || 0) + 1);
  }
  for (const c of countRows) {
    const n = scansBy.get(`${c.stocktake_id} ${c.code}`) || 0;
    if (n !== Number(c.count)) add("\u0440\u0435\u0432\u0438\u0437\u0438\u0438", `\u0420\u0435\u0432\u0438\u0437\u0438\u044F ${c.stocktake_id}, \u043A\u043E\u0434 ${c.code}: \u0441\u0447\u0451\u0442\u0447\u0438\u043A ${c.count}, \u0441\u043A\u0430\u043D\u043E\u0432 ${n}`);
  }
  for (const s of stRows) {
    const n = totalBy.get(String(s.id)) || 0;
    if (n !== Number(s.scan_total)) add("\u0440\u0435\u0432\u0438\u0437\u0438\u0438", `\u0420\u0435\u0432\u0438\u0437\u0438\u044F ${s.id}: \u0441\u043A\u0430\u043D\u043E\u0432 ${n}, \u0430 \u0432 \u0441\u0447\u0451\u0442\u0447\u0438\u043A\u0435 ${s.scan_total}`);
  }
  const daily = /* @__PURE__ */ new Map();
  for (const m of moves) {
    if (!MONEY_KINDS.includes(m.kind)) continue;
    const at = m.cancels ? mvById.get(m.cancels)?.created_at || m.created_at : m.created_at;
    const d = localDay(at, tz);
    const x = daily.get(d) || { count: 0, sum: 0 };
    x.count += -m.delta;
    x.sum += -m.delta * (m.price || 0);
    daily.set(d, x);
  }
  const dRows = new Map(dailyRows.map((r) => [String(r.day), { count: Number(r.count), sum: Number(r.sum) }]));
  for (const [d, x] of daily) {
    const y = dRows.get(d) || { count: 0, sum: 0 };
    if (x.count !== y.count || x.sum !== y.sum) add("\u0438\u0442\u043E\u0433\u0438 \u043F\u043E \u0434\u043D\u044F\u043C", `${d}: \u043F\u043E \u0436\u0443\u0440\u043D\u0430\u043B\u0443 ${x.count} \u0448\u0442. \u043D\u0430 ${x.sum} \u20BD, \u0432 \u0438\u0442\u043E\u0433\u0430\u0445 ${y.count} \u0448\u0442. \u043D\u0430 ${y.sum} \u20BD`);
  }
  for (const [d, y] of dRows) if (!daily.has(d) && (y.count || y.sum)) add("\u0438\u0442\u043E\u0433\u0438 \u043F\u043E \u0434\u043D\u044F\u043C", `${d}: \u0432 \u0438\u0442\u043E\u0433\u0430\u0445 ${y.count} \u0448\u0442., \u0430 \u0432 \u0436\u0443\u0440\u043D\u0430\u043B\u0435 \u043F\u0440\u043E\u0434\u0430\u0436 \u043D\u0435\u0442`);
  if (!userRows.some((u) => u.role === "owner" && !u.disabled)) add("\u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u0438", "\u041D\u0435\u0442 \u043D\u0438 \u043E\u0434\u043D\u043E\u0433\u043E \u0434\u0435\u0439\u0441\u0442\u0432\u0443\u044E\u0449\u0435\u0433\u043E \u0432\u043B\u0430\u0434\u0435\u043B\u044C\u0446\u0430: \u0441\u043E\u0437\u0434\u0430\u0439\u0442\u0435 \u043A\u043E\u043C\u0430\u043D\u0434\u043E\u0439 \xAB./kanavka.sh owner\xBB");
  return {
    ok: problems.length === 0,
    problems,
    counts: { records: recs.length, movements: moves.length, ops: ops.size, stocktakes: stRows.length, scans: scanRows.length, users: userRows.length },
    checksums: checksums(recs, moves, tz)
  };
}

// src/server/domain/migrate.ts
init_schema();
import crypto3 from "node:crypto";

// src/server/db/memory.ts
init_db();
function cmp(a, b) {
  if (a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}
var ConflictError = class extends Error {
  constructor() {
    super("ABORTED: \u0441\u0442\u0440\u043E\u043A\u0438 \u0438\u0437\u043C\u0435\u043D\u0435\u043D\u044B \u0434\u0440\u0443\u0433\u043E\u0439 \u0442\u0440\u0430\u043D\u0437\u0430\u043A\u0446\u0438\u0435\u0439");
  }
};
function openMemory(opts = {}) {
  const o = "occ" in opts || "beforeCommit" in opts || "maxRetries" in opts || "legacy" in opts ? opts : { legacy: opts };
  const legacy = o.legacy || {};
  const tables = /* @__PURE__ */ new Map();
  const tableVer = /* @__PURE__ */ new Map();
  let clock = 0;
  const stats = newStats();
  const tab = (t2) => {
    let m = tables.get(t2.name);
    if (!m) {
      m = /* @__PURE__ */ new Map();
      tables.set(t2.name, m);
      tableVer.set(t2.name, 0);
    }
    return m;
  };
  const match = (row, where) => where.every(([c, op, v]) => {
    const x = row[c];
    if (op === "in") return v.some((y) => cmp(x, y) === 0);
    if (x == null) return false;
    const r = cmp(x, v);
    return op === "=" ? r === 0 : op === ">" ? r > 0 : op === ">=" ? r >= 0 : op === "<" ? r < 0 : r <= 0;
  });
  const makeReader = (log) => {
    const r = {
      async get(t2, key) {
        stats.queries++;
        const k = keyOf(t2, keyRow(t2, key));
        const e = tab(t2).get(k);
        log?.rows.set(t2.name + "\0" + k, e?.ver ?? 0);
        if (e) stats.rowsRead++;
        await Promise.resolve();
        return e ? { ...e.row } : null;
      },
      async getMany(t2, keys) {
        if (t2.key.length !== 1) throw new Error("getMany: \u0442\u043E\u043B\u044C\u043A\u043E \u0434\u043B\u044F \u043A\u043B\u044E\u0447\u0430 \u0438\u0437 \u043E\u0434\u043D\u043E\u0439 \u043A\u043E\u043B\u043E\u043D\u043A\u0438");
        stats.queries++;
        const out = [];
        for (const kv of new Set(keys.filter((x) => x != null))) {
          const k = keyOf(t2, { [t2.key[0]]: kv });
          const e = tab(t2).get(k);
          log?.rows.set(t2.name + "\0" + k, e?.ver ?? 0);
          if (e) out.push({ ...e.row });
        }
        stats.rowsRead += out.length;
        await Promise.resolve();
        return out;
      },
      async select(t2, s = {}) {
        stats.queries++;
        for (const [c] of s.where || []) colType(t2, c);
        if (s.index && !t2.indexes?.[s.index]) throw new Error(`\u041D\u0435\u0442 \u0438\u043D\u0434\u0435\u043A\u0441\u0430 ${s.index} \u0432 ${t2.name}`);
        tab(t2);
        log?.scans.set(t2.name, tableVer.get(t2.name) || 0);
        let rows = [...tab(t2).values()].map((e) => e.row).filter((row) => match(row, s.where || []));
        const order = s.order?.length ? s.order : t2.key.map((k) => [k, "asc"]);
        rows.sort((a, b) => {
          for (const [c, d] of order) {
            const x = cmp(a[c], b[c]);
            if (x) return d === "desc" ? -x : x;
          }
          return 0;
        });
        if (s.limit != null) rows = rows.slice(0, s.limit);
        stats.rowsRead += rows.length;
        await Promise.resolve();
        return rows.map((x) => ({ ...x }));
      }
    };
    return r;
  };
  const base = makeReader(null);
  function apply(buf) {
    clock++;
    for (const [tb, rows] of buf.deletes) {
      for (const k of rows.keys()) {
        if (tab(tb).delete(k)) stats.rowsWritten++;
      }
      tableVer.set(tb.name, clock);
    }
    for (const [tb, rows] of buf.upserts) {
      for (const [k, row] of rows) {
        tab(tb).set(k, { row: fullRow(tb, row), ver: clock });
        stats.rowsWritten++;
      }
      tableVer.set(tb.name, clock);
    }
  }
  function valid(log) {
    for (const [key, ver] of log.rows) {
      const [tn, k] = key.split("\0");
      if ((tables.get(tn)?.get(k)?.ver ?? 0) !== ver) return false;
    }
    for (const [tn, ver] of log.scans) if ((tableVer.get(tn) || 0) !== ver) return false;
    return true;
  }
  let queue = Promise.resolve();
  async function attemptTx(fn, attempt) {
    const log = { rows: /* @__PURE__ */ new Map(), scans: /* @__PURE__ */ new Map() };
    const rd = makeReader(o.occ ? log : null);
    const buf = new WriteBuffer();
    const one = singleSession();
    const t2 = {
      get: (tb, key) => {
        buf.guardKey(tb, key);
        return one(() => rd.get(tb, key));
      },
      getMany: (tb, keys) => {
        for (const k of keys) buf.guardKey(tb, { [tb.key[0]]: k });
        return one(() => rd.getMany(tb, keys));
      },
      select: (tb, s) => {
        buf.guardTable(tb);
        return one(() => rd.select(tb, s));
      },
      upsert: (tb, row) => buf.upsert(tb, row),
      delete: (tb, key) => buf.delete(tb, key),
      afterCommit: (f) => {
        buf.after.push(f);
      }
    };
    const r = await fn(t2);
    if (o.beforeCommit) await o.beforeCommit({ attempt, tables: [...buf.touched].map((x) => x.name) });
    if (o.occ && !valid(log)) return { ok: false };
    apply(buf);
    return { ok: true, r, after: buf.after };
  }
  const api = {
    kind: "sqlite",
    stats,
    opts: o,
    ...base,
    tx(fn) {
      stats.txs++;
      const run = async () => {
        const max = o.maxRetries ?? 50;
        for (let attempt = 0; attempt <= max; attempt++) {
          if (attempt) stats.retries++;
          const res = await attemptTx(fn, attempt);
          if (res.ok) {
            for (const f of res.after) f();
            return res.r;
          }
          await new Promise((r) => setTimeout(r, Math.random() * 3));
        }
        throw new ConflictError();
      };
      if (o.occ) return run();
      const p = queue.then(run);
      queue = p.catch(() => void 0);
      return p;
    },
    scanAll: (t2, where = []) => pagedScan(base, t2, where),
    async ensureSchema(ts) {
      for (const t2 of ts) tab(t2);
    },
    async clearTable(t2) {
      tab(t2).clear();
      clock++;
      tableVer.set(t2.name, clock);
    },
    async hasTable(name) {
      return tables.has(name) || name in legacy;
    },
    async readLegacy(name, _k, _ty, where = []) {
      return (legacy[name] || []).filter((r) => match(r, where)).map((r) => ({ ...r }));
    },
    async close() {
    }
  };
  return api;
}

// src/server/domain/stocktake.ts
init_schema();
init_db();
var stToRow = (s) => ({ ...s, summary: s.summary ? JSON.stringify(s.summary) : null });

// src/server/domain/migrate.ts
var LEGACY = {
  records: { key: ["id"], cols: { id: "text", data: "text" } },
  movements: { key: ["id"], cols: { id: "int", record_id: "text", data: "text" } },
  users: { key: ["login"], cols: { login: "text", data: "text" } },
  stocktakes: { key: ["id"], cols: { id: "int", data: "text" } },
  scans: { key: ["st", "id"], cols: { st: "int", id: "int", data: "text" } },
  discogs: { key: ["id"], cols: { id: "text", data: "text" } }
};
var sha = (s) => new Uint8Array(crypto3.createHash("sha256").update(s).digest());
var vid = (ms, seed) => uuidv7FromBytes(Math.max(0, Math.floor(ms)), sha(seed));
function vidMicro(legacyId, seed) {
  const b = sha(seed);
  const us = Math.max(0, Math.floor(legacyId)) % 1e3;
  b[0] = us >> 8 & 15;
  b[1] = us & 255;
  return uuidv7FromBytes(Math.floor(legacyId / 1e3), b);
}
var parse = (s) => {
  try {
    return JSON.parse(String(s));
  } catch {
    return null;
  }
};
var int = (v) => {
  const n = Number(v);
  return v == null || v === "" || !Number.isFinite(n) ? null : Math.round(n);
};
var str = (v) => v == null ? "" : String(v);
async function readLegacy(src) {
  if (!await src.hasTable("records")) throw bad("\u041D\u0435 \u043D\u0430\u0448\u0451\u043B \u0434\u0430\u043D\u043D\u044B\u0445 \u0432\u0435\u0440\u0441\u0438\u0438 1: \u0432 \u0431\u0430\u0437\u0435 \u043D\u0435\u0442 \u0442\u0430\u0431\u043B\u0438\u0446\u044B records");
  const read = async (name, where) => await src.hasTable(name) ? src.readLegacy(name, [...LEGACY[name].key], LEGACY[name].cols, where) : [];
  const [records, movements, users, stocktakes, discogs] = await Promise.all([
    read("records"),
    read("movements"),
    read("users"),
    read("stocktakes"),
    read("discogs")
  ]);
  const scans = [];
  if (await src.hasTable("scans")) for (const st of stocktakes) scans.push(...await read("scans", [["st", "=", Number(st.id)]]));
  const withData = (rows) => rows.map((r) => ({ ...r, data: parse(r.data) })).filter((r) => r.data);
  return {
    records: withData(records),
    movements: withData(movements),
    users: withData(users),
    stocktakes: withData(stocktakes),
    scans: withData(scans),
    discogs: withData(discogs)
  };
}
var opKeyOf = (m) => m.data.batch ? "b:" + m.data.batch : "m:" + m.id;
var legacyReceiptToKey = (r) => {
  const s = str(r);
  return /^\d+$/.test(s) ? "b:" + s : /^m\d+$/.test(s) ? "m:" + s.slice(1) : null;
};
function transform(L, nowMs, tz) {
  const warnings = [];
  const warn = (s) => {
    if (warnings.length < 300) warnings.push(s);
  };
  const nowIso = iso(nowMs);
  const recs = /* @__PURE__ */ new Map();
  for (const row of L.records) {
    const d = row.data;
    const id = str(d.id || row.id);
    if (!/^(KN|SD)\d{1,9}$/.test(id)) warn(`\u041A\u043E\u0434 ${id} \u043D\u0435 \u043F\u043E\u0445\u043E\u0436 \u043D\u0430 \u043D\u0430\u043A\u043B\u0435\u0439\u043A\u0443 KN/SD \u2014 \u043F\u0435\u0440\u0435\u043D\u0435\u0441\u0451\u043D \u043A\u0430\u043A \u0435\u0441\u0442\u044C`);
    const qty = int(d.qty) ?? 0;
    if (qty < 0) warn(`${id}: \u043E\u0442\u0440\u0438\u0446\u0430\u0442\u0435\u043B\u044C\u043D\u044B\u0439 \u043E\u0441\u0442\u0430\u0442\u043E\u043A ${qty} \u2014 \u043F\u0435\u0440\u0435\u043D\u0435\u0441\u0451\u043D \u043A\u0430\u043A 0 \u0441\u043E \u0441\u0432\u0435\u0440\u043A\u043E\u0439`);
    const created = str(d.created_at) || str(d.updated_at) || nowIso;
    recs.set(id, {
      id,
      artist: str(d.artist),
      album: str(d.album),
      year: int(d.year),
      genre: str(d.genre),
      style: str(d.style ?? ""),
      country: str(d.country),
      condition: str(d.condition),
      price: int(d.price),
      cost: null,
      box: str(d.box),
      notes: str(d.notes),
      label: str(d.label),
      discogs_id: int(d.discogs_id),
      cover: d.cover ? str(d.cover) : null,
      thumb: d.thumb ? str(d.thumb) : null,
      media: "",
      moved_to: "",
      photos: [],
      barcodes: parseBarcodes(d.barcodes || []),
      qty: Math.max(0, qty),
      last_mv: null,
      archived: !!d.archived && qty <= 0,
      archived_at: d.archived ? str(d.archived_at) || null : null,
      archived_by: d.archived ? str(d.archived_by) || null : null,
      created_at: created,
      updated_at: str(d.updated_at) || created,
      updated_ms: nowMs
    });
  }
  const stIds = /* @__PURE__ */ new Map();
  const stocktakes = [];
  for (const row of L.stocktakes) {
    const d = row.data, oldId = Number(row.id);
    const id = vid(oldId, "st:" + oldId);
    stIds.set(oldId, id);
    const status = ["open", "applied", "cancelled"].includes(d.status) ? d.status : "cancelled";
    stocktakes.push({
      id,
      name: str(d.name) || "\u0420\u0435\u0432\u0438\u0437\u0438\u044F",
      box: d.box ? str(d.box) : null,
      status,
      started_by: str(d.started_by),
      started_by_name: str(d.started_by_name),
      started_at: str(d.started_at) || iso(oldId),
      finished_at: d.finished_at ? str(d.finished_at) : null,
      scan_total: 0,
      summary: status === "applied" ? { codes: Array.isArray(d.codes) ? d.codes.map(str) : [], scanCount: int(d.scan_count) ?? 0, legacy: true } : null,
      legacy_id: oldId
    });
  }
  const scans = [];
  const counts = /* @__PURE__ */ new Map();
  const scanTotal = /* @__PURE__ */ new Map();
  for (const row of L.scans.sort((a, b) => Number(a.id) - Number(b.id))) {
    const stId = stIds.get(Number(row.st));
    if (!stId) continue;
    const d = row.data;
    const ms = Math.floor(Number(row.id) / 1e3) || Date.parse(d.created_at) || nowMs;
    const id = Number(row.id) > 1e14 ? vidMicro(Number(row.id), `sc:${row.st}:${row.id}`) : vid(ms, `sc:${row.st}:${row.id}`);
    const code = str(d.code);
    const box = d.box ? str(d.box) : null;
    scans.push({ stocktake_id: stId, id, code, box, user_login: str(d.user) || null, user_name: str(d.user_name) || null, created_at: str(d.created_at) || iso(ms) });
    const k = stId + " " + code;
    const c = counts.get(k) || { stocktake_id: stId, code, count: 0, scans: [] };
    c.count++;
    c.scans.push([id, box]);
    counts.set(k, c);
    scanTotal.set(stId, (scanTotal.get(stId) || 0) + 1);
  }
  for (const st of stocktakes) st.scan_total = scanTotal.get(st.id) || 0;
  const legacyMoves = [...L.movements].sort((a, b) => Number(a.id) - Number(b.id));
  const opIds = /* @__PURE__ */ new Map();
  const opOf = (key, ms) => {
    let id = opIds.get(key);
    if (!id) {
      id = vid(ms, "op:" + key);
      opIds.set(key, id);
    }
    return id;
  };
  for (const m of legacyMoves) opOf(opKeyOf(m), Math.floor(Number(m.id) / 1e3));
  const moves = [];
  const opsMap = /* @__PURE__ */ new Map();
  const balance = /* @__PURE__ */ new Map();
  const sumOld = /* @__PURE__ */ new Map();
  const minPrefix = /* @__PURE__ */ new Map();
  for (const m of legacyMoves) {
    const rid = str(m.record_id || m.data.record_id), delta = int(m.data.delta) ?? 0;
    const s = (sumOld.get(rid) || 0) + delta;
    sumOld.set(rid, s);
    minPrefix.set(rid, Math.min(minPrefix.get(rid) ?? 0, s));
  }
  const reconcile = [];
  const finalOp = vid(nowMs, "op:migration-final");
  const pushMv = (mv, opKey, opInit) => {
    moves.push(mv);
    let op = opsMap.get(mv.op_id);
    if (!op) {
      op = opInit();
      opsMap.set(mv.op_id, op);
    }
    op.lines.push({ mid: mv.id, record_id: mv.record_id, delta: mv.delta, price: mv.price, kind: mv.kind });
    void opKey;
  };
  const sysOp = (id, note, at) => ({
    id,
    kind: "adjust",
    status: "done",
    receipt: false,
    created_at: at,
    user_login: null,
    user_name: "\u041F\u0435\u0440\u0435\u043D\u043E\u0441 \u0432 \u0432\u0435\u0440\u0441\u0438\u044E 2",
    source: null,
    note,
    ref: null,
    lines: [],
    returns: [],
    request_hash: "migration",
    result: null
  });
  for (const [rid, min] of minPrefix) if (min < 0) warn(`${rid}: \u0432 \u0441\u0442\u0430\u0440\u043E\u043C \u0436\u0443\u0440\u043D\u0430\u043B\u0435 \u043E\u0441\u0442\u0430\u0442\u043E\u043A \u0443\u0445\u043E\u0434\u0438\u043B \u0432 \u043C\u0438\u043D\u0443\u0441 (${min}) \u2014 \u043F\u0440\u043E\u0434\u0430\u0436\u0430 \u0437\u0430\u043F\u0438\u0441\u0430\u043D\u0430 \u0440\u0430\u043D\u044C\u0448\u0435 \u043F\u0440\u0438\u0445\u043E\u0434\u0430; \u0438\u0441\u0442\u043E\u0440\u0438\u044F \u043F\u0435\u0440\u0435\u043D\u0435\u0441\u0435\u043D\u0430 \u043A\u0430\u043A \u0435\u0441\u0442\u044C`);
  for (const m of legacyMoves) {
    const d = m.data;
    const legacyId = Number(m.id);
    const ms = Math.floor(legacyId / 1e3) || Date.parse(d.created_at) || nowMs;
    const rid = str(m.record_id || d.record_id);
    if (!recs.has(rid)) warn(`\u0417\u0430\u043F\u0438\u0441\u044C \u0436\u0443\u0440\u043D\u0430\u043B\u0430 ${legacyId}: \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 ${rid} \u043D\u0435\u0442 \u0432 \u043A\u0430\u0442\u0430\u043B\u043E\u0433\u0435`);
    const kind = ["sale", "return", "receipt", "writeoff", "adjust", "import", "stocktake"].includes(d.kind) ? d.kind : "adjust";
    if (kind !== d.kind) warn(`\u0417\u0430\u043F\u0438\u0441\u044C \u0436\u0443\u0440\u043D\u0430\u043B\u0430 ${legacyId}: \u043D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u044B\u0439 \u0432\u0438\u0434 \xAB${d.kind}\xBB \u2014 \u043F\u0435\u0440\u0435\u043D\u0435\u0441\u0435\u043D\u0430 \u043A\u0430\u043A \u043A\u043E\u0440\u0440\u0435\u043A\u0442\u0438\u0440\u043E\u0432\u043A\u0430`);
    const delta = int(d.delta) ?? 0;
    const q = (balance.get(rid) || 0) + delta;
    balance.set(rid, q);
    const key = opKeyOf(m);
    const opId = opOf(key, ms);
    let returnOf = null;
    if (kind === "return") {
      const rk = legacyReceiptToKey(d.receipt);
      returnOf = rk && opIds.has(rk) ? opIds.get(rk) : null;
      if (!returnOf) warn(`\u0412\u043E\u0437\u0432\u0440\u0430\u0442 ${legacyId} (${rid}): \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D \u0447\u0435\u043A \u043F\u0440\u043E\u0434\u0430\u0436\u0438 ${str(d.receipt) || "\u2014"}`);
    }
    const money = MONEY_KINDS.includes(kind);
    const mv = {
      id: legacyId > 1e14 ? vidMicro(legacyId, "mv:" + legacyId) : vid(ms, "mv:" + legacyId),
      record_id: rid,
      op_id: opId,
      kind,
      delta,
      qty_after: q,
      price: int(d.price),
      cost: null,
      source: money ? isSource(d.source) ? d.source : "shop" : null,
      return_of: returnOf,
      cancels: null,
      stocktake_id: d.stocktake_id != null ? stIds.get(Number(d.stocktake_id)) ?? null : null,
      user_login: d.user ? str(d.user) : null,
      user_name: d.user_name ? str(d.user_name) : null,
      note: str(d.note).slice(0, 300),
      created_at: str(d.created_at) || iso(ms),
      legacy_id: legacyId
    };
    pushMv(mv, key, () => ({
      id: opId,
      kind,
      status: "done",
      receipt: ["sale", "receipt", "writeoff"].includes(kind),
      created_at: mv.created_at,
      user_login: mv.user_login,
      user_name: mv.user_name,
      source: mv.source,
      note: mv.note,
      ref: returnOf,
      lines: [],
      returns: [],
      request_hash: "legacy",
      result: null
    }));
    if (kind === "return" && returnOf) {
      const sale = opsMap.get(returnOf);
      const entry = { op: opId, mid: mv.id, record_id: rid, count: delta, price: mv.price, at: mv.created_at, user: mv.user_name || "", note: mv.note };
      if (sale) sale.returns.push(entry);
    }
  }
  for (const r of recs.values()) {
    const j = balance.get(r.id) || 0;
    if (j === r.qty) continue;
    const delta = r.qty - j;
    const mv = {
      id: vid(nowMs, "final:" + r.id),
      record_id: r.id,
      op_id: finalOp,
      kind: "adjust",
      delta,
      qty_after: r.qty,
      price: null,
      cost: null,
      source: null,
      return_of: null,
      cancels: null,
      stocktake_id: null,
      user_login: null,
      user_name: "\u041F\u0435\u0440\u0435\u043D\u043E\u0441 \u0432 \u0432\u0435\u0440\u0441\u0438\u044E 2",
      note: "\u0421\u0432\u0435\u0440\u043A\u0430 \u043F\u0440\u0438 \u043F\u0435\u0440\u0435\u043D\u043E\u0441\u0435 \u0432 \u0432\u0435\u0440\u0441\u0438\u044E 2: \u043E\u0441\u0442\u0430\u0442\u043E\u043A \u0432 \u043A\u0430\u0440\u0442\u043E\u0447\u043A\u0435 \u043D\u0435 \u0441\u043E\u0432\u043F\u0430\u0434\u0430\u043B \u0441 \u0436\u0443\u0440\u043D\u0430\u043B\u043E\u043C",
      created_at: nowIso,
      legacy_id: null
    };
    balance.set(r.id, r.qty);
    reconcile.push({ id: r.id, delta, journal: sumOld.get(r.id) || 0, qty: r.qty });
    pushMv(mv, "final", () => sysOp(finalOp, "\u0421\u0432\u0435\u0440\u043A\u0430 \u043F\u0440\u0438 \u043F\u0435\u0440\u0435\u043D\u043E\u0441\u0435 \u0432 \u0432\u0435\u0440\u0441\u0438\u044E 2", nowIso));
  }
  moves.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  for (const m of moves) {
    const r = recs.get(m.record_id);
    if (r) r.last_mv = m.id;
  }
  const run = /* @__PURE__ */ new Map();
  for (const m of moves) {
    const q = (run.get(m.record_id) || 0) + m.delta;
    run.set(m.record_id, q);
    m.qty_after = q;
  }
  const usersSorted = [...L.users].sort((a, b) => str(a.data.created_at).localeCompare(str(b.data.created_at)) || str(a.login).localeCompare(str(b.login)));
  const firstActive = usersSorted.find((u) => !u.data.disabled) || usersSorted[0];
  const users = usersSorted.map((u) => ({
    login: str(u.data.login || u.login).toLowerCase(),
    name: str(u.data.name || u.login),
    pass_hash: str(u.data.pass_hash),
    role: u === firstActive ? "owner" : "seller",
    disabled: u.data.disabled ? 1 : 0,
    created_at: str(u.data.created_at) || nowIso,
    updated_at: nowIso
  }));
  const discogs = /* @__PURE__ */ new Map();
  for (const row of L.discogs) {
    const d = row.data;
    const id = int(d.id);
    if (!id) continue;
    const prev = discogs.get(id);
    if (!prev || str(d.fetched_at) > str(prev.fetched_at)) discogs.set(id, { id, data: JSON.stringify(d), fetched_at: str(d.fetched_at) || nowIso });
  }
  const series = { KN: 0, SD: 0 };
  for (const id of recs.keys()) {
    const n = codeNumber(id);
    if (n != null) series[ownerOf(id)] = Math.max(series[ownerOf(id)], n);
  }
  const meta = ["KN", "SD"].filter((s) => series[s]).map((s) => ({ k: "series:" + s, v: series[s], s: null }));
  const daily = /* @__PURE__ */ new Map();
  for (const m of moves) {
    if (!MONEY_KINDS.includes(m.kind)) continue;
    const d = localDay(m.created_at, tz);
    const x = daily.get(d) || { count: 0, sum: 0 };
    x.count += -m.delta;
    x.sum += -m.delta * (m.price || 0);
    daily.set(d, x);
  }
  const barcodes = [];
  for (const r of recs.values()) for (const k of new Set(r.barcodes.map(barcodeKey).filter(Boolean))) barcodes.push({ code: k, record_id: r.id });
  return {
    recs: [...recs.values()],
    moves,
    ops: [...opsMap.values()],
    users,
    stocktakes,
    scans,
    counts: [...counts.values()].map((c) => ({ stocktake_id: c.stocktake_id, code: c.code, count: c.count, scans: JSON.stringify(c.scans) })),
    discogs: [...discogs.values()],
    meta,
    barcodes,
    daily: [...daily.entries()].map(([day, x]) => ({ day, count: x.count, sum: x.sum })),
    reconcile,
    warnings
  };
}
function legacyExpect(L, tz) {
  const byMonth = {};
  const receipts = /* @__PURE__ */ new Map();
  for (const m of L.movements) {
    const d = m.data;
    if (!MONEY_KINDS.includes(d.kind)) continue;
    const delta = Number(d.delta) || 0, price = Number(d.price) || 0;
    const k = `${localMonth(d.created_at || Number(m.id) / 1e3, tz)} ${ownerOf(m.record_id || d.record_id)}`;
    const x = byMonth[k] || (byMonth[k] = { count: 0, sum: 0 });
    x.count += -delta;
    x.sum += -delta * price;
    if (d.kind === "sale") {
      const rk = opKeyOf(m);
      const y = receipts.get(rk) || { count: 0, sum: 0 };
      y.count += -delta;
      y.sum += -delta * price;
      receipts.set(rk, y);
    }
  }
  const qty = new Map(L.records.map((r) => [str(r.data.id || r.id), Math.max(0, Number(r.data.qty) || 0)]));
  return {
    records: L.records.length,
    users: L.users.length,
    legacyMovements: L.movements.length,
    qty_total: [...qty.values()].reduce((a, b) => a + b, 0),
    qty,
    receipts,
    revenue_by_month: Object.fromEntries(Object.entries(byMonth).sort())
  };
}
async function writeAll(db, o) {
  const sets = [
    [T.records, o.recs.map(toRow)],
    [T.barcodes, o.barcodes],
    [T.movements, o.moves.map(mvToRow)],
    [T.ops, o.ops.map(opToRow)],
    [T.users, o.users],
    [T.stocktakes, o.stocktakes.map(stToRow)],
    [T.scans, o.scans],
    [T.counts, o.counts],
    [T.discogs, o.discogs],
    [T.meta, o.meta],
    [T.daily, o.daily]
  ];
  for (const [t2, rows] of sets) {
    for (let i = 0; i < rows.length; i += 400) {
      const part = rows.slice(i, i + 400);
      await db.tx(async (tx) => {
        for (const r of part) tx.upsert(t2, r);
      });
    }
  }
}
async function verify(db, L, o, tz) {
  const exp = legacyExpect(L, tz);
  const issues = [];
  const recs = (await db.scanAll(T.records)).map(fromRow);
  const moves = (await db.scanAll(T.movements)).map(mvFromRow);
  const ops = (await db.scanAll(T.ops)).map(opFromRow);
  const users = await db.scanAll(T.users);
  if (recs.length !== exp.records) issues.push(`\u041F\u043B\u0430\u0441\u0442\u0438\u043D\u043E\u043A: \u0431\u044B\u043B\u043E ${exp.records}, \u0441\u0442\u0430\u043B\u043E ${recs.length}`);
  if (users.length !== exp.users) issues.push(`\u0421\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u043E\u0432: \u0431\u044B\u043B\u043E ${exp.users}, \u0441\u0442\u0430\u043B\u043E ${users.length}`);
  const legacyMoved = moves.filter((m) => m.legacy_id != null).length;
  if (legacyMoved !== exp.legacyMovements) issues.push(`\u0417\u0430\u043F\u0438\u0441\u0435\u0439 \u0436\u0443\u0440\u043D\u0430\u043B\u0430: \u0431\u044B\u043B\u043E ${exp.legacyMovements}, \u043F\u0435\u0440\u0435\u043D\u0435\u0441\u0435\u043D\u043E ${legacyMoved}`);
  if (moves.length !== exp.legacyMovements + o.reconcile.length) issues.push(`\u0417\u0430\u043F\u0438\u0441\u0435\u0439 \u0436\u0443\u0440\u043D\u0430\u043B\u0430 \u0432\u043C\u0435\u0441\u0442\u0435 \u0441\u043E \u0441\u0432\u0435\u0440\u043A\u043E\u0439: \u0436\u0434\u0430\u043B\u0438 ${exp.legacyMovements + o.reconcile.length}, \u0435\u0441\u0442\u044C ${moves.length}`);
  for (const r of recs) if (exp.qty.get(r.id) !== r.qty) issues.push(`${r.id}: \u043E\u0441\u0442\u0430\u0442\u043E\u043A \u0431\u044B\u043B ${exp.qty.get(r.id)}, \u0441\u0442\u0430\u043B ${r.qty}`);
  const sumQty = recs.reduce((a2, r) => a2 + r.qty, 0);
  if (sumQty !== exp.qty_total) issues.push(`\u0412\u0441\u0435\u0433\u043E \u044D\u043A\u0437\u0435\u043C\u043F\u043B\u044F\u0440\u043E\u0432: \u0431\u044B\u043B\u043E ${exp.qty_total}, \u0441\u0442\u0430\u043B\u043E ${sumQty}`);
  const cs = checksums(recs, moves, tz);
  const a = JSON.stringify(exp.revenue_by_month), b = JSON.stringify(cs.revenue_by_month);
  if (a !== b) issues.push(`\u0412\u044B\u0440\u0443\u0447\u043A\u0430 \u043F\u043E \u043C\u0435\u0441\u044F\u0446\u0430\u043C \u043D\u0435 \u0441\u043E\u0432\u043F\u0430\u0434\u0430\u0435\u0442: \u0431\u044B\u043B\u043E ${a}, \u0441\u0442\u0430\u043B\u043E ${b}`);
  const opByLegacy = /* @__PURE__ */ new Map();
  for (const op of ops) opByLegacy.set(op.id, op);
  let receiptsChecked = 0;
  const firstOfKey = /* @__PURE__ */ new Map();
  for (const m of L.movements) {
    const k = opKeyOf(m);
    firstOfKey.set(k, Math.min(firstOfKey.get(k) ?? Infinity, Number(m.id)));
  }
  for (const [key, x] of exp.receipts) {
    const first = firstOfKey.get(key);
    const id = first != null ? vid(Math.floor(first / 1e3), "op:" + key) : null;
    const op = id ? opByLegacy.get(id) : void 0;
    if (!op) {
      issues.push(`\u0427\u0435\u043A ${key}: \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D \u043F\u043E\u0441\u043B\u0435 \u043F\u0435\u0440\u0435\u043D\u043E\u0441\u0430`);
      continue;
    }
    const count = op.lines.filter((l) => l.kind === "sale").reduce((s, l) => s - l.delta, 0);
    const sum = op.lines.filter((l) => l.kind === "sale").reduce((s, l) => s - l.delta * (l.price || 0), 0);
    if (count !== x.count || sum !== x.sum) issues.push(`\u0427\u0435\u043A ${key}: \u0431\u044B\u043B\u043E ${x.count} \u0448\u0442. \u043D\u0430 ${x.sum} \u20BD, \u0441\u0442\u0430\u043B\u043E ${count} \u0448\u0442. \u043D\u0430 ${sum} \u20BD`);
    receiptsChecked++;
  }
  const integrity = await checkData(db, tz);
  return { issues, receiptsChecked, integrity, checksums: cs, expected: { ...exp, qty: void 0, receipts: exp.receipts.size } };
}
async function migrate(ctx, src, opts) {
  const t0 = ctx.clock();
  const L = await readLegacy(src);
  const out = transform(L, t0, ctx.cfg.tz);
  let target;
  if (opts.mode === "apply") {
    target = ctx.db;
    await target.ensureSchema(ALL_TABLES);
    const hasData = (await target.select(T.records, { limit: 1 })).length + (await target.select(T.movements, { limit: 1 })).length > 0;
    if (hasData && !opts.replace) throw bad("\u0412 \u0442\u0430\u0431\u043B\u0438\u0446\u0430\u0445 \u0432\u0435\u0440\u0441\u0438\u0438 2 \u0443\u0436\u0435 \u0435\u0441\u0442\u044C \u0434\u0430\u043D\u043D\u044B\u0435. \u0427\u0442\u043E\u0431\u044B \u043F\u0435\u0440\u0435\u043D\u0435\u0441\u0442\u0438 \u0437\u0430\u043D\u043E\u0432\u043E \u0438 \u0441\u0442\u0435\u0440\u0435\u0442\u044C \u0438\u0445, \u0434\u043E\u0431\u0430\u0432\u044C\u0442\u0435 --replace");
    if (opts.replace) {
      for (const t2 of ALL_TABLES) if (t2 !== T.migrations) await target.clearTable(t2);
    }
  } else {
    target = openMemory();
    await target.ensureSchema(ALL_TABLES);
  }
  await writeAll(target, out);
  const v = await verify(target, L, out, ctx.cfg.tz);
  const ok = v.issues.length === 0 && v.integrity.ok;
  const report = {
    mode: opts.mode,
    ok,
    at: iso(t0),
    seconds: Math.round((ctx.clock() - t0) / 100) / 10,
    legacy: { records: L.records.length, movements: L.movements.length, users: L.users.length, stocktakes: L.stocktakes.length, scans: L.scans.length, discogs: L.discogs.length },
    migrated: { records: out.recs.length, movements: out.moves.length, ops: out.ops.length, users: out.users.length, stocktakes: out.stocktakes.length, scans: out.scans.length, discogs: out.discogs.length },
    roles: out.users.map((u) => ({ login: u.login, name: u.name, role: u.role, disabled: !!u.disabled })),
    reconcile: out.reconcile,
    warnings: out.warnings,
    issues: v.issues,
    integrity: v.integrity.problems.slice(0, 100),
    checksums: v.checksums,
    receiptsChecked: v.receiptsChecked
  };
  if (opts.mode === "apply") {
    await ctx.db.tx(async (tx) => {
      tx.upsert(T.migrations, { id: "legacy-v1:" + iso(t0), applied_at: iso(ctx.clock()), info: JSON.stringify({ ...report, integrity: void 0 }).slice(0, 6e4) });
    });
  } else await target.close();
  return report;
}
function migrateText(r) {
  const L = [];
  L.push(r.mode === "apply" ? "== \u041F\u0435\u0440\u0435\u043D\u043E\u0441 \u0434\u0430\u043D\u043D\u044B\u0445 \u0432\u0435\u0440\u0441\u0438\u0438 1 \u2192 \u0432\u0435\u0440\u0441\u0438\u0438 2 (\u0417\u0410\u041F\u0418\u0421\u0410\u041D\u041E) ==" : "== \u041F\u0440\u043E\u0432\u0435\u0440\u043A\u0430 \u043F\u0435\u0440\u0435\u043D\u043E\u0441\u0430 \xAB\u043D\u0430\u0441\u0443\u0445\u043E\xBB (\u0431\u0430\u0437\u0430 \u043D\u0435 \u043C\u0435\u043D\u044F\u043B\u0430\u0441\u044C) ==");
  L.push(`\u0411\u044B\u043B\u043E: \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043E\u043A ${r.legacy.records}, \u0437\u0430\u043F\u0438\u0441\u0435\u0439 \u0436\u0443\u0440\u043D\u0430\u043B\u0430 ${r.legacy.movements}, \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u043E\u0432 ${r.legacy.users}, \u0440\u0435\u0432\u0438\u0437\u0438\u0439 ${r.legacy.stocktakes}, \u0441\u043A\u0430\u043D\u043E\u0432 ${r.legacy.scans}, \u0440\u0435\u043B\u0438\u0437\u043E\u0432 Discogs ${r.legacy.discogs}.`);
  L.push(`\u0421\u0442\u0430\u043B\u043E: \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043E\u043A ${r.migrated.records}, \u0437\u0430\u043F\u0438\u0441\u0435\u0439 \u0436\u0443\u0440\u043D\u0430\u043B\u0430 ${r.migrated.movements}, \u0447\u0435\u043A\u043E\u0432 \u0438 \u043E\u043F\u0435\u0440\u0430\u0446\u0438\u0439 ${r.migrated.ops}, \u0441\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u043E\u0432 ${r.migrated.users}.`);
  L.push(`\u0412\u0441\u0435\u0433\u043E \u044D\u043A\u0437\u0435\u043C\u043F\u043B\u044F\u0440\u043E\u0432: ${r.checksums.qty_total}. \u0427\u0435\u043A\u043E\u0432 \u043F\u0440\u043E\u0434\u0430\u0436\u0438 \u0441\u0432\u0435\u0440\u0435\u043D\u043E: ${r.receiptsChecked}.`);
  L.push("\u0412\u044B\u0440\u0443\u0447\u043A\u0430 \u043F\u043E \u043C\u0435\u0441\u044F\u0446\u0430\u043C (\u0441\u043E\u0432\u043F\u0430\u0434\u0430\u0435\u0442 \u0441\u043E \u0441\u0442\u0430\u0440\u043E\u0439): " + Object.entries(r.checksums.revenue_by_month).map(([k, v]) => `${k}: ${v.count} \u0448\u0442., ${v.sum} \u20BD`).join("; "));
  L.push("\u0420\u043E\u043B\u0438: " + r.roles.map((u) => `${u.login} \u2014 ${u.role === "owner" ? "\u0432\u043B\u0430\u0434\u0435\u043B\u0435\u0446" : "\u043F\u0440\u043E\u0434\u0430\u0432\u0435\u0446"}${u.disabled ? " (\u043E\u0442\u043A\u043B\u044E\u0447\u0451\u043D)" : ""}`).join(", "));
  if (r.reconcile.length) {
    L.push(`\u0421\u0432\u0435\u0440\u043A\u0430: \u0443 ${r.reconcile.length} \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043E\u043A \u0441\u0442\u0430\u0440\u044B\u0439 \u0436\u0443\u0440\u043D\u0430\u043B \u043D\u0435 \u0441\u0445\u043E\u0434\u0438\u043B\u0441\u044F \u0441 \u043E\u0441\u0442\u0430\u0442\u043A\u043E\u043C \u2014 \u0434\u043E\u0431\u0430\u0432\u043B\u0435\u043D\u044B \u0437\u0430\u043F\u0438\u0441\u0438 \xAB\u0421\u0432\u0435\u0440\u043A\u0430 \u043F\u0440\u0438 \u043F\u0435\u0440\u0435\u043D\u043E\u0441\u0435\xBB:`);
    for (const x of r.reconcile.slice(0, 50)) L.push(`  ${x.id}: \u043F\u043E \u0441\u0442\u0430\u0440\u043E\u043C\u0443 \u0436\u0443\u0440\u043D\u0430\u043B\u0443 ${x.journal}, \u0432 \u043A\u0430\u0440\u0442\u043E\u0447\u043A\u0435 ${x.qty}, \u043F\u043E\u043F\u0440\u0430\u0432\u043A\u0430 ${x.delta > 0 ? "+" : ""}${x.delta}`);
  }
  if (r.warnings.length) {
    L.push("\u0417\u0430\u043C\u0435\u0447\u0430\u043D\u0438\u044F:");
    r.warnings.slice(0, 50).forEach((w) => L.push("  " + w));
  }
  if (r.issues.length || r.integrity.length) {
    L.push("\u041E\u0428\u0418\u0411\u041A\u0418 \u0421\u0412\u0415\u0420\u041A\u0418:");
    r.issues.forEach((w) => L.push("  " + w));
    r.integrity.forEach((p) => L.push(`  [${p.kind}] ${p.message}`));
  }
  L.push(r.ok ? "\u0418\u0442\u043E\u0433: \u0432\u0441\u0451 \u0441\u0445\u043E\u0434\u0438\u0442\u0441\u044F." : "\u0418\u0442\u043E\u0433: \u0435\u0441\u0442\u044C \u0440\u0430\u0441\u0445\u043E\u0436\u0434\u0435\u043D\u0438\u044F, \u043F\u0435\u0440\u0435\u043D\u043E\u0441 \u043D\u0435\u043B\u044C\u0437\u044F \u0441\u0447\u0438\u0442\u0430\u0442\u044C \u0443\u0441\u043F\u0435\u0448\u043D\u044B\u043C.");
  return L.join("\n");
}

// src/server/domain/backup.ts
init_schema();
import zlib from "node:zlib";
var SKIP = /* @__PURE__ */ new Set([T.sessions.name, T.login_attempts.name, T.push.name]);
async function dump(db, nowMs, tz) {
  const tables = {};
  for (const t2 of ALL_TABLES) if (!SKIP.has(t2.name)) tables[t2.name] = await db.scanAll(t2);
  const counts = Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, v.length]));
  const cs = checksums(tables[T.records.name].map(fromRow), tables[T.movements.name].map(mvFromRow), tz);
  return { format: "kanavka-backup", version: 2, schema: SCHEMA_VERSION, created_at: iso(nowMs), tables, counts, checksums: cs };
}
var pack = (d) => zlib.gzipSync(Buffer.from(JSON.stringify(d)), { level: 9 });
function unpack(buf) {
  let text;
  try {
    text = (buf[0] === 31 && buf[1] === 139 ? zlib.gunzipSync(buf) : Buffer.from(buf)).toString("utf8");
  } catch {
    throw bad("\u0424\u0430\u0439\u043B \u043A\u043E\u043F\u0438\u0438 \u043F\u043E\u0432\u0440\u0435\u0436\u0434\u0451\u043D (\u043D\u0435 \u0440\u0430\u0441\u043F\u0430\u043A\u043E\u0432\u044B\u0432\u0430\u0435\u0442\u0441\u044F)");
  }
  let d;
  try {
    d = JSON.parse(text);
  } catch {
    throw bad("\u0424\u0430\u0439\u043B \u043A\u043E\u043F\u0438\u0438 \u043F\u043E\u0432\u0440\u0435\u0436\u0434\u0451\u043D (\u043D\u0435 JSON)");
  }
  if (d?.format !== "kanavka-backup" || d.version !== 2 || !d.tables) throw bad("\u042D\u0442\u043E \u043D\u0435 \u0440\u0435\u0437\u0435\u0440\u0432\u043D\u0430\u044F \u043A\u043E\u043F\u0438\u044F \u041A\u0430\u043D\u0430\u0432\u043A\u0438 \u0432\u0435\u0440\u0441\u0438\u0438 2");
  if (d.schema > SCHEMA_VERSION) throw bad("\u041A\u043E\u043F\u0438\u044F \u0441\u0434\u0435\u043B\u0430\u043D\u0430 \u0431\u043E\u043B\u0435\u0435 \u043D\u043E\u0432\u043E\u0439 \u0432\u0435\u0440\u0441\u0438\u0435\u0439 \u043F\u0440\u0438\u043B\u043E\u0436\u0435\u043D\u0438\u044F: \u0441\u043D\u0430\u0447\u0430\u043B\u0430 \u043E\u0431\u043D\u043E\u0432\u0438\u0442\u0435 \u043F\u0440\u0438\u043B\u043E\u0436\u0435\u043D\u0438\u0435");
  for (const [name, n] of Object.entries(d.counts || {})) {
    if ((d.tables[name] || []).length !== n) throw bad(`\u041A\u043E\u043F\u0438\u044F \u043D\u0435\u043F\u043E\u043B\u043D\u0430\u044F: \u0432 \u0442\u0430\u0431\u043B\u0438\u0446\u0435 ${name} ${d.tables[name]?.length ?? 0} \u0441\u0442\u0440\u043E\u043A \u0432\u043C\u0435\u0441\u0442\u043E ${n}`);
  }
  return d;
}
async function restore(db, d, tz) {
  await db.ensureSchema(ALL_TABLES);
  const known = new Map(ALL_TABLES.map((t2) => [t2.name, t2]));
  for (const name of Object.keys(d.tables)) if (!known.has(name)) throw bad(`\u0412 \u043A\u043E\u043F\u0438\u0438 \u043D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u0430\u044F \u0442\u0430\u0431\u043B\u0438\u0446\u0430 ${name}`);
  for (const t2 of ALL_TABLES) {
    if (SKIP.has(t2.name) && !(t2.name in d.tables)) {
      await db.clearTable(t2);
      continue;
    }
    await db.clearTable(t2);
    const rows = d.tables[t2.name] || [];
    for (let i = 0; i < rows.length; i += 400) {
      const part = rows.slice(i, i + 400);
      await db.tx(async (tx) => {
        for (const r of part) tx.upsert(t2, r);
      });
    }
  }
  const after = await dump(db, Date.now(), tz);
  const a = JSON.stringify(d.checksums), b = JSON.stringify(after.checksums);
  const countsOk = Object.entries(d.counts).every(([k, n]) => after.counts[k] === n);
  if (a !== b || !countsOk) throw new Error("\u041F\u043E\u0441\u043B\u0435 \u0432\u043E\u0441\u0441\u0442\u0430\u043D\u043E\u0432\u043B\u0435\u043D\u0438\u044F \u043A\u043E\u043D\u0442\u0440\u043E\u043B\u044C\u043D\u044B\u0435 \u0441\u0443\u043C\u043C\u044B \u043D\u0435 \u0441\u043E\u0432\u043F\u0430\u043B\u0438 \u0441 \u043A\u043E\u043F\u0438\u0435\u0439. \u041F\u043E\u0432\u0442\u043E\u0440\u0438\u0442\u0435 \u0432\u043E\u0441\u0441\u0442\u0430\u043D\u043E\u0432\u043B\u0435\u043D\u0438\u0435.");
  return { ok: true, counts: after.counts, checksums: after.checksums };
}
var PREFIX = "backups/";
var stamp = (ms) => iso(ms).replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
async function backupTo(ctx, st, label = "daily") {
  const d = await dump(ctx.db, ctx.clock(), ctx.cfg.tz);
  const body = pack(d);
  const key = `${PREFIX}kanavka-${stamp(ctx.clock())}-${label}.json.gz`;
  await st.put(key, body);
  const all = (await st.list(PREFIX)).filter((x) => /\.json\.gz$/.test(x.key));
  const old = all.slice(0, Math.max(0, all.length - ctx.cfg.backupKeep));
  for (const x of old) await st.del(x.key);
  return { key, size: body.length, counts: d.counts, removed: old.length };
}
async function restoreFrom(ctx, st, key) {
  if (!key || !key.startsWith(PREFIX) || key.includes("..")) throw bad("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0438\u043C\u044F \u043A\u043E\u043F\u0438\u0438 \u0438\u0437 \u0441\u043F\u0438\u0441\u043A\u0430 (backups/\u2026)");
  const d = unpack(await st.get(key));
  const safety = await backupTo(ctx, st, "before-restore");
  const r = await restore(ctx.db, d, ctx.cfg.tz);
  return { ...r, restored: key, safety: safety.key };
}

// src/server/domain/boxes.ts
init_schema();

// src/shared/catalog.ts
var BOX_KINDS = { melodiya: "\u041C\u0435\u043B\u043E\u0434\u0438\u044F", foreign: "\u0417\u0430\u0440\u0443\u0431\u0435\u0436\u043D\u044B\u0435", appraisal: "\u041E\u0446\u0435\u043D\u043A\u0430" };
var MAIN_BOXES = Object.values(BOX_KINDS);
var isSovietRec = (r) => /мелоди|melodi/i.test(r.label || "") || /^(USSR|СССР)$/i.test((r.country || "").trim());

// src/server/domain/boxes.ts
async function appraisalBoxes(r) {
  return new Set((await r.select(T.boxes)).filter((b) => b.kind === "appraisal").map((b) => String(b.code)));
}

// src/server/domain/shop.ts
init_schema();

// src/server/domain/catalog.ts
init_schema();

// src/server/domain/reports.ts
init_schema();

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

// src/server/domain/photos.ts
var MAX_FULL = 600 * 1024;
var MAX_THUMB = 100 * 1024;
var photoUrl = (name, thumb = false) => `/photo/${name}${thumb ? "-t" : ""}.jpg`;

// src/server/domain/shop.ts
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
async function getSettings(ctx) {
  const row = await ctx.db.get(T.meta, { k: "shop" });
  try {
    const v = row?.s ? JSON.parse(String(row.s)) : {};
    return { ...EMPTY, ...v, on: { ...noFeatures(), ...v.on || {} } };
  } catch {
    return { ...EMPTY, on: noFeatures() };
  }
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
  const listed = new Set([...ALWAYS_OTHERS, ...st.others_list.split(",")].map((x) => x.trim().toLowerCase()).filter(Boolean));
  const rare = (g) => g !== OTHERS && (listed.has(g.toLowerCase()) || (count.get(g) || 0) < st.others_min);
  for (const r of records) {
    const keep = [...new Set(r.genres.filter((g) => g !== OTHERS && !rare(g)))];
    r.genres = keep.length ? keep : [OTHERS];
  }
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
  for (const x of records) {
    const r = byId.get(x.id);
    x.genres = musicGenres(rawGenres(r, pf(r)));
    if (on.photos && r.photos.length) {
      x.photos = r.photos.map((n) => ({ full: photoUrl(n), thumb: photoUrl(n, true) }));
      x.cover = x.photos[0].full;
      x.thumb = x.photos[0].thumb;
    }
  }
  groupOthers(records, settings);
  const have = new Set(records.map((x) => x.id));
  const pins = on.pins ? settings.pins.split(" ").filter((id) => have.has(id)) : [];
  const cert = on.cert && on.pay ? { min: settings.cert_min, step: settings.cert_step, days: settings.cert_days } : null;
  cache = { at: ctx.clock(), data: { records, settings, pins, cert } };
  return cache.data;
}
var PREVIEW_OK_MS = 30 * 864e5;
var PREVIEW_MISS_MS = 3 * 864e5;

// src/server/admin.ts
var CATALOG_WARN = 3e3;
async function setup(ctx) {
  await ctx.db.ensureSchema(ALL_TABLES);
  await ctx.db.tx(async (tx) => {
    tx.upsert(T.meta, { k: "schema", v: SCHEMA_VERSION, s: iso(ctx.clock()) });
  });
  return { ok: true, tables: ALL_TABLES.map((t2) => t2.name), schema: SCHEMA_VERSION };
}
var SELFTEST = { name: "k2_selftest", key: ["id"], cols: { id: "text", n: "int", s: "text" }, indexes: { by_n: ["n"] } };
async function selftest(ctx) {
  const steps = [];
  const t0 = ctx.clock();
  const db = ctx.db;
  const check = (cond, what) => {
    if (!cond) throw new Error("\u0421\u0430\u043C\u043E\u043F\u0440\u043E\u0432\u0435\u0440\u043A\u0430: " + what);
    steps.push(what);
  };
  await db.ensureSchema([SELFTEST]);
  await db.clearTable(SELFTEST);
  const big = 2 ** 40 + 7;
  await db.tx(async (tx) => {
    tx.upsert(SELFTEST, { id: "a", n: 1, s: "\u0442\u0435\u043A\u0441\u0442" });
    tx.upsert(SELFTEST, { id: "b", n: big, s: null });
    tx.upsert(SELFTEST, { id: "c", n: 3, s: "x" });
  });
  check((await db.get(SELFTEST, { id: "a" }))?.s === "\u0442\u0435\u043A\u0441\u0442", "\u0437\u0430\u043F\u0438\u0441\u044C \u0438 \u0447\u0442\u0435\u043D\u0438\u0435 \u0441\u0442\u0440\u043E\u043A\u0438");
  check((await db.get(SELFTEST, { id: "b" }))?.n === big && (await db.get(SELFTEST, { id: "b" }))?.s === null, "\u0431\u043E\u043B\u044C\u0448\u0438\u0435 \u0447\u0438\u0441\u043B\u0430 \u0438 \u043F\u0443\u0441\u0442\u044B\u0435 \u0437\u043D\u0430\u0447\u0435\u043D\u0438\u044F");
  check((await db.getMany(SELFTEST, ["a", "c", "zz"])).length === 2, "\u0447\u0442\u0435\u043D\u0438\u0435 \u043D\u0435\u0441\u043A\u043E\u043B\u044C\u043A\u0438\u0445 \u0441\u0442\u0440\u043E\u043A \u043F\u043E \u043A\u043B\u044E\u0447\u0443");
  check((await db.select(SELFTEST, { index: "by_n", where: [["n", ">=", 2]], order: [["n", "desc"]], limit: 1 }))[0]?.id === "b", "\u0432\u044B\u0431\u043E\u0440\u043A\u0430 \u043F\u043E \u0432\u0442\u043E\u0440\u0438\u0447\u043D\u043E\u043C\u0443 \u0438\u043D\u0434\u0435\u043A\u0441\u0443 \u0441 \u0441\u043E\u0440\u0442\u0438\u0440\u043E\u0432\u043A\u043E\u0439");
  let guarded = false;
  await db.tx(async (tx) => {
    const a = await tx.get(SELFTEST, { id: "a" });
    tx.upsert(SELFTEST, { id: "a", n: Number(a.n) + 1, s: a.s });
    tx.delete(SELFTEST, { id: "c" });
    try {
      await tx.get(SELFTEST, { id: "a" });
    } catch {
      guarded = true;
    }
  });
  check(guarded, "\u0437\u0430\u0449\u0438\u0442\u0430 \u043E\u0442 \u0447\u0442\u0435\u043D\u0438\u044F \u043F\u043E\u0441\u043B\u0435 \u0437\u0430\u043F\u0438\u0441\u0438 \u0432 \u0442\u0440\u0430\u043D\u0437\u0430\u043A\u0446\u0438\u0438");
  check((await db.get(SELFTEST, { id: "a" }))?.n === 2 && !await db.get(SELFTEST, { id: "c" }), "\u0438\u0437\u043C\u0435\u043D\u0435\u043D\u0438\u0435 \u0438 \u0443\u0434\u0430\u043B\u0435\u043D\u0438\u0435 \u0432 \u043E\u0434\u043D\u043E\u0439 \u0442\u0440\u0430\u043D\u0437\u0430\u043A\u0446\u0438\u0438");
  let rolledBack = false;
  try {
    await db.tx(async (tx) => {
      tx.upsert(SELFTEST, { id: "d", n: 4, s: "x" });
      throw new Error("\u0441\u0442\u043E\u043F");
    });
  } catch {
    rolledBack = true;
  }
  check(rolledBack && !await db.get(SELFTEST, { id: "d" }), "\u043E\u0442\u043A\u0430\u0442 \u0442\u0440\u0430\u043D\u0437\u0430\u043A\u0446\u0438\u0438 \u043F\u0440\u0438 \u043E\u0448\u0438\u0431\u043A\u0435");
  const results = await Promise.allSettled(Array.from({ length: 5 }, () => db.tx(async (tx) => {
    const a = await tx.get(SELFTEST, { id: "a" });
    tx.upsert(SELFTEST, { id: "a", n: Number(a.n) + 1, s: a.s });
  })));
  check(results.every((r) => r.status === "fulfilled") && (await db.get(SELFTEST, { id: "a" }))?.n === 7, "\u043E\u0434\u043D\u043E\u0432\u0440\u0435\u043C\u0435\u043D\u043D\u044B\u0435 \u0442\u0440\u0430\u043D\u0437\u0430\u043A\u0446\u0438\u0438: \u043A\u043E\u043D\u0444\u043B\u0438\u043A\u0442\u044B \u043F\u043E\u0432\u0442\u043E\u0440\u044F\u044E\u0442\u0441\u044F, \u043D\u0438\u0447\u0435\u0433\u043E \u043D\u0435 \u0442\u0435\u0440\u044F\u0435\u0442\u0441\u044F");
  await db.clearTable(SELFTEST);
  return { ok: true, storage: db.kind, steps, ms: ctx.clock() - t0 };
}
var WIPE_TABLES = [T.records, T.barcodes, T.movements, T.ops, T.stocktakes, T.scans, T.counts, T.daily, T.orders, T.reserves];
async function wipe(ctx, opts) {
  const backup = opts.storage ? (await backupTo(ctx, opts.storage, "before-wipe")).key : null;
  const before = {};
  for (const t2 of WIPE_TABLES) {
    before[t2.name] = (await ctx.db.scanAll(t2)).length;
    await ctx.db.clearTable(t2);
  }
  const now = ctx.clock();
  await ctx.db.tx(async (tx) => {
    if (opts.resetCodes) for (const s of ["KN", "SD"]) tx.delete(T.meta, { k: "series:" + s });
    tx.upsert(T.meta, { k: "catalog_epoch", v: now, s: "wipe-" + now });
  });
  const removed = Object.values(before).reduce((a, b) => a + b, 0);
  return {
    ok: true,
    backup,
    removed: before,
    resetCodes: !!opts.resetCodes,
    text: `\u0411\u0430\u0437\u0430 \u0443\u0447\u0451\u0442\u0430 \u043E\u0447\u0438\u0449\u0435\u043D\u0430: \u0443\u0434\u0430\u043B\u0435\u043D\u043E \u0441\u0442\u0440\u043E\u043A ${removed} (\u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043E\u043A ${before[T.records.name]}, \u0437\u0430\u043F\u0438\u0441\u0435\u0439 \u0436\u0443\u0440\u043D\u0430\u043B\u0430 ${before[T.movements.name]}).
\u0421\u043E\u0442\u0440\u0443\u0434\u043D\u0438\u043A\u0438, \u044F\u0449\u0438\u043A\u0438 \u0438 \u0441\u043F\u0440\u0430\u0432\u043E\u0447\u043D\u0438\u043A Discogs \u0441\u043E\u0445\u0440\u0430\u043D\u0435\u043D\u044B. ${opts.resetCodes ? "\u041D\u043E\u043C\u0435\u0440\u0430 \u043A\u043E\u0434\u043E\u0432 \u043D\u0430\u0447\u043D\u0443\u0442\u0441\u044F \u0437\u0430\u043D\u043E\u0432\u043E \u0441 KN000001 \u0438 SD000001." : "\u041D\u043E\u043C\u0435\u0440\u0430 \u043D\u043E\u0432\u044B\u0445 \u043A\u043E\u0434\u043E\u0432 \u043F\u0440\u043E\u0434\u043E\u043B\u0436\u0430\u0442\u0441\u044F \u0441 \u043F\u0440\u0435\u0436\u043D\u0438\u0445 \u2014 \u0441\u0442\u0430\u0440\u044B\u0435 \u043D\u0430\u043A\u043B\u0435\u0439\u043A\u0438 \u043D\u0435 \u0441\u043E\u0432\u043F\u0430\u0434\u0443\u0442 \u0441 \u043D\u043E\u0432\u044B\u043C\u0438."}
` + (backup ? `\u041A\u043E\u043F\u0438\u044F \u043F\u0435\u0440\u0435\u0434 \u043E\u0447\u0438\u0441\u0442\u043A\u043E\u0439: ${backup}` : "\u0420\u0435\u0437\u0435\u0440\u0432\u043D\u0430\u044F \u043A\u043E\u043F\u0438\u044F \u043D\u0435 \u0441\u0434\u0435\u043B\u0430\u043D\u0430: \u0431\u0430\u043A\u0435\u0442 \u043D\u0435 \u043D\u0430\u0441\u0442\u0440\u043E\u0435\u043D.")
  };
}
async function maxLink(ctx, code) {
  const max = ctx.max;
  if (!max?.enabled()) throw bad("\u0411\u043E\u0442 MAX \u043D\u0435 \u043F\u043E\u0434\u043A\u043B\u044E\u0447\u0451\u043D: \u0432\u043F\u0438\u0448\u0438\u0442\u0435 MAX_BOT_TOKEN \u0432 kanavka.env \u0438 \u0432\u044B\u043F\u043E\u043B\u043D\u0438\u0442\u0435 ./kanavka.sh deploy");
  if (!code) {
    let me;
    try {
      me = await max.me();
    } catch (e) {
      throw bad("MAX: " + maxErrorText(e));
    }
    const c = String(1e5 + randomInt(9e5));
    const link = me.username ? `https://max.ru/${me.username}?start=${c}` : "";
    return { ok: true, code: c, link, bot: me.name || me.username, linked: false };
  }
  if (!/^\d{6}$/.test(code)) throw bad("\u041D\u0435\u0432\u0435\u0440\u043D\u044B\u0439 \u043A\u043E\u0434");
  let ups;
  try {
    ups = await max.updates(20);
  } catch (e) {
    throw bad("MAX: " + maxErrorText(e));
  }
  const u = findByCode(ups, code);
  if (!u) return { ok: true, linked: false };
  await ctx.db.tx(async (tx) => {
    tx.upsert(T.meta, { k: OWNER_KEY, v: ctx.clock(), s: JSON.stringify({ ...u, linked_at: new Date(ctx.clock()).toISOString() }) });
  });
  const sent = await max.send("\u0413\u043E\u0442\u043E\u0432\u043E! \u041D\u043E\u0432\u044B\u0435 \u0437\u0430\u043A\u0430\u0437\u044B \u0441 \u0441\u0430\u0439\u0442\u0430 \xAB\u041A\u0430\u043D\u0430\u0432\u043A\u0430\xBB \u0431\u0443\u0434\u0443\u0442 \u043F\u0440\u0438\u0445\u043E\u0434\u0438\u0442\u044C \u0441\u044E\u0434\u0430.", "user:" + u.user_id);
  return { ok: true, linked: true, name: u.name, sent, chatOverride: !!ctx.cfg.maxChat };
}
async function runAdmin(ctx, ev, deps) {
  switch (ev.action) {
    case "setup":
      return setup(ctx);
    case "selftest":
      return selftest(ctx);
    case "status": {
      const users = await usersCount(ctx);
      const mo = await maxOwner(ctx.db);
      return {
        ok: true,
        version: ctx.cfg.version,
        storage: ctx.db.kind,
        users,
        discogs: ctx.discogs.enabled(),
        backupBucket: ctx.cfg.backupBucket || null,
        tz: ctx.cfg.tz,
        max: { bot: !!ctx.max?.enabled(), to: ctx.cfg.maxChat || (mo ? `${mo.name} (\u043B\u0438\u0447\u043D\u044B\u0435 \u0441\u043E\u043E\u0431\u0449\u0435\u043D\u0438\u044F)` : null) },
        // уведомления на телефоны сотрудников: есть ли ключ и сколько телефонов подключено
        push: { key: !!ctx.push?.enabled(), devices: (await ctx.db.select(T.push)).length },
        // витрина: какие функции включены и сколько карточек в каталоге (весь каталог грузится в браузер покупателя)
        shop: await (async () => {
          const st = await getSettings(ctx);
          const n = (await shopCatalog(ctx)).records.length;
          return {
            records: n,
            features: FEATURE_KEYS.filter((k) => st.on[k]).map((k) => FEATURES[k]),
            mail: st.on.email ? ctx.mail?.enabled() ? `\u0432\u043A\u043B\u044E\u0447\u0435\u043D\u0430, \u043E\u0442\u043F\u0440\u0430\u0432\u0438\u0442\u0435\u043B\u044C ${st.email_from}` : "\u0432\u043A\u043B\u044E\u0447\u0435\u043D\u0430, \u043D\u043E \u0444\u0443\u043D\u043A\u0446\u0438\u044F \u043D\u0435 \u043F\u043E\u043B\u0443\u0447\u0438\u043B\u0430 \u0442\u043E\u043A\u0435\u043D \u0434\u043B\u044F Postbox" : "\u0432\u044B\u043A\u043B\u044E\u0447\u0435\u043D\u0430",
            ...n >= CATALOG_WARN ? { warning: `\u0412 \u043A\u0430\u0442\u0430\u043B\u043E\u0433\u0435 \u0441\u0430\u0439\u0442\u0430 ${n} \u043A\u0430\u0440\u0442\u043E\u0447\u0435\u043A: \u043E\u0442 ${CATALOG_WARN} \u0441\u0430\u0439\u0442 \u043D\u0430\u0447\u0438\u043D\u0430\u0435\u0442 \u043E\u0442\u043A\u0440\u044B\u0432\u0430\u0442\u044C\u0441\u044F \u043C\u0435\u0434\u043B\u0435\u043D\u043D\u0435\u0435 \u2014 \u043F\u043E\u0440\u0430 \u043F\u0435\u0440\u0435\u043D\u043E\u0441\u0438\u0442\u044C \u043F\u043E\u0438\u0441\u043A \u043D\u0430 \u0441\u0435\u0440\u0432\u0435\u0440.` } : {}
          };
        })()
      };
    }
    case "owner":
      return ensureOwner(ctx, ev);
    case "check": {
      const r = await checkData(ctx.db, ctx.cfg.tz);
      return { ...r, text: r.ok ? `\u0414\u0430\u043D\u043D\u044B\u0435 \u0432 \u043F\u043E\u0440\u044F\u0434\u043A\u0435: \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043E\u043A ${r.counts.records}, \u0437\u0430\u043F\u0438\u0441\u0435\u0439 \u0436\u0443\u0440\u043D\u0430\u043B\u0430 ${r.counts.movements}.` : `\u041D\u0430\u0439\u0434\u0435\u043D\u043E \u043F\u0440\u043E\u0431\u043B\u0435\u043C: ${r.problems.length}
` + r.problems.map((p) => `[${p.kind}] ${p.message}`).join("\n") };
    }
    case "migrate": {
      const mode = ev.mode === "apply" ? "apply" : "dry-run";
      if (mode === "apply") await setup(ctx);
      const src = deps.legacy ? await deps.legacy() : ctx.db;
      const r = await migrate(ctx, src, { mode, replace: !!ev.replace });
      return { ...r, text: migrateText(r) };
    }
    case "shop-url": {
      const s = await getSettings(ctx);
      if (!/^https:\/\/[a-z0-9.-]+$/i.test(String(ev.url || ""))) return { ok: true, url: s.url, changed: false };
      const next = { ...s, api: String(ev.url), url: s.url || String(ev.url) };
      if (next.api === s.api && next.url === s.url) return { ok: true, url: s.url, changed: false };
      await ctx.db.tx(async (tx) => {
        tx.upsert(T.meta, { k: "shop", v: ctx.clock(), s: JSON.stringify(next) });
      });
      resetShopCache();
      return { ok: true, url: next.url, api: next.api, changed: true };
    }
    case "max-link":
      return maxLink(ctx, String(ev.code || ""));
    case "popularity":
      return refreshPop(ctx, { limit: ev.limit ?? 200, budgetMs: 24e4 });
    case "wipe": {
      if (ev.confirm !== "\u0421\u0422\u0415\u0420\u0415\u0422\u042C") throw bad('\u041E\u0447\u0438\u0441\u0442\u043A\u0430 \u0443\u0434\u0430\u043B\u0438\u0442 \u0432\u0441\u0435 \u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043A\u0438 \u0438 \u0436\u0443\u0440\u043D\u0430\u043B. \u0414\u043B\u044F \u043F\u043E\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0435\u043D\u0438\u044F \u043F\u0435\u0440\u0435\u0434\u0430\u0439\u0442\u0435 confirm: "\u0421\u0422\u0415\u0420\u0415\u0422\u042C"');
      return wipe(ctx, { resetCodes: !!ev.resetCodes, storage: deps.storage?.() });
    }
    case "backup": {
      if (!deps.storage) throw bad("\u0420\u0435\u0437\u0435\u0440\u0432\u043D\u044B\u0435 \u043A\u043E\u043F\u0438\u0438 \u0432 \u043E\u0431\u043B\u0430\u043A\u0435 \u043D\u0435 \u043D\u0430\u0441\u0442\u0440\u043E\u0435\u043D\u044B (\u043D\u0435\u0442 BACKUP_BUCKET)");
      return backupTo(ctx, deps.storage(), "manual");
    }
    case "backups": {
      if (!deps.storage) throw bad("\u0420\u0435\u0437\u0435\u0440\u0432\u043D\u044B\u0435 \u043A\u043E\u043F\u0438\u0438 \u0432 \u043E\u0431\u043B\u0430\u043A\u0435 \u043D\u0435 \u043D\u0430\u0441\u0442\u0440\u043E\u0435\u043D\u044B (\u043D\u0435\u0442 BACKUP_BUCKET)");
      const list2 = await deps.storage().list(PREFIX);
      return { ok: true, backups: list2.reverse() };
    }
    case "restore": {
      if (!deps.storage) throw bad("\u0420\u0435\u0437\u0435\u0440\u0432\u043D\u044B\u0435 \u043A\u043E\u043F\u0438\u0438 \u0432 \u043E\u0431\u043B\u0430\u043A\u0435 \u043D\u0435 \u043D\u0430\u0441\u0442\u0440\u043E\u0435\u043D\u044B (\u043D\u0435\u0442 BACKUP_BUCKET)");
      if (ev.confirm !== "\u0412\u041E\u0421\u0421\u0422\u0410\u041D\u041E\u0412\u0418\u0422\u042C") throw bad('\u0412\u043E\u0441\u0441\u0442\u0430\u043D\u043E\u0432\u043B\u0435\u043D\u0438\u0435 \u0437\u0430\u043C\u0435\u043D\u0438\u0442 \u0432\u0441\u0435 \u0442\u0435\u043A\u0443\u0449\u0438\u0435 \u0434\u0430\u043D\u043D\u044B\u0435. \u0414\u043B\u044F \u043F\u043E\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0435\u043D\u0438\u044F \u043F\u0435\u0440\u0435\u0434\u0430\u0439\u0442\u0435 confirm: "\u0412\u041E\u0421\u0421\u0422\u0410\u041D\u041E\u0412\u0418\u0422\u042C"');
      return restoreFrom(ctx, deps.storage(), String(ev.key || ""));
    }
    default:
      throw bad("\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u0430\u044F \u043A\u043E\u043C\u0430\u043D\u0434\u0430: " + ev.action);
  }
}

// src/local/cli.ts
var args = process.argv.slice(2);
var cmd = args[0];
var flag = (n) => args.includes(n);
var opt = (n) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : void 0;
};
async function ask(q, hidden = false) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) rl._writeToOutput = (s) => {
    if (s.includes(q)) process.stdout.write(s);
  };
  return new Promise((res) => rl.question(q, (a) => {
    rl.close();
    if (hidden) process.stdout.write("\n");
    res(a);
  }));
}
async function main() {
  const log = makeLog(false);
  const ctx = await makeCtx({ env: process.env, log: () => void 0 });
  try {
    switch (cmd) {
      case "setup":
        console.log(JSON.stringify(await setup(ctx)));
        break;
      case "migrate": {
        const mode = flag("--apply") ? "apply" : "dry-run";
        let legacy;
        const file = opt("--from-sqlite");
        if (file) {
          if (!fs3.existsSync(file)) throw new Error("\u041D\u0435\u0442 \u0444\u0430\u0439\u043B\u0430 " + file);
          const { openSqlite: openSqlite2 } = await Promise.resolve().then(() => (init_sqlite(), sqlite_exports));
          legacy = async () => openSqlite2(path2.resolve(file));
        } else if (!flag("--from-ydb")) throw new Error("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0438\u0441\u0442\u043E\u0447\u043D\u0438\u043A: --from-sqlite \u043F\u0443\u0442\u044C/\u043A/kanavka.db \u0438\u043B\u0438 --from-ydb");
        const r = await runAdmin(ctx, { action: "migrate", mode, replace: flag("--replace") }, { legacy });
        console.log(r.text);
        if (opt("--report")) fs3.writeFileSync(opt("--report"), JSON.stringify(r, null, 2));
        process.exitCode = r.ok ? 0 : 2;
        break;
      }
      case "check": {
        const r = await runAdmin(ctx, { action: "check" }, {});
        console.log(r.text);
        process.exitCode = r.ok ? 0 : 2;
        break;
      }
      case "backup": {
        const d = await dump(ctx.db, Date.now(), ctx.cfg.tz);
        const out = opt("--out") || path2.join(process.env.DATA_DIR || "data", "backups", `kanavka-${iso(Date.now()).slice(0, 16).replace(/[-:]/g, "").replace("T", "-")}.json.gz`);
        fs3.mkdirSync(path2.dirname(out), { recursive: true });
        fs3.writeFileSync(out, pack(d));
        console.log(`\u041A\u043E\u043F\u0438\u044F \u0441\u043E\u0445\u0440\u0430\u043D\u0435\u043D\u0430: ${out} (\u043F\u043B\u0430\u0441\u0442\u0438\u043D\u043E\u043A ${d.counts.k2_records}, \u0437\u0430\u043F\u0438\u0441\u0435\u0439 \u0436\u0443\u0440\u043D\u0430\u043B\u0430 ${d.counts.k2_movements})`);
        break;
      }
      case "restore": {
        const file = args[1];
        if (!file || !fs3.existsSync(file)) throw new Error("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u0444\u0430\u0439\u043B \u043A\u043E\u043F\u0438\u0438");
        const d = unpack(fs3.readFileSync(file));
        if (!flag("--yes")) {
          const a = await ask(`\u0412\u0441\u0435 \u0442\u0435\u043A\u0443\u0449\u0438\u0435 \u0434\u0430\u043D\u043D\u044B\u0435 \u0431\u0443\u0434\u0443\u0442 \u0437\u0430\u043C\u0435\u043D\u0435\u043D\u044B \u043A\u043E\u043F\u0438\u0435\u0439 \u043E\u0442 ${d.created_at}. \u041D\u0430\u043F\u0438\u0448\u0438\u0442\u0435 \u0414\u0410: `);
          if (a.trim().toUpperCase() !== "\u0414\u0410") {
            console.log("\u041E\u0442\u043C\u0435\u043D\u0435\u043D\u043E");
            break;
          }
        }
        await setup(ctx);
        const r = await restore(ctx.db, d, ctx.cfg.tz);
        console.log("\u0412\u043E\u0441\u0441\u0442\u0430\u043D\u043E\u0432\u043B\u0435\u043D\u043E:", JSON.stringify(r.counts));
        break;
      }
      case "owner": {
        const login = args[1];
        if (!login) throw new Error("\u0423\u043A\u0430\u0436\u0438\u0442\u0435 \u043B\u043E\u0433\u0438\u043D: owner \u041B\u041E\u0413\u0418\u041D [\u0418\u041C\u042F]");
        const password = process.env.KANAVKA_PASSWORD || await ask("\u041F\u0430\u0440\u043E\u043B\u044C (\u043D\u0435 \u043C\u0435\u043D\u044C\u0448\u0435 8 \u0441\u0438\u043C\u0432\u043E\u043B\u043E\u0432): ", true);
        await setup(ctx);
        const r = await runAdmin(ctx, { action: "owner", login, name: args[2], password }, {});
        console.log(r.created ? `\u0421\u043E\u0437\u0434\u0430\u043D \u0432\u043B\u0430\u0434\u0435\u043B\u0435\u0446 ${r.login}` : `\u0412\u043B\u0430\u0434\u0435\u043B\u044C\u0446\u0443 ${r.login} \u0437\u0430\u0434\u0430\u043D \u043D\u043E\u0432\u044B\u0439 \u043F\u0430\u0440\u043E\u043B\u044C`);
        break;
      }
      default:
        console.log("\u041A\u043E\u043C\u0430\u043D\u0434\u044B: setup | migrate | check | backup | restore | owner (\u0441\u043C. \u043D\u0430\u0447\u0430\u043B\u043E src/local/cli.ts)");
        process.exitCode = 1;
    }
  } catch (e) {
    log("\u041E\u0448\u0438\u0431\u043A\u0430: " + String(e?.message || e));
    process.exitCode = 1;
  } finally {
    await ctx.db.close();
  }
}
main();
