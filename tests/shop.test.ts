// Витрина для покупателей: публичный каталог без служебных полей, отдельный от склада доступ, фрагменты iTunes.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeEnv, addUser, Client, newRecord, ROOT, sleep, type Env } from './helpers.js';
import { startMock } from './mock-discogs.js';
import { startItunesMock } from './mock-itunes.js';
import { createShopApp } from '../src/server/http/shop.js';
import { staticFiles } from '../src/server/http/static.js';
import { resetShopCache } from '../src/server/domain/shop.js';
import { matchTracks, similar } from '../src/server/domain/itunes.js';
import { runAdmin } from '../src/server/admin.js';

let env: Env, c: Client, shop: ReturnType<typeof createShopApp>;
let dmock: Awaited<ReturnType<typeof startMock>>, imock: Awaited<ReturnType<typeof startItunesMock>>;
const SHOP_DIR = path.join(ROOT, 'dist/function/shop');
const get = async (p: string) => { const r = await shop.fetch(new Request('https://shop.example' + p)); return { status: r.status, headers: r.headers, text: await r.text() }; };
const getJson = async (p: string) => { const r = await get(p); return { ...r, data: JSON.parse(r.text) }; };

beforeAll(async () => {
  dmock = await startMock(); imock = await startItunesMock();
  env = await makeEnv({ db: 'memory', discogs: { api: dmock.url, token: 'shop-test-token', spacingMs: 0 }, itunes: { api: imock.url } });
  await addUser(env, 'roman', { role: 'owner' });
  await addUser(env, 'masha', { role: 'seller' });
  c = new Client(env); await c.login('roman');
  shop = createShopApp({ ctx: async () => env.ctx, files: staticFiles(SHOP_DIR), dir: SHOP_DIR, version: 'test' });
});
afterAll(async () => { await env.close(); await dmock.close(); await imock.close(); });
beforeEach(() => resetShopCache());

