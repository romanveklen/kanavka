// Облачная функция: собранный файл dist/function/index.js вызывается так же, как его вызывает Yandex Cloud Functions —
// событием API Gateway (payload 0.1), событием таймера и служебной командой. База — SQLite во временной папке,
// Object Storage — подставной.
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import zlib from 'node:zlib';
import path from 'node:path';
import { ROOT, tmpDir, hasCyr } from './helpers.js';
import { startS3 } from './mock-s3.js';
import { toRequest, toResult } from '../src/server/function.js';

const require = createRequire(import.meta.url);
const TOKEN = 'iam-token-for-tests';
let fn: { handler: (ev: any, ctx: any) => Promise<any> };
let s3: Awaited<ReturnType<typeof startS3>>;
const context = { token: { access_token: TOKEN, expires_in: 3600, token_type: 'Bearer' }, getRemainingTimeInMillis: () => 60000 };
const saved = { ...process.env };

beforeAll(async () => {
  s3 = await startS3(TOKEN);
  Object.assign(process.env, { DATA_DIR: tmpDir(), BACKUP_BUCKET: 'kanavka-backup', STORAGE_API: s3.url, BACKUP_KEEP: '3' });
  delete process.env.YDB_CONNECTION_STRING;
  fn = require(path.join(ROOT, 'dist/function/index.js'));
});
afterAll(async () => { process.env = saved; await s3.close(); });

function httpEvent(method: string, url: string, { body, headers = {}, ip = '198.51.100.10', base64 = false }: { body?: string | Buffer; headers?: Record<string, string>; ip?: string; base64?: boolean } = {}) {
  const [p, qs] = url.split('?');
  const q = Object.fromEntries(new URLSearchParams(qs || ''));
  const h: Record<string, string> = { host: 'sklad.kanavka.store', 'accept-encoding': 'gzip, deflate, br', ...headers };
  return {
    httpMethod: method, url: p, path: '/{proxy+}', headers: h, multiValueHeaders: Object.fromEntries(Object.entries(h).map(([k, v]) => [k, [v]])),
    queryStringParameters: q, multiValueQueryStringParameters: Object.fromEntries(Object.entries(q).map(([k, v]) => [k, [v]])),
    requestContext: { identity: { sourceIp: ip, userAgent: 'test' }, httpMethod: method, requestId: 'r1' },
    body: body == null ? '' : Buffer.isBuffer(body) ? body.toString('base64') : base64 ? Buffer.from(body).toString('base64') : body,
    isBase64Encoded: Buffer.isBuffer(body) || base64, pathParams: { proxy: p.slice(1) }, params: {},
  };
}
const bodyOf = (r: any) => {
  let b = r.isBase64Encoded ? Buffer.from(r.body, 'base64') : Buffer.from(r.body, 'utf8');
  if (r.headers['content-encoding'] === 'gzip') b = zlib.gunzipSync(b);
  return b;
};
const json = (r: any) => JSON.parse(bodyOf(r).toString('utf8'));
let cookie = '';
const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
  const r = await fn.handler(httpEvent(method, url, { body: body === undefined ? undefined : JSON.stringify(body), headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers } }), context);
  const sc = r.multiValueHeaders?.['Set-Cookie'] || [];
  for (const c of sc) { const m = /^kanavka2_sid=([^;]*)/.exec(c); if (m) cookie = `kanavka2_sid=${m[1]}`; }
  return r;
};

