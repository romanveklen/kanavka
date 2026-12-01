// Общие помощники для тестов: база (в памяти, «как YDB» или файл SQLite), приложение в процессе,
// HTTP-клиент с cookie, проверка целостности, запуск сервера отдельным процессом.
//
// Тесты не зависят от облака. Контракт с настоящей YDB — в tests/ydb.test.ts (нужна локальная YDB, см. там).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { ALL_TABLES, T } from '../src/server/db/schema.js';
import type { Db } from '../src/server/db/db.js';
import { openMemory, type MemoryOptions } from '../src/server/db/memory.js';
import { openSqlite } from '../src/server/db/sqlite.js';
import { loadConfig, type Config } from '../src/server/config.js';
import type { Ctx } from '../src/server/domain/context.js';
import { createDiscogs } from '../src/server/domain/discogs.js';
import { createItunes } from '../src/server/domain/itunes.js';
import { createApp } from '../src/server/http/app.js';
import { staticFiles } from '../src/server/http/static.js';
import { hashPassword } from '../src/server/domain/users.js';
import { fromRow, type Rec } from '../src/server/domain/records.js';
import { recordMovements } from '../src/server/domain/catalog.js';
import { checkData } from '../src/server/domain/check.js';
import { setup } from '../src/server/admin.js';
import { iso } from '../src/server/domain/context.js';

export const ROOT = path.resolve(__dirname, '..');
export const PUBLIC = path.join(ROOT, 'dist', 'function', 'public');
export const TZ = 'Asia/Tomsk';

export function tmpDir(prefix = 'kanavka2-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Часы, которые тест может «перевести вперёд» (отмена операций только за сутки и т. п.). */
export class Clock {
  offset = 0;
  now = () => Date.now() + this.offset;
  advance(ms: number) { this.offset += ms; }
}

export interface Env { db: Db; ctx: Ctx; clock: Clock; app: ReturnType<typeof createApp>; logs: string[]; close: () => Promise<void> }

export interface EnvOptions {
  /** ydb — настоящая YDB по адресу TEST_YDB (см. tests/ydb.test.ts) */
  db?: 'memory' | 'occ' | 'sqlite' | 'ydb';
  dir?: string;
  cfg?: Partial<Config>;
  memory?: MemoryOptions;
  discogs?: { api: string; token: string; spacingMs?: number; timeoutMs?: number };
  itunes?: { api: string };
}

export async function makeEnv(o: EnvOptions = {}): Promise<Env> {
  const kind = o.db || 'sqlite';
  let db: Db;
  if (kind === 'ydb') {
    const { openYdb } = await import('../src/server/db/ydb.js');
    const { AnonymousCredentialsProvider } = await import('@ydbjs/auth/anonymous');
    const { AccessTokenCredentialsProvider } = await import('@ydbjs/auth/access-token');
    const credentials = process.env.YDB_ACCESS_TOKEN ? new AccessTokenCredentialsProvider({ token: process.env.YDB_ACCESS_TOKEN }) : new AnonymousCredentialsProvider();
    db = await openYdb(process.env.TEST_YDB!, { credentials });
    await db.ensureSchema(ALL_TABLES);
    for (const t of ALL_TABLES) await db.clearTable(t);
  } else db = kind === 'sqlite' ? openSqlite(path.join(o.dir || tmpDir(), 'kanavka2.db')) : openMemory({ ...(o.memory || {}), occ: kind === 'occ' });
  await db.ensureSchema(ALL_TABLES);
  const clock = new Clock();
  const cfg: Config = { ...loadConfig({}), cookieSecure: true, tz: TZ, ...(o.cfg || {}) };
  const logs: string[] = [];
  const discogs = createDiscogs({ token: o.discogs?.token || '', api: o.discogs?.api || 'http://127.0.0.1:9', now: clock.now, spacingMs: o.discogs?.spacingMs, timeoutMs: o.discogs?.timeoutMs });
  const itunes = o.itunes ? createItunes({ api: o.itunes.api, countries: ['RU', 'US'] }) : undefined;
  const ctx: Ctx = { db, cfg, clock: clock.now, discogs, itunes, log: (m, x) => { logs.push(m + (x === undefined ? '' : ' ' + JSON.stringify(x))); } };
  await setup(ctx);
  const app = createApp({ ctx: async () => ctx, files: fs.existsSync(PUBLIC) ? staticFiles(PUBLIC) : undefined, version: 'test' });
  return { db, ctx, clock, app, logs, close: () => db.close() };
}

export async function addUser(env: Env, login: string, opts: { password?: string; name?: string; role?: 'owner' | 'seller' | 'cashier'; disabled?: boolean } = {}) {
  const at = iso(env.clock.now());
  await env.db.tx(async tx => {
    tx.upsert(T.users, {
      login, name: opts.name || login, pass_hash: hashPassword(opts.password || 'secret123'), role: opts.role || 'seller',
      disabled: opts.disabled ? 1 : 0, created_at: at, updated_at: at,
    });
  });
}

type Fetcher = (req: Request, ip: string) => Promise<Response>;
let ipSeq = 0;

/** HTTP-клиент: в процессе (app.fetch, как API Gateway) или к серверу по адресу. Свой адрес IP у каждого клиента. */
export class Client {
  cookie = '';
  ip: string;
  private f: Fetcher;
  private base: string;
  constructor(target: Env | string, ip?: string) {
    this.ip = ip || `10.0.${(ipSeq >> 8) & 255}.${ipSeq++ & 255}`;
    if (typeof target === 'string') { this.base = target; this.f = req => fetch(req); }
    else { this.base = 'https://kanavka.test'; this.f = (req, ipAddr) => Promise.resolve(target.app.fetch(req, { ip: ipAddr })); }
  }
  async req(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
    const h: Record<string, string> = { ...headers };
    if (this.cookie) h.cookie = this.cookie;
    let payload: BodyInit | undefined;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) { h['content-type'] = 'application/json'; payload = typeof body === 'string' ? body : JSON.stringify(body); }
    const res = await this.f(new Request(this.base + url, { method, headers: h, body: payload, redirect: 'manual' }), this.ip);
    for (const c of res.headers.getSetCookie()) {
      const m = /^kanavka2_sid=([^;]*)/.exec(c);
      if (m) this.cookie = m[1] ? `kanavka2_sid=${m[1]}` : '';
    }
    const ct = res.headers.get('content-type') || '';
    const data: any = ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, data, headers: res.headers };
  }
  get(u: string, h?: Record<string, string>) { return this.req('GET', u, undefined, h); }
  post(u: string, b: unknown = {}, h?: Record<string, string>) { return this.req('POST', u, b, h); }
  patch(u: string, b: unknown = {}, h?: Record<string, string>) { return this.req('PATCH', u, b, h); }
  del(u: string, h?: Record<string, string>) { return this.req('DELETE', u, undefined, h); }
  async login(login: string, password = 'secret123') {
    const r = await this.post('/api/login', { login, password });
    if (r.status !== 200) throw new Error('login failed: ' + JSON.stringify(r.data));
    return r;
  }
}