describe('Витрина', () => {
  test('SH-01 каталог: только в наличии и с ценой, без заметок, ящика и архива', async () => {
    const a = await newRecord(c, { artist: 'Есть', notes: 'секретная заметка', box: 'Склад 1', qty: 2 });
    const z = await newRecord(c, { artist: 'Нет в наличии', qty: 0 });
    const np = await newRecord(c, { artist: 'Без цены', qty: 1 });
    await c.patch('/api/records/' + np.id, { price: '' });
    const ar = await newRecord(c, { artist: 'Архив', qty: 0 });
    await c.post(`/api/records/${ar.id}/archive`, { archived: true });
    const r = await getJson('/api/shop/catalog');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toMatch(/public, max-age=60/);
    const ids = r.data.records.map((x: any) => x.id);
    expect(ids).toContain(a.id);
    for (const id of [z.id, np.id, ar.id]) expect(ids).not.toContain(id);
    const rec = r.data.records.find((x: any) => x.id === a.id);
    expect(rec).toMatchObject({ artist: 'Есть', qty: 2, price: 1000, condition: 'VG/VG' });
    expect(JSON.stringify(r.data)).not.toMatch(/секретная|Склад 1|notes|box|barcodes|discogs_id/);
  });

  test('SH-02 через адрес витрины нельзя войти и нельзя вызвать служебные адреса склада', async () => {
    for (const p of ['/api/me', '/api/records', '/api/users', '/api/shop-settings', '/api/export.xlsx']) expect((await get(p)).status, p).toBe(404);
    const login = await shop.fetch(new Request('https://shop.example/api/login', { method: 'POST', body: JSON.stringify({ login: 'roman', password: 'secret123' }), headers: { 'content-type': 'application/json' } }));
    expect(login.status).toBe(404);
    expect(login.headers.get('set-cookie')).toBeNull();
    const page = await get('/');
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toMatch(/media-src 'self' https:/);
    expect(page.text).toMatch(/<title>Виниловые пластинки в Томске — купить в магазине «Канавка»<\/title>/);
  });

  test('SH-03 контакты витрины: меняет только владелец, проверка ника и номера; видны в каталоге', async () => {
    const m = new Client(env); await m.login('masha');
    expect((await m.post('/api/shop-settings', { telegram: 'x' })).status).toBe(403);
    expect((await c.post('/api/shop-settings', { telegram: 'bad nick!' })).status).toBe(400);
    expect((await c.post('/api/shop-settings', { whatsapp: '123' })).status).toBe(400);
    const s = await c.post('/api/shop-settings', { telegram: '@kanavka_store', whatsapp: '+7 (900) 123-45-67', phone: '+7 900 123-45-67', address: 'Томск, пр. Ленина, 1', hours: '12–20', url: 'https://kanavka.store/' });
    expect(s.status).toBe(200);
    expect(s.data.settings).toMatchObject({ telegram: 'kanavka_store', whatsapp: '79001234567', url: 'https://kanavka.store' });
    expect((await getJson('/api/shop/catalog')).data.settings.telegram).toBe('kanavka_store');
    // адрес из деплоя не перетирает указанный владельцем, а адрес шлюза (для блока Тильды) обновляет
    expect(await runAdmin(env.ctx, { action: 'shop-url', url: 'https://d5d.apigw.yandexcloud.net' }, {})).toMatchObject({ changed: true, url: 'https://kanavka.store', api: 'https://d5d.apigw.yandexcloud.net' });
    expect(await runAdmin(env.ctx, { action: 'shop-url', url: 'https://d5d.apigw.yandexcloud.net' }, {})).toMatchObject({ changed: false });
    expect((await c.get('/api/shop-settings')).data.api).toBe('https://d5d.apigw.yandexcloud.net');
    // владелец сохраняет контакты — адрес шлюза остаётся
    await c.post('/api/shop-settings', { telegram: 'kanavka_store', policy: 'https://kanavka.store/policy' });
    expect((await c.get('/api/shop-settings')).data).toMatchObject({ api: 'https://d5d.apigw.yandexcloud.net', policy: 'https://kanavka.store/policy' });
  });

  test('SH-04 карточка: релиз Discogs, «продано» вместо 404, заголовок и обложка для ссылок; карта сайта', async () => {
    await sleep(50);
    const r = (await c.post('/api/records/from-discogs', { releaseId: 222, price: 3400, condition: 'NM/VG+', qty: 1 })).data;
    const d = await getJson('/api/shop/r/' + r.id);
    expect(d.data.record).toMatchObject({ id: r.id, artist: 'Björk', album: 'Debut', media: 'LP', sold: false });
    expect(d.data.release.tracklist[0]).toMatchObject({ pos: 'A1', title: 'Human Behaviour' });
    const page = await get('/r/' + r.id);
    expect(page.text).toMatch(/<title>Björk — Debut \(1993\), виниловая пластинка — купить в Томске \| Канавка<\/title>/);
    expect(page.text).toMatch(/og:image" content="https:\/\/i\.discogs\.com\/full\.jpg"/);
    expect(page.text).toMatch(/3\s400\s₽/);
    await c.post(`/api/records/${r.id}/move`, { kind: 'sale', price: 3400 });
    resetShopCache();
    expect((await getJson('/api/shop/r/' + r.id)).data.record.sold).toBe(true);
    expect((await getJson('/api/shop/catalog')).data.records.some((x: any) => x.id === r.id)).toBe(false);
    expect((await get('/api/shop/r/KN999999')).status).toBe(404);
    expect((await get('/r/<script>')).text).not.toMatch(/<script>alert/);
    const sm = await get('/sitemap.xml');
    expect(sm.text).toMatch(/<loc>https:\/\/shop\.example\/<\/loc>/);
    expect((await get('/robots.txt')).text).toMatch(/Sitemap: https:\/\/shop\.example\/sitemap\.xml/);
  });

  test('SH-05 фрагменты iTunes: по штрихкоду (RU → US), трек сопоставлен с треклистом, второй раз — из кэша', async () => {
    await sleep(1200);
    const r = (await c.post('/api/records/from-discogs', { releaseId: 222, price: 3000, condition: 'VG/VG', qty: 1 })).data;
    const n0 = imock.state.hits.length;
    const p = (await getJson(`/api/shop/r/${r.id}/previews`)).data;
    expect(p.source).toBe('upc');
    expect(p.tracks).toEqual([{ pos: 'A1', title: 'Human Behaviour', dur: '4:12', preview: 'https://audio.example/preview/1.m4a' }]);
    expect(p.album.url).toMatch(/music\.apple\.com/);
    const hits = imock.state.hits.slice(n0);
    expect(hits.some(h => h.q.country === 'RU') && hits.some(h => h.q.country === 'US')).toBe(true);
    const n1 = imock.state.hits.length;
    expect((await getJson(`/api/shop/r/${r.id}/previews`)).data.source).toBe('upc');
    expect(imock.state.hits.length, 'из кэша в базе').toBe(n1);
  });

  test('SH-06 без штрихкода — по исполнителю и альбому; чужой альбом с похожим названием не подставляется', async () => {
    const own = await newRecord(c, { artist: 'Björk', album: 'Debut', qty: 1 });
    const p = (await getJson(`/api/shop/r/${own.id}/previews`)).data;
    expect(p.source).toBe('name');
    expect(p.tracks.length, 'без треклиста Discogs — треки альбома iTunes').toBe(4);
    const other = await newRecord(c, { artist: 'The Beach Boys', album: 'Pet Sounds', qty: 1 });
    const q = (await getJson(`/api/shop/r/${other.id}/previews`)).data;
    expect(q.source).toBeNull();
    expect(q.tracks).toEqual([]);
  });
});

const lds = (h: string): any[] => [...h.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/g)].map(m => JSON.parse(m[1]));
const xmlOk = (xml: string) => {
  const r = spawnSync('xmllint', ['--noout', '-'], { input: xml, encoding: 'utf8' });
  return r.error ? true : r.status === 0 || r.stderr;   // нет xmllint — проверим только регулярками
};

