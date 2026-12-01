// Служебные команды: вызываются из консоли (./kanavka.sh …) прямым вызовом функции, не через интернет-адрес.
import { randomInt } from 'node:crypto';
import { OWNER_KEY, findByCode, maxErrorText, maxOwner } from './domain/max.js';
import { refreshPop } from './domain/popularity.js';
import { ALL_TABLES, SCHEMA_VERSION, T } from './db/schema.js';
import { bad } from './errors.js';
import type { Db } from './db/db.js';
import type { TableDef } from './db/schema.js';
import type { Ctx } from './domain/context.js';
import { iso } from './domain/context.js';
import { ensureOwner, usersCount } from './domain/users.js';
import { checkData } from './domain/check.js';
import { migrate, migrateText } from './domain/migrate.js';
import { backupTo, restoreFrom, PREFIX, type Storage } from './domain/backup.js';
import { getSettings, resetShopCache, shopCatalog } from './domain/shop.js';
import { FEATURES, FEATURE_KEYS } from '../shared/codes.js';

/** столько карточек каталог сайта держит без заметного замедления: он целиком уходит в браузер покупателя */
export const CATALOG_WARN = 3000;

export async function setup(ctx: Ctx) {
  await ctx.db.ensureSchema(ALL_TABLES);
  await ctx.db.tx(async tx => { tx.upsert(T.meta, { k: 'schema', v: SCHEMA_VERSION, s: iso(ctx.clock()) }); });
  return { ok: true, tables: ALL_TABLES.map(t => t.name), schema: SCHEMA_VERSION };
}

/** Самопроверка базы: короткий цикл записи и чтения во временной таблице k2_selftest.
 *  Запускается при развёртывании до переключения домена: если слой базы с настоящей YDB не работает, это видно сразу. */
const SELFTEST: TableDef = { name: 'k2_selftest', key: ['id'], cols: { id: 'text', n: 'int', s: 'text' }, indexes: { by_n: ['n'] } };
export async function selftest(ctx: Ctx) {
  const steps: string[] = [];
  const t0 = ctx.clock();
  const db = ctx.db;
  const check = (cond: boolean, what: string) => { if (!cond) throw new Error('Самопроверка: ' + what); steps.push(what); };
  await db.ensureSchema([SELFTEST]);
  await db.clearTable(SELFTEST);
  const big = 2 ** 40 + 7;
  await db.tx(async tx => {
    tx.upsert(SELFTEST, { id: 'a', n: 1, s: 'текст' });
    tx.upsert(SELFTEST, { id: 'b', n: big, s: null });
    tx.upsert(SELFTEST, { id: 'c', n: 3, s: 'x' });
  });
  check((await db.get(SELFTEST, { id: 'a' }))?.s === 'текст', 'запись и чтение строки');
  check((await db.get(SELFTEST, { id: 'b' }))?.n === big && (await db.get(SELFTEST, { id: 'b' }))?.s === null, 'большие числа и пустые значения');
  check((await db.getMany(SELFTEST, ['a', 'c', 'zz'])).length === 2, 'чтение нескольких строк по ключу');
  check((await db.select(SELFTEST, { index: 'by_n', where: [['n', '>=', 2]], order: [['n', 'desc']], limit: 1 }))[0]?.id === 'b', 'выборка по вторичному индексу с сортировкой');
  let guarded = false;
  await db.tx(async tx => {
    const a = await tx.get(SELFTEST, { id: 'a' });
    tx.upsert(SELFTEST, { id: 'a', n: Number(a!.n) + 1, s: a!.s });
    tx.delete(SELFTEST, { id: 'c' });
    try { await tx.get(SELFTEST, { id: 'a' }); } catch { guarded = true; }
  });
  check(guarded, 'защита от чтения после записи в транзакции');
  check((await db.get(SELFTEST, { id: 'a' }))?.n === 2 && !(await db.get(SELFTEST, { id: 'c' })), 'изменение и удаление в одной транзакции');
  let rolledBack = false;
  try { await db.tx(async tx => { tx.upsert(SELFTEST, { id: 'd', n: 4, s: 'x' }); throw new Error('стоп'); }); } catch { rolledBack = true; }
  check(rolledBack && !(await db.get(SELFTEST, { id: 'd' })), 'откат транзакции при ошибке');
  const results = await Promise.allSettled(Array.from({ length: 5 }, () => db.tx(async tx => {
    const a = await tx.get(SELFTEST, { id: 'a' });
    tx.upsert(SELFTEST, { id: 'a', n: Number(a!.n) + 1, s: a!.s });
  })));
  check(results.every(r => r.status === 'fulfilled') && (await db.get(SELFTEST, { id: 'a' }))?.n === 7, 'одновременные транзакции: конфликты повторяются, ничего не теряется');
  await db.clearTable(SELFTEST);
  return { ok: true, storage: db.kind, steps, ms: ctx.clock() - t0 };
}

