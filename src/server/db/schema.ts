// Схема данных версии 2. Таблицы с приставкой k2_ живут в той же базе YDB рядом со старыми
// (старые не трогаются: по ним делается перенос и при необходимости откат).
// Типы колонок только два: text (Utf8) и int (Int64). Списки и вложенные данные — JSON в text.
// Время — строка ISO 8601 (UTC) или миллисекунды в int, где по нему нужна выборка.

export type ColType = 'text' | 'int';
export interface TableDef {
  name: string;
  key: string[];
  cols: Record<string, ColType>;
  /** вторичные индексы: имя → колонки */
  indexes?: Record<string, string[]>;
}

const t = (name: string, key: string[], cols: Record<string, ColType>, indexes?: Record<string, string[]>): TableDef =>
  ({ name, key, cols, indexes });

export const T = {
  // Карточки пластинок. qty — остаток: меняется только вместе с записью в журнале (domain/stock.ts).
  records: t('k2_records', ['id'], {
    id: 'text', artist: 'text', album: 'text', year: 'int', genre: 'text', style: 'text', country: 'text',
    condition: 'text', price: 'int', box: 'text', notes: 'text', label: 'text', discogs_id: 'int',
    cover: 'text', thumb: 'text', barcodes: 'text', qty: 'int', last_mv: 'text', media: 'text', moved_to: 'text', cost: 'int', photos: 'text',
    archived: 'int', archived_at: 'text', archived_by: 'text',
    created_at: 'text', updated_at: 'text', updated_ms: 'int',
  }, { by_updated: ['updated_ms'] }),
  // Заводские штрихкоды → пластинки (code — только цифры без ведущих нулей)
  barcodes: t('k2_barcodes', ['code', 'record_id'], { code: 'text', record_id: 'text' }),
  // Журнал движений: только добавление. Отмена — встречная запись (cancels), а не удаление.
  movements: t('k2_movements', ['id'], {
    id: 'text', record_id: 'text', op_id: 'text', kind: 'text', delta: 'int', qty_after: 'int',
    price: 'int', source: 'text', return_of: 'text', cancels: 'text', stocktake_id: 'text', cost: 'int',
    user_login: 'text', user_name: 'text', note: 'text', created_at: 'text', legacy_id: 'int',
  }, { by_record: ['record_id'] }),
  // Операции: защита от повторной отправки (opId) и чеки (lines — строки, returns — возвраты по чеку)
  ops: t('k2_ops', ['id'], {
    id: 'text', kind: 'text', status: 'text', receipt: 'int', created_at: 'text', user_login: 'text', user_name: 'text',
    source: 'text', note: 'text', ref: 'text', lines: 'text', returns: 'text', request_hash: 'text', result: 'text',
  }),
  users: t('k2_users', ['login'], {
    login: 'text', name: 'text', pass_hash: 'text', role: 'text', disabled: 'int', created_at: 'text', updated_at: 'text',
  }),
  // Входы с телефонов: в базе хранится только хеш токена
  sessions: t('k2_sessions', ['id'], {
    id: 'text', login: 'text', name: 'text', role: 'text', created_at: 'text', expires_ms: 'int',
  }, { by_login: ['login'] }),
  login_attempts: t('k2_login_attempts', ['key'], { key: 'text', count: 'int', window_ms: 'int' }),
  stocktakes: t('k2_stocktakes', ['id'], {
    id: 'text', name: 'text', box: 'text', status: 'text', started_by: 'text', started_by_name: 'text',
    started_at: 'text', finished_at: 'text', scan_total: 'int', summary: 'text', legacy_id: 'int',
  }),
  scans: t('k2_scans', ['stocktake_id', 'id'], {
    stocktake_id: 'text', id: 'text', code: 'text', box: 'text', user_login: 'text', user_name: 'text', created_at: 'text',
  }),
  // Сколько раз отсканирован код в ревизии: скан — одна строка, а не перечитывание всех сканов
  // scans — JSON-список [номер скана, ящик] этого кода: последний скан и ящик известны без перечитывания всех сканов
  counts: t('k2_counts', ['stocktake_id', 'code'], {
    stocktake_id: 'text', code: 'text', count: 'int', scans: 'text',
  }),
  discogs: t('k2_discogs', ['id'], { id: 'int', data: 'text', fetched_at: 'text' }),
  // Популярность релизов Discogs для витрины (have + want сообщества): маленькие строки, витрина читает их без данных релизов
  // genres, styles — JSON-списки жанров и стилей релиза, как на Discogs (фильтр витрины)
  pop: t('k2_pop', ['id'], { id: 'int', n_have: 'int', n_want: 'int', fetched_ms: 'int', genres: 'text', styles: 'text' }),
  // Продажи по дням (для экрана «Ещё»): не перечитывать журнал за месяц
  daily: t('k2_daily', ['day'], { day: 'text', count: 'int', sum: 'int' }),
  // Ящики: номер (как в карточке пластинки) и название для людей; ящик может быть и пустым
  // kind — тип ящика: melodiya, foreign, appraisal (Оценка: на сайт не попадает); пусто — по содержимому
  boxes: t('k2_boxes', ['code'], { code: 'text', name: 'text', kind: 'text', created_at: 'text', updated_at: 'text' }),
  // Фрагменты iTunes для витрины (по релизу Discogs или по карточке): один раз нашли — больше в iTunes не ходим
  previews: t('k2_previews', ['key'], { key: 'text', data: 'text', fetched_ms: 'int' }),
  // Заказы с сайта. id — случайный ключ (знает только покупатель: страница заказа), number — номер для людей.
  // Остальное (покупатель, доставка, строки) — JSON в data.
  orders: t('k2_orders', ['id'], {
    id: 'text', number: 'int', status: 'text', created_at: 'text', created_ms: 'int', updated_at: 'text', hold_ms: 'int', data: 'text',
  }, { by_created: ['created_ms'] }),
  // Бронь пластинок под заказы: по строке на пластинку, holds — JSON [{order, qty, until}]. Истёкшая бронь не считается.
  // (имена колонок — не служебные слова YQL: list, value, key… в запросах не пройдут)
  reserves: t('k2_reserves', ['record_id'], { record_id: 'text', holds: 'text', updated_ms: 'int' }),
  // Подарочные сертификаты: код, номинал, остаток, срок; data — JSON {order, by, log: [{at, op, used, by}]}
  certs: t('k2_certs', ['code'], { code: 'text', nominal: 'int', balance: 'int', created_at: 'text', created_ms: 'int', expires_ms: 'int', data: 'text' }),
  // Телефоны сотрудников для уведомлений (веб-пуш): id — хеш адреса подписки; events — JSON-список событий
  push: t('k2_push', ['id'], { id: 'text', login: 'text', endpoint: 'text', p256dh: 'text', auth: 'text', events: 'text', device: 'text', created_at: 'text', ok_at: 'text' }),
  meta: t('k2_meta', ['k'], { k: 'text', v: 'int', s: 'text' }),
  migrations: t('k2_migrations', ['id'], { id: 'text', applied_at: 'text', info: 'text' }),
} as const;

/** Колонки, добавленные в уже существующие таблицы: при развёртывании дописываются в YDB (ALTER TABLE). */
// cost — цена закупки (карточка) и её снимок в продаже (движение): прибыль в отчётах считается по закупке на момент продажи
export const ADDED_COLUMNS: Record<string, string[]> = { k2_records: ['media', 'moved_to', 'cost', 'photos'], k2_pop: ['genres', 'styles'], k2_movements: ['cost'], k2_boxes: ['kind'] };

export type TableName = keyof typeof T;
export const ALL_TABLES: TableDef[] = Object.values(T);
export const SCHEMA_VERSION = 1;