describe('Поисковики', () => {
  let mel: any, west: any;
  test('SH-11 главная: заголовок, описание, канонический адрес, H1, текст и разметка магазина с адресом и часами; коды подтверждения и Метрика', async () => {
    const s = await c.post('/api/shop-settings', {
      telegram: 'kanavka_store', phone: '+7 900 123-45-67', address: 'Томск, ул. Гагарина, 39/2', hours: 'Среда-Воскресенье с 14.00 до 20.00', url: 'https://kanavka.store',
      metrika: '<script type="text/javascript">(function(m,e,t,r,i,k,a){})(window, document, "script", "https://mc.yandex.ru/metrika/tag.js", "ym"); ym(98765432, "init", {});</script>',
      ya_verify: '<meta name="yandex-verification" content="abc123def456" />', g_verify: 'Gq1-AbCdEfGh_123',
    });
    expect(s.status).toBe(200);
    expect(s.data.settings).toMatchObject({ metrika: '98765432', ya_verify: 'abc123def456', g_verify: 'Gq1-AbCdEfGh_123' });
    expect((await c.post('/api/shop-settings', { metrika: 'abc' })).status).toBe(400);
    expect((await c.post('/api/shop-settings', { ya_verify: '<meta content="x">' })).status).toBe(400);
    mel = (await c.post('/api/records/from-discogs', { releaseId: 555, price: 700, condition: 'VG+/VG', qty: 1 })).data;
    west = await newRecord(c, { artist: 'Pink Floyd', album: 'The Wall', country: 'UK', year: 1979, qty: 1 });
    resetShopCache();
    expect((await getJson('/api/shop/catalog')).data.settings.metrika).toBe('98765432');
    const h = (await get('/')).text;
    expect(h).toMatch('<title>Виниловые пластинки в Томске — купить в магазине «Канавка»</title>');
    expect(h).toMatch(/<meta name="description" content="Магазин виниловых пластинок в Томске: новые, старые и советские пластинки «Мелодия»\. [^"]*самовывоз — ул\. Гагарина, 39\/2\.">/);
    expect(h.match(/<meta name="description"/g), 'одно описание').toHaveLength(1);
    expect(h.match(/<title>/g)).toHaveLength(1);
    expect(h).toMatch('<link rel="canonical" href="https://kanavka.store/">');
    expect(h).toMatch('<meta property="og:url" content="https://kanavka.store/">');
    expect(h).toMatch('<meta name="yandex-verification" content="abc123def456">');
    expect(h).toMatch('<meta name="google-site-verification" content="Gq1-AbCdEfGh_123">');
    expect(h).toMatch('<h1 class="h-page">Виниловые пластинки в Томске</h1>');
    expect(h).toMatch(`<a href="/r/${west.id}">Pink Floyd — The Wall</a>`);
    expect(h).toMatch('Томск, ул. Гагарина, 39/2');
    const store = lds(h).find(x => x['@type'] === 'MusicStore');
    expect(store).toMatchObject({
      '@id': 'https://kanavka.store/#store', name: 'Канавка', url: 'https://kanavka.store/', telephone: '+7 900 123-45-67', sameAs: ['https://t.me/kanavka_store'],
      address: { '@type': 'PostalAddress', streetAddress: 'ул. Гагарина, 39/2', addressLocality: 'Томск', addressCountry: 'RU' },
      openingHoursSpecification: [{ dayOfWeek: ['Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'], opens: '14:00', closes: '20:00' }],
    });
    expect(store.hasMap).toBe('https://yandex.ru/maps/?text=' + encodeURIComponent('Томск, ул. Гагарина, 39/2'));
    // в каталоге номер счётчика нужен витрине; служебного по-прежнему нет
    expect(JSON.stringify((await getJson('/api/shop/catalog')).data)).not.toMatch(/notes|box|barcodes|discogs_id/);
  });

  test('SH-17 подтверждение прав: файл Яндекса из кода в настройках (тег при этом тоже есть), файл или тег Google; чужой код — 404', async () => {
    const base = { telegram: 'kanavka_store', phone: '+7 900 123-45-67', address: 'Томск, ул. Гагарина, 39/2', hours: 'Среда-Воскресенье с 14.00 до 20.00', url: 'https://kanavka.store', metrika: '98765432' };
    const s = await c.post('/api/shop-settings', { ...base, ya_verify: 'yandex_9f3f134bdd34b7b4.html', g_verify: 'google-site-verification: google1a2b3c4d5e6f7a8b.html' });
    expect(s.data.settings).toMatchObject({ ya_verify: '9f3f134bdd34b7b4', g_verify: 'google1a2b3c4d5e6f7a8b.html' });
    const y = await get('/yandex_9f3f134bdd34b7b4.html');
    expect(y.status).toBe(200);
    expect(y.headers.get('content-type')).toMatch(/text\/html/);
    expect(y.text).toMatch('<body>Verification: 9f3f134bdd34b7b4</body>');
    expect((await get('/yandex_0000000000000000.html')).status).toBe(404);
    const g = await get('/google1a2b3c4d5e6f7a8b.html');
    expect(g.status).toBe(200);
    expect(g.text).toBe('google-site-verification: google1a2b3c4d5e6f7a8b.html');
    expect((await get('/googleffffffffffffffff.html')).status).toBe(404);
    const h = (await get('/')).text;
    expect(h).toMatch('<meta name="yandex-verification" content="9f3f134bdd34b7b4">');
    expect(h, 'Google по файлу — тег не нужен').not.toMatch('google-site-verification');
    // вернуть как было для следующих проверок
    await c.post('/api/shop-settings', { ...base, ya_verify: 'abc123def456', g_verify: 'Gq1-AbCdEfGh_123' });
    resetShopCache();
  });

  test('SH-12 подборки и контакты: свой заголовок, H1 и текст; «Мелодия» — только советские; всё в карте сайта', async () => {
    const m = await get('/melodiya');
    expect(m.status).toBe(200);
    expect(m.text).toMatch('<title>Советские пластинки «Мелодия» — купить в Томске | Канавка</title>');
    expect(m.text).toMatch('<link rel="canonical" href="https://kanavka.store/melodiya">');
    expect(m.text).toMatch('<h1 class="h-page">Пластинки СССР и «Мелодия»</h1>');
    expect(m.text).toMatch(`href="/r/${mel.id}"`);
    expect(m.text).not.toMatch(`href="/r/${west.id}"`);
    expect((await get('/melodiya/')).status).toBe(200);
    const p = await get('/podarok');
    expect(p.text).toMatch('<title>Виниловая пластинка в подарок — купить в Томске | Канавка</title>');
    expect(p.text).toMatch(`href="/r/${west.id}"`);
    const k = await get('/kontakty');
    expect(k.text).toMatch('<title>Контакты и самовывоз — магазин виниловых пластинок «Канавка», Томск</title>');
    expect(k.text).toMatch(/<meta name="description" content="Магазин виниловых пластинок «Канавка» в Томске: ул\. Гагарина, 39\/2\. Среда-Воскресенье с 14\.00 до 20\.00\. /);
    expect(lds(k.text).map(x => x['@type'])).toEqual(['MusicStore', 'BreadcrumbList']);
    const sm = (await get('/sitemap.xml')).text;
    for (const u of ['/', '/melodiya', '/podarok', '/kontakty', '/r/' + west.id]) expect(sm).toMatch(`<loc>https://kanavka.store${u}</loc>`);
    expect(xmlOk(sm)).toBe(true);
    expect((await get('/robots.txt')).text).toMatch('Sitemap: https://kanavka.store/sitemap.xml');
  });

  test('SH-13 карточка: слова из запросов в заголовке и описании, разметка товара с самовывозом; проданная — вне поиска; нет такой — 404', async () => {
    const r = (await c.post('/api/records/from-discogs', { releaseId: 222, price: 3400, condition: 'NM/VG+', qty: 1 })).data;
    resetShopCache();
    const h = (await get('/r/' + r.id)).text;
    expect(h).toMatch('<title>Björk — Debut (1993), виниловая пластинка — купить в Томске | Канавка</title>');
    expect(h).toMatch(/<meta name="description" content="Виниловая пластинка Björk «Debut», 1993, UK, One Little Indian, состояние NM\/VG\+\. 3\s400\s₽, в наличии в Томске — самовывоз с Гагарина, 39\/2, бронь на 24 часа\.">/);
    expect(h.match(/<meta name="description"/g)).toHaveLength(1);
    expect(h.match(/og:title/g)).toHaveLength(1);
    expect(h).toMatch(`<link rel="canonical" href="https://kanavka.store/r/${r.id}">`);
    expect(h).not.toMatch(/name="robots"/);
    expect(h).toMatch('<li>A1 Human Behaviour (4:12)</li>');
    const prod = lds(h).find(x => x['@type'] === 'Product');
    expect(prod).toMatchObject({ name: 'Björk — Debut', sku: r.id, image: ['https://i.discogs.com/full.jpg'] });
    expect(prod.offers).toMatchObject({
      price: '3400', priceCurrency: 'RUB', availability: 'https://schema.org/InStock', itemCondition: 'https://schema.org/UsedCondition',
      availableDeliveryMethod: 'https://schema.org/OnSitePickup', seller: { '@id': 'https://kanavka.store/#store' },
    });
    expect(prod.offers.availableAtOrFrom.address.streetAddress).toBe('ул. Гагарина, 39/2');
    expect(lds(h).find(x => x['@type'] === 'BreadcrumbList').itemListElement.map((x: any) => x.name), 'Electronic здесь меньше 5 — в «Others»').toEqual(['Каталог', 'Others', 'Björk — Debut']);
    await c.post(`/api/records/${r.id}/move`, { kind: 'sale', price: 3400 });
    resetShopCache();
    const sold = await get('/r/' + r.id);
    expect(sold.status).toBe(200);
    expect(sold.text).toMatch('<meta name="robots" content="noindex, follow">');
    expect(lds(sold.text).find(x => x['@type'] === 'Product').offers.availability).toBe('https://schema.org/SoldOut');
    const none = await get('/r/KN999999');
    expect(none.status).toBe(404);
    expect(none.text).toMatch('noindex');
    expect((await get('/r/%3Cscript%3Ealert(1)%3C%2Fscript%3E')).text).not.toMatch(/<script>alert/);
  });

  test('SH-14 корзина и заказ — вне поиска; неизвестный адрес — 404; база недоступна — страница всё равно открывается', async () => {
    const cart = await get('/cart');
    expect(cart.status).toBe(200);
    expect(cart.text).toMatch('<meta name="robots" content="noindex, follow">');
    expect((await get('/order/0190abcd')).text).toMatch('noindex');
    const nf = await get('/net-takoy-stranicy');
    expect(nf.status).toBe(404);
    expect(nf.text).toMatch('Страница не найдена');
    expect((await get('/icon.svg')).status).toBe(200);
    expect((await get('/net.png')).status).toBe(404);
    const broken = createShopApp({ ctx: async () => { throw new Error('нет базы'); }, files: staticFiles(SHOP_DIR), dir: SHOP_DIR });
    const r = await broken.fetch(new Request('https://shop.example/'));
    expect(r.status).toBe(200);
    const t = await r.text();
    expect(t).toMatch('<title>Виниловые пластинки в Томске — купить в магазине «Канавка»</title>');
    expect(t).not.toMatch('<!--ssr-->');
  });

  test('SH-15 защита страницы пускает Яндекс Метрику (скрипт, данные, Вебвизор) и Google Tag Manager; встроенные скрипты — нет; X-Frame-Options — только у API', async () => {
    const r = await get('/');
    const csp = r.headers.get('content-security-policy')!;
    expect(csp).toMatch(/script-src 'self' https:\/\/mc\.yandex\.ru https:\/\/yastatic\.net /);
    expect(csp).toMatch(/connect-src 'self' https:\/\/mc\.yandex\.ru /);
    expect(csp).toMatch(/frame-src 'self' blob: https:\/\/mc\.yandex\.ru/);
    expect(csp).toMatch(/frame-ancestors [^;]*https:\/\/metrika\.yandex\.ru/);
    expect(csp).toMatch(/script-src [^;]*https:\/\/\*\.googletagmanager\.com/);
    expect(csp).toMatch(/connect-src [^;]*https:\/\/\*\.google-analytics\.com/);
    expect(csp).not.toMatch(/'unsafe-inline'[^;]*;?\s*$|script-src[^;]*'unsafe-inline'/);
    expect(r.headers.get('x-frame-options')).toBeNull();
    expect((await get('/api/shop/catalog')).headers.get('x-frame-options')).toBe('DENY');
  });

  test('SH-16 товарный фид YML для Яндекса: все пластинки витрины, цена в RUR, категория, б/у — с качеством, советские — своя категория', async () => {
    resetShopCache();
    const f = await get('/feed.yml');
    expect(f.status).toBe(200);
    expect(f.headers.get('content-type')).toMatch(/application\/xml/);
    expect(f.text).toMatch(/^<\?xml version="1\.0" encoding="UTF-8"\?>\n<yml_catalog date="\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00">/);
    expect(xmlOk(f.text)).toBe(true);
    const offers = [...f.text.matchAll(/<offer id="([^"]+)" available="true">([\s\S]*?)<\/offer>/g)];
    const catalog = (await getJson('/api/shop/catalog')).data.records;
    expect(offers.map(o => o[1]).sort()).toEqual(catalog.map((x: any) => x.id).sort());
    const pf = offers.find(o => o[1] === west.id)![2];
    expect(pf).toMatch('<name>Pink Floyd — The Wall (1979), виниловая пластинка</name>');
    expect(pf).toMatch('<price>1000</price>');
    expect(pf).toMatch('<currencyId>RUR</currencyId>');
    expect(pf).toMatch(`<url>https://kanavka.store/r/${west.id}</url>`);
    expect(pf).toMatch('<condition type="preowned"><quality>good</quality></condition>');
    const ml = offers.find(o => o[1] === mel.id)![2];
    expect(ml).toMatch('<condition type="preowned"><quality>excellent</quality></condition>');
    const sov = /<category id="(\d+)" parentId="1">Пластинки СССР и «Мелодия»<\/category>/.exec(f.text)![1];
    expect(ml).toMatch(`<categoryId>${sov}</categoryId>`);
    expect(f.text).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;)/);
  });
});