/** Стереть учёт и начать с нуля: пластинки, журнал, чеки, ревизии, продажи по дням.
 *  Остаются сотрудники, ящики и их названия, справочник Discogs. Перед этим — резервная копия. */
export const WIPE_TABLES = [T.records, T.barcodes, T.movements, T.ops, T.stocktakes, T.scans, T.counts, T.daily, T.orders, T.reserves];
export async function wipe(ctx: Ctx, opts: { resetCodes?: boolean; storage?: Storage }) {
  const backup = opts.storage ? (await backupTo(ctx, opts.storage, 'before-wipe')).key : null;
  const before: Record<string, number> = {};
  for (const t of WIPE_TABLES) { before[t.name] = (await ctx.db.scanAll(t)).length; await ctx.db.clearTable(t); }
  const now = ctx.clock();
  await ctx.db.tx(async tx => {
    if (opts.resetCodes) for (const s of ['KN', 'SD']) tx.delete(T.meta, { k: 'series:' + s });
    tx.upsert(T.meta, { k: 'catalog_epoch', v: now, s: 'wipe-' + now });
  });
  const removed = Object.values(before).reduce((a, b) => a + b, 0);
  return {
    ok: true, backup, removed: before, resetCodes: !!opts.resetCodes,
    text: `База учёта очищена: удалено строк ${removed} (пластинок ${before[T.records.name]}, записей журнала ${before[T.movements.name]}).\n` +
      `Сотрудники, ящики и справочник Discogs сохранены. ${opts.resetCodes ? 'Номера кодов начнутся заново с KN000001 и SD000001.' : 'Номера новых кодов продолжатся с прежних — старые наклейки не совпадут с новыми.'}\n` +
      (backup ? `Копия перед очисткой: ${backup}` : 'Резервная копия не сделана: бакет не настроен.'),
  };
}

/** Привязать владельца к боту MAX: без кода — ссылка с новым кодом; с кодом — ждать «Начать» (или сообщение с кодом).
 *  Код знает только тот, кто запустил ./kanavka.sh max, поэтому заказы будут приходить только ему. */
async function maxLink(ctx: Ctx, code: string) {
  const max = ctx.max;
  if (!max?.enabled()) throw bad('Бот MAX не подключён: впишите MAX_BOT_TOKEN в kanavka.env и выполните ./kanavka.sh deploy');
  if (!code) {
    let me: { username: string; name: string };
    try { me = await max.me(); } catch (e) { throw bad('MAX: ' + maxErrorText(e)); }
    const c = String(100000 + randomInt(900000));
    const link = me.username ? `https://max.ru/${me.username}?start=${c}` : '';
    return { ok: true, code: c, link, bot: me.name || me.username, linked: false };
  }
  if (!/^\d{6}$/.test(code)) throw bad('Неверный код');
  let ups;
  try { ups = await max.updates(20); } catch (e) { throw bad('MAX: ' + maxErrorText(e)); }
  const u = findByCode(ups, code);
  if (!u) return { ok: true, linked: false };
  await ctx.db.tx(async tx => { tx.upsert(T.meta, { k: OWNER_KEY, v: ctx.clock(), s: JSON.stringify({ ...u, linked_at: new Date(ctx.clock()).toISOString() }) }); });
  const sent = await max.send('Готово! Новые заказы с сайта «Канавка» будут приходить сюда.', 'user:' + u.user_id);
  return { ok: true, linked: true, name: u.name, sent, chatOverride: !!ctx.cfg.maxChat };
}

export interface AdminEvent {
  url?: string;
  action: string; mode?: string; replace?: boolean; login?: string; name?: string; password?: string; key?: string; confirm?: string; resetCodes?: boolean; limit?: number; code?: string;
}

