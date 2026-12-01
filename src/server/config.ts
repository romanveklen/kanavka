// Настройки из переменных окружения. Секреты (токен Discogs) приходят только отсюда, в коде и архиве их нет.
import { DEFAULT_TZ, isValidTz } from '../shared/time.js';

export interface Config {
  tz: string;
  discogsToken: string;
  discogsApi: string;
  /** Secure для cookie: в облаке всегда https; на своём компьютере по http — COOKIE_SECURE=0 */
  cookieSecure: boolean;
  /** бакет Object Storage для резервных копий */
  backupBucket: string;
  backupKeep: number;
  storageApi: string;
  version: string;
  /** iTunes Search API (фрагменты для витрины); в тестах — подставной сервер */
  itunesApi: string;
  itunesCountries: string[];
  /** MAX: бот присылает заказы с сайта в чат магазина */
  maxApi: string;
  maxToken: string;
  maxChat: string;
  /** сертификат Минцифры (PEM) для запросов к MAX; в функции — ru-ca.pem рядом с кодом */
  maxCaFile: string;
  /** Yandex Cloud Postbox — письма покупателю (авторизация IAM-токеном функции) */
  mailApi: string;
  /** адрес склада для ссылок в сообщениях о заказах */
  appUrl: string;
  /** оплата заказов: none — без оплаты на сайте, заказ — бронь до самовывоза; fake — тестовый QR без списания денег */
  payMode: 'none' | 'fake';
  /** сайты, с которых можно встраивать витрину и оформлять заказы (CORS) */
  shopOrigins: string[];
  /** уведомления сотрудникам: закрытый ключ сервера (VAPID, создаёт ./kanavka.sh deploy) */
  vapidKey: string;
  /** только для проверок: принимать подписки на любой адрес (подставная служба уведомлений) */
  pushAnyHost: boolean;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const tz = env.TZ_NAME && isValidTz(env.TZ_NAME) ? env.TZ_NAME : DEFAULT_TZ;
  return {
    tz,
    discogsToken: (env.DISCOGS_TOKEN || '').trim(),
    discogsApi: (env.DISCOGS_API || 'https://api.discogs.com').replace(/\/+$/, ''),
    cookieSecure: env.COOKIE_SECURE !== '0',
    backupBucket: (env.BACKUP_BUCKET || '').trim(),
    backupKeep: Math.max(3, Number(env.BACKUP_KEEP) || 30),
    storageApi: (env.STORAGE_API || 'https://storage.yandexcloud.net').replace(/\/+$/, ''),
    version: env.APP_VERSION || '2.0.0',
    itunesApi: (env.ITUNES_API || 'https://itunes.apple.com').replace(/\/+$/, ''),
    maxApi: (env.MAX_API || 'https://platform-api2.max.ru').replace(/\/+$/, ''),
    maxToken: (env.MAX_BOT_TOKEN || '').trim(),
    maxChat: (env.MAX_CHAT_ID || '').trim(),
    maxCaFile: (env.MAX_CA_FILE || '').trim(),
    mailApi: (env.MAIL_API || 'https://postbox.cloud.yandex.net').replace(/\/+$/, ''),
    appUrl: (env.APP_URL || '').trim().replace(/\/+$/, ''),
    payMode: env.PAY_MODE === 'fake' ? 'fake' : 'none',
    shopOrigins: (env.SHOP_ORIGINS || 'https://kanavka.store,https://www.kanavka.store').split(/[,;]/).map(s => s.trim().replace(/\/+$/, '')).filter(s => /^https?:\/\/[^\s/]+$/.test(s)),
    vapidKey: (env.VAPID_KEY || '').trim(),
    pushAnyHost: env.PUSH_ANY_HOST === '1',
    itunesCountries: (env.ITUNES_COUNTRIES || 'RU,US').split(',').map(s => s.trim().toUpperCase()).filter(s => /^[A-Z]{2}$/.test(s)),
  };
}