describe('Популярность Discogs', () => {
  test('SH-08 популярность: при привязке, порцией по команде, без данных — 0; служебные поля не видны', async () => {
    const { RELEASES } = await import('./mock-discogs.js');
    const a = (await c.post('/api/records/from-discogs', { releaseId: 222, price: 2000, condition: 'VG/VG', qty: 1 })).data;
    const b = (await c.post('/api/records/from-discogs', { releaseId: 444, price: 2000, condition: 'VG/VG', qty: 1 })).data;
    const plain = await newRecord(c, { artist: 'Без Discogs', qty: 1 });
    const pop = async (id: string) => { resetShopCache(); return (await getJson('/api/shop/catalog')).data.records.find((x: any) => x.id === id)?.pop; };
    expect(await pop(a.id), 'данные сообщества сохраняются при привязке').toBe(2400);
    expect(await pop(b.id), 'у релиза нет данных сообщества').toBe(0);
    expect(await pop(plain.id)).toBe(0);
    // на Discogs выросла популярность 444 — команда обновляет только релизы без данных или устаревшие
    RELEASES[444].community = { have: 5000, want: 3000 };
    try {
      const r1: any = await runAdmin(env.ctx, { action: 'popularity' }, {});
      expect(r1).toMatchObject({ ok: true, updated: 1, remaining: 0 });
      expect(r1.text).toMatch(/обновлено 1/);
      expect(await pop(b.id)).toBe(8000);
      const r2: any = await runAdmin(env.ctx, { action: 'popularity' }, {});
      expect(r2).toMatchObject({ updated: 0, remaining: 0 });
      // через месяц — снова все
      env.clock.advance(31 * 86_400_000);
      // через месяц — снова все: по одному за раз, остальные ждут (сколько — зависит от пластинок из других проверок)
      try { const r3: any = await runAdmin(env.ctx, { action: 'popularity', limit: 1 }, {}); expect(r3.updated).toBe(1); expect(r3.remaining).toBeGreaterThan(0); }
      finally { env.clock.advance(-31 * 86_400_000); }
    } finally { delete RELEASES[444].community; }
    resetShopCache();
    expect(JSON.stringify((await getJson('/api/shop/catalog')).data)).not.toMatch(/n_have|n_want|fetched_ms/);
  });
  test('SH-09 обложки только по https: старые http-адреса исправляются, страница просит браузер не грузить http', async () => {
    const { httpsUrl } = await import('../src/server/domain/shop.js');
    expect(httpsUrl('http://i.discogs.com/a.jpg')).toBe('https://i.discogs.com/a.jpg');
    expect(httpsUrl('https://x/y')).toBe('https://x/y');
    expect(httpsUrl(null)).toBe(null);
    expect((await get('/')).headers.get('content-security-policy')).toMatch(/upgrade-insecure-requests/);
  });
});