export async function runAdmin(ctx: Ctx, ev: AdminEvent, deps: { storage?: () => Storage; legacy?: () => Promise<Db> }) {
  switch (ev.action) {
    case 'setup': return setup(ctx);
    case 'selftest': return selftest(ctx);
    case 'status': {
      const users = await usersCount(ctx);
      const mo = await maxOwner(ctx.db);
      return { ok: true, version: ctx.cfg.version, storage: ctx.db.kind, users, discogs: ctx.discogs.enabled(), backupBucket: ctx.cfg.backupBucket || null, tz: ctx.cfg.tz, max: { bot: !!ctx.max?.enabled(), to: ctx.cfg.maxChat || (mo ? `${mo.name} (личные сообщения)` : null) },
        // уведомления на телефоны сотрудников: есть ли ключ и сколько телефонов подключено
        push: { key: !!ctx.push?.enabled(), devices: (await ctx.db.select(T.push)).length },
        // витрина: какие функции включены и сколько карточек в каталоге (весь каталог грузится в браузер покупателя)
        shop: await (async () => {
          const st = await getSettings(ctx);
          const n = (await shopCatalog(ctx)).records.length;
          return {
            records: n, features: FEATURE_KEYS.filter(k => st.on[k]).map(k => FEATURES[k]),
            mail: st.on.email ? (ctx.mail?.enabled() ? `включена, отправитель ${st.email_from}` : 'включена, но функция не получила токен для Postbox') : 'выключена',
            ...(n >= CATALOG_WARN ? { warning: `В каталоге сайта ${n} карточек: от ${CATALOG_WARN} сайт начинает открываться медленнее — пора переносить поиск на сервер.` } : {}),
          };
        })(),
      };
    }
    case 'owner': return ensureOwner(ctx, ev);
    case 'check': {
      const r = await checkData(ctx.db, ctx.cfg.tz);
      return { ...r, text: r.ok ? `Данные в порядке: пластинок ${r.counts.records}, записей журнала ${r.counts.movements}.` : `Найдено проблем: ${r.problems.length}\n` + r.problems.map(p => `[${p.kind}] ${p.message}`).join('\n') };
    }
    case 'migrate': {
      const mode = ev.mode === 'apply' ? 'apply' : 'dry-run';
      if (mode === 'apply') await setup(ctx);
      const src = deps.legacy ? await deps.legacy() : ctx.db;
      const r = await migrate(ctx, src, { mode, replace: !!ev.replace });
      return { ...r, text: migrateText(r) };
    }
    case 'shop-url': {
      // адрес витрины после деплоя: записывается, только если владелец ещё не указал свой (например, домен)
      // api — адрес шлюза витрины (из него подключается блок для Тильды) — обновляется при каждом развёртывании
      const s = await getSettings(ctx);
      if (!/^https:\/\/[a-z0-9.-]+$/i.test(String(ev.url || ''))) return { ok: true, url: s.url, changed: false };
      const next = { ...s, api: String(ev.url), url: s.url || String(ev.url) };
      if (next.api === s.api && next.url === s.url) return { ok: true, url: s.url, changed: false };
      await ctx.db.tx(async tx => { tx.upsert(T.meta, { k: 'shop', v: ctx.clock(), s: JSON.stringify(next) }); });
      resetShopCache();
      return { ok: true, url: next.url, api: next.api, changed: true };
    }
    case 'max-link': return maxLink(ctx, String(ev.code || ''));
    case 'popularity': return refreshPop(ctx, { limit: ev.limit ?? 200, budgetMs: 240_000 });
    case 'wipe': {
      if (ev.confirm !== 'СТЕРЕТЬ') throw bad('Очистка удалит все пластинки и журнал. Для подтверждения передайте confirm: "СТЕРЕТЬ"');
      return wipe(ctx, { resetCodes: !!ev.resetCodes, storage: deps.storage?.() });
    }
    case 'backup': {
      if (!deps.storage) throw bad('Резервные копии в облаке не настроены (нет BACKUP_BUCKET)');
      return backupTo(ctx, deps.storage(), 'manual');
    }
    case 'backups': {
      if (!deps.storage) throw bad('Резервные копии в облаке не настроены (нет BACKUP_BUCKET)');
      const list = await deps.storage().list(PREFIX);
      return { ok: true, backups: list.reverse() };
    }
    case 'restore': {
      if (!deps.storage) throw bad('Резервные копии в облаке не настроены (нет BACKUP_BUCKET)');
      if (ev.confirm !== 'ВОССТАНОВИТЬ') throw bad('Восстановление заменит все текущие данные. Для подтверждения передайте confirm: "ВОССТАНОВИТЬ"');
      return restoreFrom(ctx, deps.storage(), String(ev.key || ''));
    }
    default: throw bad('Неизвестная команда: ' + ev.action);
  }
}
