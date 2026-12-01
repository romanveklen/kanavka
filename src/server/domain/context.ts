// Что нужно бизнес-логике: база, настройки, часы (в тестах — подставные), Discogs, журнал.
import type { Db } from '../db/db.js';
import type { Config } from '../config.js';
import type { Role } from '../../shared/codes.js';
import type { DiscogsClient } from './discogs.js';
import type { ItunesClient } from './itunes.js';
import type { MaxClient } from './max.js';
import type { MailClient } from './mail.js';
import type { Storage } from './backup.js';
import type { PushClient } from './webpush.js';

export interface User { login: string; name: string; role: Role }

export interface Ctx {
  db: Db;
  cfg: Config;
  clock: () => number;
  discogs: DiscogsClient;
  /** фрагменты треков для витрины */
  itunes?: ItunesClient;
  /** сообщения о заказах в MAX */
  max?: MaxClient;
  /** письма покупателю (Yandex Cloud Postbox) */
  mail?: MailClient;
  /** Object Storage: свои фото пластинок (и резервные копии) */
  storage?: () => Storage;
  /** уведомления сотрудникам на телефон (веб-пуш) */
  push?: PushClient;
  log: (msg: string, extra?: unknown) => void;
}

export const iso = (ms: number) => new Date(ms).toISOString();