describe('Non-Music на витрине', () => {
  test('SH-10 Non-Music и жанры меньше 5 пластинок — в «Others»; крупный жанр остаётся; в карточке — так же', async () => {
    const poem = await newRecord(c, { artist: 'Чтец', album: 'Стихи', genre: 'Non-Music', style: 'Poetry', qty: 1 });
    const v1 = await newRecord(c, { artist: 'Высоцкий', album: 'Песни', genre: 'Rock', qty: 1 });
    for (let i = 0; i < 4; i++) await newRecord(c, { artist: 'Рок ' + i, album: 'Альбом', genre: 'Rock', qty: 1 });
    const v2 = await newRecord(c, { artist: 'Высоцкий', album: 'Интервью', genre: 'Non-Music', style: 'Interview', qty: 1 });
    const lone = await newRecord(c, { artist: 'Лектор', album: 'Лекция', genre: 'Non-Music', style: 'Education, Speech', qty: 1 });
    resetShopCache();
    const recs = (await getJson('/api/shop/catalog')).data.records;
    const g = (id: string) => recs.find((x: any) => x.id === id).genres;
    expect(g(poem.id)).toEqual(['Others']);
    expect(g(v2.id)).toEqual(['Others']);
    expect(g(lone.id)).toEqual(['Others']);
    // Rock в каталоге этих проверок — больше 5 пластинок: остаётся; редкие жанры — в «Others»
    const count = new Map<string, number>();
    for (const r of recs) for (const x of r.genres) count.set(x, (count.get(x) || 0) + 1);
    expect(count.get('Rock')).toBeGreaterThanOrEqual(5);
    expect(g(v1.id)).toEqual(['Rock']);
    for (const [name, n] of count) if (name !== 'Others') expect(n, name).toBeGreaterThanOrEqual(5);
    expect(recs.some((r: any) => r.genres.includes('Non-Music')), 'в жанрах витрины Non-Music нет').toBe(false);
    expect((await getJson('/api/shop/r/' + v2.id)).data.record.genres).toEqual(['Non-Music'].map(() => 'Others'));
  });
});