/** Проблемы целостности (пустой список — всё сходится): остаток = сумма журнала, остаток после каждой записи, чеки… */
export async function journalMismatches(db: Db) {
  return (await checkData(db, TZ)).problems.filter(p => p.kind !== 'сотрудники');
}
export async function dbRecord(db: Db, id: string): Promise<Rec> {
  const r = await db.get(T.records, { id });
  if (!r) throw new Error('нет пластинки ' + id);
  return fromRow(r);
}
export const movementsOf = (db: Db, id: string) => recordMovements(db, id, 100000);

export async function newRecord(c: Client, fields: Record<string, unknown> = {}) {
  const r = await c.post('/api/records', { artist: 'Artist', album: 'Album', price: 1000, qty: 1, ...fields, condition: 'VG/VG' });
  if (r.status !== 200) throw new Error('newRecord: ' + JSON.stringify(r.data));
  return r.data;
}

export const hasCyr = (s: unknown) => /[а-яё]/i.test(String(s ?? ''));
export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export async function waitFor<T>(fn: () => Promise<T> | T, { timeout = 30000, step = 100 } = {}): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* ещё не готово */ }
    if (Date.now() - t0 > timeout) throw new Error('waitFor: timeout');
    await sleep(step);
  }
}

export interface Spawned { child: ChildProcess; base: string; port: number; log: () => string; stop: () => Promise<void> }
/** Сервер отдельным процессом — как несколько копий облачной функции на одной базе. */
export function spawnServer(env: Record<string, string>, port?: number): Spawned {
  const p = port || 30000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'dist/local/server.js')], {
    env: { ...process.env, PORT: String(p), COOKIE_SECURE: '0', RETRY_PAUSE_MS: '500', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout!.on('data', d => (log += d));
  child.stderr!.on('data', d => (log += d));
  return {
    child, base: `http://127.0.0.1:${p}`, port: p, log: () => log,
    stop: () => new Promise(r => { if (child.exitCode != null) return r(); child.once('exit', () => r()); child.kill('SIGKILL'); }),
  };
}

/** Сегодняшняя дата магазина ГГГГ-ММ-ДД */
export function today(tz = TZ) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  return p;
}
