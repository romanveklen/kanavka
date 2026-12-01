// Запуск на своём компьютере: node dist/local/server.js (по умолчанию база SQLite в папке data).
// Переменные: PORT, DATA_DIR, ADMIN_LOGIN/ADMIN_PASSWORD/ADMIN_NAME (первый владелец), DISCOGS_TOKEN, TZ_NAME,
// YDB_CONNECTION_STRING + YDB_ACCESS_TOKEN (или YDB_ANONYMOUS=1 для локальной YDB в Docker).
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { createApp } from '../server/http/app.js';
import { createShopApp } from '../server/http/shop.js';
import { staticFiles } from '../server/http/static.js';
import { skladRoute } from '../server/http/sklad.js';
import { lazyCtx, makeCtx, makeLog } from '../server/boot.js';
import type { Storage } from '../server/domain/backup.js';
import { setup } from '../server/admin.js';
import { ensureOwner, usersCount } from '../server/domain/users.js';

const env = process.env;
const log = makeLog(false);
const here = path.dirname(new URL(import.meta.url).pathname);
const publicDir = env.PUBLIC_DIR || [path.join(here, '..', 'function', 'public'), path.join(process.cwd(), 'dist', 'function', 'public')].find(d => fs.existsSync(d)) || '';

const getCtx = lazyCtx(async () => {
  // на своём компьютере фото пластинок лежат в папке data/files (в облаке — в бакете Object Storage)
  const filesDir = path.join(env.DATA_DIR || path.join(process.cwd(), 'data'), 'files');
  const file = (key: string) => { const f = path.join(filesDir, key); if (!f.startsWith(filesDir + path.sep)) throw new Error('Неверное имя файла'); return f; };
  const storage: Storage = {
    async put(key, body) { fs.mkdirSync(path.dirname(file(key)), { recursive: true }); fs.writeFileSync(file(key), body); },
    async get(key) { return new Uint8Array(fs.readFileSync(file(key))); },
    async list() { return []; },
    async del(key) { fs.rmSync(file(key), { force: true }); },
  };
  const ctx = await makeCtx({ env: { COOKIE_SECURE: '0', ...env }, log, storage: () => storage });
  await setup(ctx);
  if (env.ADMIN_PASSWORD && (await usersCount(ctx)) === 0) {
    await ensureOwner(ctx, { login: env.ADMIN_LOGIN || 'admin', name: env.ADMIN_NAME || 'Владелец', password: env.ADMIN_PASSWORD });
    log('Создан первый владелец: ' + (env.ADMIN_LOGIN || 'admin'));
  }
  log(`Готово: база ${ctx.db.kind}, Discogs ${ctx.discogs.enabled() ? 'подключён' : 'без токена'}`);
  return ctx;
}, Number(env.RETRY_PAUSE_MS) || 3000);

const app = createApp({ ctx: getCtx, files: publicDir ? staticFiles(publicDir) : undefined });
// витрина для покупателей — на отдельном порту (в облаке — отдельный адрес): SHOP_PORT=3001
const shopDir = publicDir ? path.join(publicDir, '..', 'shop') : '';
const shop = createShopApp({ ctx: getCtx, files: shopDir && fs.existsSync(shopDir) ? staticFiles(shopDir) : undefined, dir: shopDir });

const handler = (site: 'app' | 'shop') => async (req: http.IncomingMessage, res: http.ServerResponse) => {
  try {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) v.forEach(x => headers.append(k, x)); else if (v != null) headers.set(k, String(v));
    }
    // как в облаке: /sklad/… на адресе витрины — приложение склада
    let to = site, p = req.url || '/';
    const sk = site === 'shop' ? skladRoute(p) : null;
    if (sk && 'redirect' in sk) { res.writeHead(308, { Location: sk.redirect }); res.end(); return; }
    if (sk) { to = 'app'; p = sk.path; }
    const url = `http://${req.headers.host || 'localhost'}${p}`;
    const request = new Request(url, { method: req.method, headers, body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body });
    const r = to === 'shop' ? await shop.fetch(request, { ip: req.socket.remoteAddress || '' }) : await app.fetch(request, { ip: req.socket.remoteAddress || '' });
    const out: Record<string, string | string[]> = {};
    r.headers.forEach((v, k) => { if (k !== 'set-cookie') out[k] = v; });
    const cookies = r.headers.getSetCookie();
    if (cookies.length) out['set-cookie'] = cookies;
    res.writeHead(r.status, out);
    res.end(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    log('Ошибка: ' + String((e as Error)?.stack || e));
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Ошибка сервера' }));
  }
};
const server = http.createServer(handler('app'));
if (env.SHOP_PORT) http.createServer(handler('shop')).listen(Number(env.SHOP_PORT), () => log(`Витрина: порт ${env.SHOP_PORT}`));

const PORT = Number(env.PORT) || 3000;
server.listen(PORT, () => {
  log(`Канавка 2: слушаю порт ${PORT}, база ${env.YDB_CONNECTION_STRING ? 'YDB' : 'SQLite'}${publicDir ? '' : ' (без файлов приложения: соберите npm run build)'}`);
  getCtx().catch(e => log('Ошибка запуска: ' + String((e as Error)?.message || e)));
});

const stop = async () => {
  server.close();
  try { const ctx = await Promise.race([getCtx(), new Promise<null>(r => setTimeout(() => r(null), 500))]); await ctx?.db.close(); } catch { /* ignore */ }
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
