// Сборка контекста приложения: какая база, какие настройки, Discogs, журнал.
import type { CredentialsProvider } from '@ydbjs/auth';
import type { Db } from './db/db.js';
import { DbError } from './db/db.js';
import { type Config, loadConfig } from './config.js';
import type { Ctx } from './domain/context.js';
import { createDiscogs } from './domain/discogs.js';
import { createItunes } from './domain/itunes.js';
import { createMax } from './domain/max.js';
import { createMail } from './domain/mail.js';
import { createPush } from './domain/webpush.js';
import type { Storage } from './domain/backup.js';

export type Log = (msg: string, extra?: unknown) => void;

export function makeLog(json: boolean): Log {
  return (msg, extra) => {
    const level = /^(Ошибка|База|Нет таблиц)/.test(msg) ? 'ERROR' : 'INFO';
    if (json) console.log(JSON.stringify({ level, msg: extra === undefined ? msg : `${msg} ${typeof extra === 'string' ? extra : JSON.stringify(extra)}` }));
    else console.log(msg, extra ?? '');
  };
}

export interface BootOptions {
  env?: Record<string, string | undefined>;
  credentials?: () => Promise<CredentialsProvider>;
  /** готовая база (тесты) */
  db?: Db;
  clock?: () => number;
  fetch?: typeof fetch;
  log?: Log;
  cfg?: Partial<Config>;
  /** IAM-токен сервисного аккаунта функции — для писем через Postbox */
  mailToken?: () => string;
  /** Object Storage: свои фото пластинок */
  storage?: () => Storage;
}

export async function openDbFromEnv(env: Record<string, string | undefined>, credentials?: () => Promise<CredentialsProvider>, log?: Log): Promise<Db> {
  const cs = env.YDB_CONNECTION_STRING || '';
  if (cs) {
    let cred: CredentialsProvider;
    if (env.YDB_ANONYMOUS === '1') {
      const { AnonymousCredentialsProvider } = await import('@ydbjs/auth/anonymous');
      cred = new AnonymousCredentialsProvider();
    } else if (env.YDB_ACCESS_TOKEN) {
      const { AccessTokenCredentialsProvider } = await import('@ydbjs/auth/access-token');
      cred = new AccessTokenCredentialsProvider({ token: env.YDB_ACCESS_TOKEN });
    } else if (credentials) {
      cred = await credentials();
    } else {
      throw new DbError('Для подключения к YDB с компьютера нужен IAM-токен: YDB_ACCESS_TOKEN=$(yc iam create-token)', 'unavailable');
    }
    log?.('Подключаюсь к базе YDB…');
    const { openYdb } = await import('./db/ydb.js');
    return openYdb(cs, { credentials: cred, connectTimeoutMs: Number(env.YDB_CONNECT_TIMEOUT_MS) || 10000 });
  }
  const path = await import('node:path');
  const dir = env.DATA_DIR || path.join(process.cwd(), 'data');
  log?.('Подключаюсь к базе SQLite: ' + path.join(dir, 'kanavka2.db'));
  const { openSqlite } = await import('./db/sqlite.js');
  return openSqlite(path.join(dir, 'kanavka2.db'));
}

const siteOf = (appUrl: string) => { try { return new URL(appUrl).origin; } catch { return 'https://kanavka.store'; } };

export async function makeCtx(o: BootOptions = {}): Promise<Ctx> {
  const env = o.env || process.env;
  const cfg: Config = { ...loadConfig(env), ...(o.cfg || {}) };
  const log = o.log || makeLog(false);
  const db = o.db || (await openDbFromEnv(env, o.credentials, log));
  // новая версия приложения на старой базе: недостающие колонки дописываются при первом запуске
  if (!o.db && db.ensureColumns) {
    const { ALL_TABLES } = await import('./db/schema.js');
    try { await db.ensureColumns(ALL_TABLES); } catch (e) { log('Ошибка: не удалось дописать колонки в таблицы — ' + String((e as Error)?.message || e)); }
  }
  const clock = o.clock || Date.now;
  const discogs = createDiscogs({ token: cfg.discogsToken, api: cfg.discogsApi, fetch: o.fetch, now: clock });
  const itunes = createItunes({ api: cfg.itunesApi, countries: cfg.itunesCountries, fetch: o.fetch });
  const max = createMax({ api: cfg.maxApi, token: cfg.maxToken, caFile: cfg.maxCaFile, fetch: o.fetch, log });
  const mail = createMail({ api: cfg.mailApi, token: o.mailToken || (() => env.MAIL_TOKEN || ''), fetch: o.fetch, log });
  // подпись уведомлений — адрес сайта (Apple требует https-адрес или mailto в поле sub)
  const push = createPush({ key: cfg.vapidKey, subject: siteOf(cfg.appUrl), fetch: o.fetch, now: clock, allowAnyHost: cfg.pushAnyHost });
  return { db, cfg, clock, discogs, itunes, max, mail, push, storage: o.storage, log };
}

/** Ленивое подключение с паузой после ошибки: не долбить базу на каждый запрос, пока она недоступна. */
export function lazyCtx(build: () => Promise<Ctx>, pauseMs = 5000) {
  let p: Promise<Ctx> | null = null;
  let failedAt = 0;
  let lastErr: unknown = null;
  return () => {
    if (!p) {
      if (lastErr && Date.now() - failedAt < pauseMs) return Promise.reject(lastErr);
      p = build().then(ctx => { lastErr = null; return ctx; }, e => { p = null; lastErr = e; failedAt = Date.now(); throw e; });
    }
    return p;
  };
}