describe('Подбор треков', () => {
  test('SH-07 названия сравниваются без скобок, ремастеров и регистра', () => {
    expect(similar('Venus As A Boy', 'Venus as a Boy (2002 Remaster)')).toBe(1);
    expect(similar('Звезда по имени Солнце', 'Звезда По Имени Солнце (Remastered)')).toBe(1);
    expect(similar('Кино', 'Аквариум')).toBe(0);
    const album = { id: 1, name: 'X', artist: 'Y', url: '', songs: [{ title: 'Crying', n: 2, disc: 1, ms: 289000, preview: 'https://p/2' }, { title: 'Human Behaviour', n: 1, disc: 1, ms: 252000, preview: 'https://p/1' }] };
    const t = matchTracks([{ pos: 'A1', title: 'Human Behaviour', dur: '' }, { pos: 'A2', title: 'Crying', dur: '4:49' }, { pos: 'A3', title: 'Bonus', dur: '1:00' }], album);
    expect(t.map(x => x.preview)).toEqual(['https://p/1', 'https://p/2', null]);
    expect(t[0].dur).toBe('4:12');
  });
});

describe('Адрес сайта для поисковиков', () => {
  test('SH-20 в настройках остался служебный адрес шлюза (первый деплой) — карта сайта, robots и canonical всё равно на своём домене; свой адрес из настроек — главнее', async () => {
    const { siteOrigin } = await import('../src/server/http/seo.js');
    const TECH = 'https://d5dgim11dsc9hqpqhbec.l5v6loqa.apigw.yandexcloud.net';
    expect(siteOrigin(TECH, 'https://kanavka.store')).toBe('https://kanavka.store');
    expect(siteOrigin(TECH, TECH), 'открыли служебный адрес — он и остаётся').toBe(TECH);
    expect(siteOrigin('https://kanavka.store', TECH), 'свой домен из настроек — всегда').toBe('https://kanavka.store');
    expect(siteOrigin('', 'https://kanavka.store')).toBe('https://kanavka.store');
    await newRecord(c, { artist: 'Адрес', album: 'Сайта' });
    await c.post('/api/shop-settings', { url: TECH });
    resetShopCache();
    const at = async (p: string) => { const r = await shop.fetch(new Request('https://kanavka.store' + p)); return r.text(); };
    const sm = await at('/sitemap.xml');
    expect(sm).toMatch('<loc>https://kanavka.store/</loc>');
    expect(sm).not.toMatch('apigw');
    expect(await at('/robots.txt')).toMatch('Sitemap: https://kanavka.store/sitemap.xml');
    expect(await at('/')).toMatch('<link rel="canonical" href="https://kanavka.store/">');
    await c.post('/api/shop-settings', { url: '' });
    resetShopCache();
  });
});