describe('F: облачная функция', () => {
  test('F-01 до первой настройки: файлы приложения отдаются, API отвечает понятным 503', async () => {
    const idx = await call('GET', '/');
    expect(idx.statusCode).toBe(200);
    expect(bodyOf(idx).toString()).toMatch(/<title>Канавка/);
    expect(idx.headers['content-security-policy']).toMatch(/default-src 'self'/);
    const h = await call('GET', '/healthz');
    expect(h.statusCode).toBe(503);
    expect(json(h).error).toMatch(/Таблицы базы не созданы/);
  });
  test('F-02 служебные команды: настройка, владелец, состояние', async () => {
    const s = await fn.handler({ action: 'setup' }, context);
    expect(s.ok).toBe(true); expect(s.tables).toContain('k2_records');
    const bad = await fn.handler({ action: 'owner', login: 'roman', password: '123' }, context);
    expect(bad.ok).toBe(false); expect(bad.status).toBe(400); expect(hasCyr(bad.error)).toBe(true);
    const o = await fn.handler({ action: 'owner', login: 'Roman', name: 'Роман', password: 'secret123' }, context);
    expect(o).toMatchObject({ ok: true, login: 'roman', created: true });
    const st = await fn.handler({ action: 'status' }, context);
    expect(st).toMatchObject({ ok: true, storage: 'sqlite', users: 1, backupBucket: 'kanavka-backup' });
    expect((await fn.handler({ action: 'nope' }, context)).status).toBe(400);
    expect((await call('GET', '/healthz')).statusCode).toBe(200);
  });
  test('F-03 HTTP через API Gateway: вход, cookie, продажа, gzip, адрес клиента от шлюза', async () => {
    const login = await call('POST', '/api/login', { login: 'roman', password: 'secret123' });
    expect(login.statusCode).toBe(200);
    expect(login.multiValueHeaders['Set-Cookie'][0]).toMatch(/HttpOnly; Secure; SameSite=Lax|Secure/);
    const rec = json(await call('POST', '/api/records', { artist: 'Функция', album: 'Тест', price: 500, qty: 3, condition: 'VG/VG' }));
    expect(rec.id).toBe('KN000001');
    const sale = await call('POST', `/api/records/${rec.id}/move`, { kind: 'sale' }, { 'idempotency-key': 'f3-sale-0001' });
    expect(json(sale).qty).toBe(2);
    const again = await call('POST', `/api/records/${rec.id}/move`, { kind: 'sale' }, { 'idempotency-key': 'f3-sale-0001' });
    expect(json(again).qty, 'повтор того же запроса — та же продажа').toBe(2);
    const cat = await call('GET', '/api/catalog?since=0');
    expect(cat.statusCode).toBe(200);
    const list = json(await call('GET', '/api/records', undefined, { 'accept-encoding': '' }));
    expect(list.total).toBe(1);
    const big = await call('GET', '/'); // index.html > 1 КБ → сжимается
    expect(big.headers['content-encoding']).toBe('gzip');
    expect(big.isBase64Encoded).toBe(true);
    // шлюз может прислать путь вместе с параметрами и только одиночные заголовки
    const qs = await fn.handler({ ...httpEvent('GET', '/api/records'), url: '/api/records?q=Функция&stock=all', headers: { host: 'x', cookie }, multiValueHeaders: undefined }, context);
    expect(json(qs).total).toBe(1);
  });
  test('F-04 загрузка файла (base64 от шлюза) и выгрузка Excel (двоичный ответ)', async () => {
    const x = await call('GET', '/api/export.xlsx');
    expect(x.statusCode).toBe(200);
    expect(x.isBase64Encoded).toBe(true);
    expect(bodyOf(x).subarray(0, 2).toString()).toBe('PK');
    const form = new FormData();
    form.append('file', new Blob([bodyOf(x)]), 'kanavka.xlsx');
    const req = new Request('http://x/', { method: 'POST', body: form });
    const raw = Buffer.from(await req.arrayBuffer());
    const r = await fn.handler(httpEvent('POST', '/api/import/preview', { body: raw, headers: { cookie, 'content-type': req.headers.get('content-type')! } }), context);
    expect(r.statusCode).toBe(200);
    expect(json(r).total).toBe(1);
  });
  test('F-05 таймер: ежедневная копия в Object Storage, старые удаляются, хранится BACKUP_KEEP', async () => {
    const timer = { messages: [{ event_metadata: { event_type: 'yandex.cloud.events.serverless.triggers.TimerMessage', created_at: new Date().toISOString() }, details: { trigger_id: 't1', payload: 'backup' } }] };
    for (let i = 0; i < 4; i++) {
      const r = await fn.handler(timer, context);
      expect(r.ok).toBe(true);
      if (i === 0) {
        const keys = [...s3.objects.keys()];
        expect(keys.length).toBe(1);
        expect(keys[0]).toMatch(/^backups\/kanavka-\d{8}-\d{6}-daily\.json\.gz$/);
        const dump = JSON.parse(zlib.gunzipSync(s3.objects.get(keys[0])!.body).toString());
        expect(dump.format).toBe('kanavka-backup');
        expect(dump.counts.k2_records).toBe(1);
        expect(dump.tables.k2_sessions, 'входы в копию не попадают').toBeUndefined();
      }
      await new Promise(res => setTimeout(res, 1100));
    }
    expect(s3.objects.size, 'хранится не больше BACKUP_KEEP=3').toBe(3);
    expect(s3.hits.every(h => !h.includes(TOKEN))).toBe(true);
  }, 30000);
  test('F-06 команды backup / backups / restore: восстановление с подтверждением и проверкой сумм', async () => {
    const b = await fn.handler({ action: 'backup' }, context);
    expect(b.key).toMatch(/manual\.json\.gz$/);
    const list = await fn.handler({ action: 'backups' }, context);
    expect(list.backups.some((x: any) => x.key === b.key)).toBe(true);
    await call('POST', '/api/records', { artist: 'После копии', qty: 1, album: 'A', price: 100, condition: 'VG/VG' });
    const no = await fn.handler({ action: 'restore', key: b.key }, context);
    expect(no.ok).toBe(false); expect(no.error).toMatch(/ВОССТАНОВИТЬ/);
    const r = await fn.handler({ action: 'restore', key: b.key, confirm: 'ВОССТАНОВИТЬ' }, context);
    expect(r.ok).toBe(true); expect(r.safety).toMatch(/before-restore/);
    cookie = '';
    expect((await call('GET', '/api/me')).statusCode, 'после восстановления все входят заново').toBe(401);
    await call('POST', '/api/login', { login: 'roman', password: 'secret123' });
    const recs = json(await call('GET', '/api/records?stock=all'));
    expect(recs.items.map((x: any) => x.artist)).toEqual(['Функция']);
    const chk = await fn.handler({ action: 'check' }, context);
    expect(chk.ok, chk.text).toBe(true);
  });
  test('F-07 перенос без старых таблиц — понятная ошибка; неизвестный вызов — 400', async () => {
    const m = await fn.handler({ action: 'migrate', mode: 'dry-run' }, context);
    expect(m.ok).toBe(false); expect(m.error).toMatch(/Не нашёл данных версии 1/);
    expect((await fn.handler({}, context)).statusCode).toBe(400);
  });
  test('F-10 шлюз витрины (context site: shop): каталог для покупателей; служебные адреса и вход — нет', async () => {
    const shopEv = (method: string, url: string, body?: unknown) => {
      const ev: any = httpEvent(method, url, { body: body === undefined ? undefined : JSON.stringify(body), headers: body ? { 'content-type': 'application/json' } : {} });
      ev.headers.host = 'd5d-shop.apigw.yandexcloud.net'; ev.multiValueHeaders.host = ['d5d-shop.apigw.yandexcloud.net'];
      ev.requestContext.apiGateway = { operationContext: { site: 'shop' } };
      return ev;
    };
    const cat = await fn.handler(shopEv('GET', '/api/shop/catalog'), context);
    expect(cat.statusCode).toBe(200);
    expect(Array.isArray(json(cat).records)).toBe(true);
    expect((await fn.handler(shopEv('POST', '/api/login', { login: 'roman', password: 'secret123' }), context)).statusCode).toBe(404);
    expect((await fn.handler(shopEv('GET', '/api/me'), context)).statusCode).toBe(404);
    const page = await fn.handler(shopEv('GET', '/'), context);
    expect(page.statusCode).toBe(200);
    expect(bodyOf(page).toString('utf8')).toMatch(/<title>Виниловые пластинки в Томске — купить в магазине «Канавка»/);
    // тот же адрес без пометки витрины — это склад: каталог только после входа
    expect((await fn.handler(httpEvent('GET', '/api/shop/catalog'), context)).statusCode).toBe(401);
  });

  test('F-11 склад на домене витрины: kanavka.store/sklad/ — приложение, вход, данные; файлы по относительным адресам', async () => {
    const H = 'kanavka.store';
    const shopEv = (method: string, url: string, body?: unknown, extra: Record<string, string> = {}) => {
      const ev: any = httpEvent(method, url, { body: body === undefined ? undefined : JSON.stringify(body), headers: { host: H, ...(body ? { 'content-type': 'application/json' } : {}), ...extra } });
      ev.requestContext.apiGateway = { operationContext: { site: 'shop' } };
      return ev;
    };
    // без косой черты — переадресация (иначе относительные адреса уйдут в корень витрины)
    const rd = await fn.handler(shopEv('GET', '/sklad'), context);
    expect(rd.statusCode).toBe(308);
    expect(rd.headers.location).toBe('/sklad/');
    expect((await fn.handler({ ...shopEv('GET', '/sklad'), url: '/sklad?x=1' }, context)).headers.location).toBe('/sklad/?x=1');
    // страница склада, а не витрины
    const page = await fn.handler(shopEv('GET', '/sklad/'), context);
    expect(page.statusCode).toBe(200);
    const html = bodyOf(page).toString('utf8');
    expect(html).toMatch(/<title>Канавка/);
    expect(html).not.toMatch(/Виниловые пластинки в Томске/);
    expect(page.headers['x-frame-options']).toBe('DENY');
    // в приложении нет адресов от корня сайта — иначе на kanavka.store/sklad/ они попадут в витрину
    expect(html).not.toMatch(/(href|src)="\//);
    const assets = html.match(/assets\/[^"]+/g) || [];
    expect(assets.length).toBeGreaterThan(1);
    for (const a of assets) expect((await fn.handler(shopEv('GET', '/sklad/' + a), context)).statusCode, a).toBe(200);
    for (const f of ['sw.js', 'manifest.webmanifest', 'icon-192.png']) expect((await fn.handler(shopEv('GET', '/sklad/' + f), context)).statusCode, f).toBe(200);
    const sw = bodyOf(await fn.handler(shopEv('GET', '/sklad/sw.js'), context)).toString('utf8');
    expect(sw).not.toMatch(/"\/assets\//);
    // API склада: без входа — 401, вход и данные — через /sklad/api
    expect((await fn.handler(shopEv('GET', '/sklad/api/me'), context)).statusCode).toBe(401);
    const login = await fn.handler(shopEv('POST', '/sklad/api/login', { login: 'roman', password: 'secret123' }, { origin: 'https://' + H }), context);
    expect(login.statusCode).toBe(200);
    const ck = String(login.multiValueHeaders['Set-Cookie'][0]).split(';')[0];
    const me = await fn.handler(shopEv('GET', '/sklad/api/me', undefined, { cookie: ck }), context);
    expect(json(me).login).toBe('roman');
    const recs = await fn.handler({ ...shopEv('GET', '/sklad/api/records', undefined, { cookie: ck }), url: '/sklad/api/records?stock=all' }, context);
    expect(json(recs).total).toBeGreaterThan(0);
    // запрос с чужого сайта отклоняется и тут
    expect((await fn.handler(shopEv('POST', '/sklad/api/logout', {}, { cookie: ck, origin: 'https://evil.example' }), context)).statusCode).toBe(403);
    // витрина рядом работает как раньше, склад через её /api — нет
    expect((await fn.handler(shopEv('GET', '/api/shop/catalog'), context)).statusCode).toBe(200);
    expect((await fn.handler(shopEv('GET', '/api/me', undefined, { cookie: ck }), context)).statusCode).toBe(404);
    expect((await fn.handler(shopEv('GET', '/skladx'), context)).statusCode, 'похожий адрес — витрине').not.toBe(308);
    expect(bodyOf(await fn.handler(shopEv('GET', '/robots.txt'), context)).toString()).toMatch(/Disallow: \/sklad\//);
  });

  test('F-08 нет прав на бакет — понятная ошибка копирования', async () => {
    const r = await fn.handler({ action: 'backup' }, { token: { access_token: 'wrong-token' } });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/storage\.editor/);
    expect((await fn.handler({ action: 'backups' }, context)).ok).toBe(true);
  });
});

describe('F: преобразование событий шлюза (исходный код)', () => {
  test('F-09 событие → Request: путь, параметры, заголовки, тело base64; ответ → JSON для шлюза', async () => {
    const ev = httpEvent('POST', '/api/x?a=1', { body: 'привет', base64: true, headers: { 'content-type': 'text/plain' } });
    ev.multiValueQueryStringParameters = { a: ['1', '2'] };
    ev.url = '/api/x';
    const req = toRequest(ev as any);
    expect(new URL(req.url).pathname).toBe('/api/x');
    expect(new URL(req.url).searchParams.getAll('a')).toEqual(['1', '2']);
    expect(await req.text()).toBe('привет');
    const withQs = toRequest({ httpMethod: 'GET', url: '/a?b=2', headers: { host: 'h' } });
    expect(withQs.url).toBe('https://h/a?b=2');
    const res = new Response('{"ok":true}', { headers: { 'content-type': 'application/json', 'set-cookie': 'a=1' } });
    const out = await toResult(res, '');
    expect(out).toMatchObject({ statusCode: 200, body: '{"ok":true}', isBase64Encoded: false, multiValueHeaders: { 'Set-Cookie': ['a=1'] } });
    const bin = await toResult(new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } }), 'gzip');
    expect(bin.isBase64Encoded).toBe(true); expect(Buffer.from(bin.body, 'base64')).toEqual(Buffer.from([1, 2, 3]));
  });
});
