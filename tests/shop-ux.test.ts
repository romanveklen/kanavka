// Витрина в браузере: каталог (жанры и стили Discogs) → пластинка (вертушка, стороны буквами) → корзина → бронь до самовывоза;
// Снимки экранов — tests/out/shop/.
import { test, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { ROOT } from './helpers.js';
import { startShopDemo, silentWav, type ShopDemo } from './shop-demo.js';

const require = createRequire(import.meta.url);
let pw: any = null;
try { pw = require('playwright'); } catch { pw = null; }
const skip = !pw;
const OUT = path.join(ROOT, 'tests/out/shop', process.env.SHOP_SHOTS || 'last');
const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'ru-RU' };
const DESK = { viewport: { width: 1366, height: 860 }, deviceScaleFactor: 1, locale: 'ru-RU' };
let demo: ShopDemo, browser: any;

beforeAll(async () => {
  if (skip) return;
  fs.mkdirSync(OUT, { recursive: true });
  demo = await startShopDemo({ SHOP_ORIGINS: 'http://kanavka.test' });
  browser = await pw.chromium.launch();
});
afterAll(async () => { await browser?.close(); await demo?.close(); });

async function open(dev: object) {
  const ctx = await browser.newContext(dev);
  await ctx.route('https://audio.example/**', (r: any) => r.fulfill({ status: 200, contentType: 'audio/wav', body: silentWav(3) }));
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e: unknown) => errors.push(String(e)));
  page.on('console', (m: any) => { if (m.type() === 'error' && !/Failed to load resource|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION/.test(m.text())) errors.push(m.text()); });
  return { ctx, page, errors };
}

test.skipIf(skip)('SH-01 телефон: жанры и стили Discogs, формат, проигрыватель (стороны буквами, 4LP влезает), корзина, бронь без оплаты', async () => {
  const { ctx, page, errors } = await open(PHONE);
  await page.goto(demo.shop + '/');
  await page.waitForSelector('.card');
  // жанры — как на Discogs; «Рок» из старой карточки стал Rock; стилей без выбранного жанра нет
  const genres = await page.$$eval('#genres a', (as: any[]) => as.map(a => a.textContent.trim()));
  expect(genres).toEqual(expect.arrayContaining(['Все пластинки', 'Rock', 'Electronic', 'Jazz', 'Pop']));
  expect(genres).not.toContain('Рок');
  expect(genres, 'Non-Music — в «Others»').not.toContain('Non-Music');
  expect(genres[genres.length - 1], '«Others» — последним').toBe('Others');
  // ряд жанров шире экрана: гаснет справа, пока есть что листать; в конце — не гаснет, последний жанр виден целиком
  expect(await page.locator('#genres.more').count()).toBe(1);
  await page.$eval('#genres', (e: Element) => { e.scrollLeft = e.scrollWidth; e.dispatchEvent(new Event('scroll')); });
  await page.waitForSelector('#genres:not(.more)');
  const lastIn = await page.$eval('#genres', (e: Element) => (e.lastElementChild as Element).getBoundingClientRect().right <= e.getBoundingClientRect().right + 1);
  expect(lastIn).toBe(true);
  await page.$eval('#genres', (e: Element) => { e.scrollLeft = 0; e.dispatchEvent(new Event('scroll')); });
  expect(await page.locator('#styles.hidden').count()).toBe(1);
  // фильтры: только выпадающие формат и сортировка, без состояния
  expect(await page.locator('#c-min').count()).toBe(0);
  expect(await page.locator('#fmt').count()).toBe(1);
  const w = await page.$eval('.cat-tools', (e: Element) => [e.getBoundingClientRect().width, (e.querySelector('#fmt') as Element).getBoundingClientRect().width + (e.querySelector('#sort') as Element).getBoundingClientRect().width]);
  expect(w[1]).toBeGreaterThan(w[0] - 20);   // два списка — на всю ширину
  await page.screenshot({ path: path.join(OUT, 'phone-home.png'), fullPage: false });
  await page.click('#genres a:has-text("Rock")');
  await page.waitForSelector('#styles:not(.hidden) a');
  const styles = await page.$$eval('#styles a', (as: any[]) => as.map(a => a.textContent.trim()));
  expect(styles[0]).toBe('Все стили');
  expect(styles).toEqual(expect.arrayContaining(['Alternative Rock', 'New Wave', 'Post-Punk', 'Prog Rock']));
  expect(styles).not.toContain('House');
  await page.screenshot({ path: path.join(OUT, 'phone-genre.png'), fullPage: false });
  await page.click('#styles a:has-text("Alternative Rock")');
  await page.waitForFunction(() => document.querySelector('#cat-h')?.textContent === 'Alternative Rock');
  expect(await page.locator('#results .card').count()).toBe(2);   // Земфира и ДДТ (жанр «Рок» в карточке)
  await page.selectOption('#fmt', '2LP');
  await page.waitForFunction(() => location.search.includes('f=2LP'));
  await page.click('#genres a:has-text("Все пластинки")');
  await page.waitForSelector('#styles.hidden', { state: 'attached' });
  // пластинка: проигрыватель, на вкладках сторон — только буквы
  await page.goto(demo.shop + '/r/KN000001');
  await page.waitForSelector('.trk');
  expect(await page.$$eval('.sides [role=tab]', (bs: any[]) => bs.map(x => x.textContent.trim()))).toEqual(['A', 'B']);
  expect(await page.textContent('.sides')).not.toMatch(/Сторона/);
  expect(await page.getAttribute('.sides [data-side="A"]', 'aria-label')).toBe('Сторона A, 4 трека');
  expect(await page.locator('.trk').count()).toBe(4);
  expect(await page.textContent('.trk-list')).toContain('Blue Hour');
  await page.click('[data-side="B"]');
  expect(await page.textContent('.trk-list')).toContain('Morning Train');
  await page.click('#tp-play');
  await page.waitForSelector('.deck.on');
  expect(await page.textContent('#pl-title')).toContain('B1');
  await page.click('#tp-next');
  await page.waitForFunction(() => document.querySelector('#pl-title')?.textContent?.includes('B2'));
  await page.click('#tp-prev');
  await page.waitForFunction(() => document.querySelector('#pl-title')?.textContent?.includes('B1'));
  await page.click('#pl-toggle');
  expect(await page.textContent('.facts')).toMatch(/ЖанрJazz/);
  // связаться — Telegram и телефон, без MAX
  expect(await page.$$eval('.ask .btn', (bs: any[]) => bs.map(x => x.textContent.trim()))).toEqual(['Telegram', '+7 900 123-45-67']);
  expect(await page.textContent('.facts')).toMatch(/СтильSoul-Jazz/);
  expect(await page.textContent('.dlv-line')).toMatch(/Самовывоз из магазина\. Отложим на 24 часа, оплата при получении/);
  await page.locator('#listen').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(OUT, 'phone-record.png'), fullPage: true });
  // 4LP: восемь сторон помещаются в ширину телефона
  await page.route('**/api/shop/r/KN000002', async (r: any) => {
    const res = await r.fetch(); const d = await res.json();
    d.release = { id: 1, uri: '', title: d.record.album, tracklist: 'ABCDEFGH'.split('').flatMap(x => [1, 2].map(n => ({ pos: x + n, title: `Трек ${x}${n}`, dur: '3:00' }))) };
    await r.fulfill({ response: res, json: d });
  });
  const lp4 = 'ABCDEFGH'.split('').flatMap(x => [1, 2].map(n => ({ pos: x + n, title: `Трек ${x}${n}`, dur: '3:00', preview: null })));
  await page.route('**/api/shop/r/KN000002/previews', (r: any) => r.fulfill({ json: { source: null, album: null, tracks: lp4 } }));
  await page.goto(demo.shop + '/r/KN000002');
  await page.waitForSelector('.sides [role=tab]');
  expect(await page.locator('.sides [role=tab]').count()).toBe(8);
  const fit = await page.$eval('.sides', (e: Element) => ({ sw: e.scrollWidth, cw: e.clientWidth, right: e.getBoundingClientRect().right }));
  expect(fit.sw).toBeLessThanOrEqual(fit.cw + 1);
  expect(fit.right).toBeLessThanOrEqual(390);
  await page.locator('#listen').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(OUT, 'phone-4lp.png') });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(392);
  await page.goto(demo.shop + '/r/KN000001');
  await page.waitForSelector('#cta [data-add]');
  // в корзину → оформление
  await page.click('#cta [data-add]');
  await page.waitForSelector('#cta .in-cart');
  expect(await page.textContent('#cart-n')).toBe('1');
  await page.goto(demo.shop + '/?q=Kraftwerk');
  await page.waitForSelector('#results .card');
  await page.click('#results .qa');
  await page.waitForSelector('#results .qa.in');
  await page.click('#cart-pill');
  await page.waitForSelector('#co');
  expect(await page.locator('.cart-row').count()).toBe(2);
  // только самовывоз, без адреса и оплаты
  expect(await page.locator('.rc, [name=address]').count()).toBe(0);
  expect(await page.textContent('.pickup-card')).toMatch(/Томск, пр\. Ленина, 1/);
  expect(await page.$$eval('.chip-r input', (xs: any[]) => xs.map(x => x.value))).toEqual(['phone', 'telegram']);
  expect(await page.textContent('#co-go')).toMatch(/Отложить/);
  await page.click('#co-go');   // пустая форма: подсказки у полей
  expect(await page.locator('[aria-invalid="true"]').count()).toBeGreaterThanOrEqual(3);
  await page.screenshot({ path: path.join(OUT, 'phone-checkout-errors.png'), fullPage: true });
  await page.fill('[name=name]', 'Иван');
  await page.fill('[name=phone]', '+7 900 111-22-33');
  await page.check('#co-consent');
  await page.screenshot({ path: path.join(OUT, 'phone-checkout.png'), fullPage: true });
  const before = demo.max.messages.length;
  await page.click('#co-go');
  await page.waitForSelector('.order .ok-note');
  expect(await page.textContent('h1')).toBe('Пластинки отложены');
  expect(await page.textContent('.ok-note')).toMatch(/Ждём вас до/);
  expect(await page.locator('.qr, #pay-test').count()).toBe(0);
  expect(demo.max.messages.length).toBe(before + 1);
  expect(demo.max.messages.at(-1)?.text).toMatch(/Новый заказ №\d+: бронь до .+, самовывоз, оплата в магазине/);
  expect(demo.max.messages.at(-1)?.text).toMatch(/Иван, \+7 900 111-22-33\n/);
  await page.screenshot({ path: path.join(OUT, 'phone-reserved.png'), fullPage: true });
  // корзина пуста; страница не шире экрана
  expect(await page.locator('#cart-n.hidden').count()).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(392);
  // склад видит бронь
  const list = (await demo.staff.get('/api/orders')).data;
  expect(list.orders[0]).toMatchObject({ status: 'new', status_name: 'Отложен, ждёт покупателя', delivery: 'pickup', contact: 'phone', pay_mode: 'none' });
  expect(list.orders[0].hold_ms - Date.parse(list.orders[0].created_at)).toBe(24 * 3600e3);
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('SH-02 компьютер: снимки главной, пластинки и оформления', async () => {
  const { ctx, page, errors } = await open(DESK);
  await page.goto(demo.shop + '/');
  await page.waitForSelector('.card');
  await page.screenshot({ path: path.join(OUT, 'desk-home.png'), fullPage: true });
  // на компьютере все жанры видны сразу: переносом, без обрезки и угасания
  const g = await page.$eval('#genres', (e: Element) => ({ over: e.scrollWidth > e.clientWidth + 1, mask: getComputedStyle(e).maskImage || (getComputedStyle(e) as any).webkitMaskImage, out: [...e.children].filter(a => a.getBoundingClientRect().right > e.getBoundingClientRect().right + 1).length }));
  expect(g).toEqual({ over: false, mask: 'none', out: 0 });
  await page.goto(demo.shop + '/r/KN000001');
  await page.waitForSelector('.trk:not([disabled])');
  await page.click('.trk:not([disabled])');
  await page.waitForSelector('.deck.on');
  await page.locator('#listen').scrollIntoViewIfNeeded();
  await page.waitForTimeout(800);
  await page.screenshot({ path: path.join(OUT, 'desk-playing.png') });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.click('#cta [data-add]');
  await page.click('#cart-btn');
  await page.waitForSelector('#co');
  await page.screenshot({ path: path.join(OUT, 'desk-checkout.png'), fullPage: true });
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('SH-04 порядок карточек: по умолчанию — популярные на Discogs; «Сначала новые» — по дате; без данных — в конце', async () => {
  const { ctx, page, errors } = await open(PHONE);
  let ids: string[] = [];
  // подменяем популярность в ответе каталога: последней по дате даём наибольшую
  await page.route('**/api/shop/catalog*', async (r: any) => {
    const res = await r.fetch(); const d = await res.json();
    ids = d.records.map((x: any) => x.id);
    d.records.forEach((x: any, i: number) => { x.pop = i === 0 ? 0 : i * 100; });
    await r.fulfill({ response: res, json: d });
  });
  await page.goto(demo.shop + '/');
  await page.waitForSelector('#results .card');
  const order = async () => page.$$eval('#results .card-link', (as: any[]) => as.map(a => decodeURIComponent(a.getAttribute('href')).split('/r/')[1]));
  expect(ids.length).toBeGreaterThan(2);
  const pop = await order();
  expect(pop.slice(0, ids.length - 1)).toEqual(ids.slice(1).reverse());
  expect(pop[ids.length - 1], 'без данных Discogs — последней').toBe(ids[0]);
  expect(await page.$eval('#sort', (s: any) => s.value)).toBe('popular');
  await page.selectOption('#sort', 'new');
  await page.waitForFunction(() => location.search.includes('s=new') || location.hash.includes('s=new'));
  await page.waitForTimeout(100);
  expect((await order()).slice(0, ids.length)).toEqual(ids);
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('SH-05 «Показать ещё» дописывает на месте (страница не прыгает); «Назад» из карточки — на то же место каталога', async () => {
  const { ctx, page, errors } = await open(PHONE);
  // длинный каталог: 60 пластинок (копии демо-данных с другими кодами)
  await page.route('**/api/shop/catalog*', async (r: any) => {
    const res = await r.fetch(); const d = await res.json();
    const base = d.records;
    d.records = Array.from({ length: 60 }, (_, i) => ({ ...base[i % base.length], id: `KN9${String(i).padStart(5, '0')}`, album: `${base[i % base.length].album} #${i + 1}` }));
    await r.fulfill({ response: res, json: d });
  });
  // карточка любой копии — данные первой демо-пластинки
  await page.route(/\/api\/shop\/r\/KN9\d{5}(\/previews)?$/, async (r: any) => {
    const id = /KN9\d{5}/.exec(r.request().url())![0];
    const res = await r.fetch({ url: r.request().url().replace(id, 'KN000001') });
    const d = await res.json();
    if (d.record) d.record.id = id;
    await r.fulfill({ response: res, json: d });
  });
  await page.goto(demo.shop + '/');
  await page.waitForSelector('#results .card');
  const cards = () => page.locator('#results .card').count();
  expect(await cards()).toBe(24);
  await page.locator('#more').scrollIntoViewIfNeeded();
  const y0 = await page.evaluate(() => window.scrollY);
  expect(y0).toBeGreaterThan(500);
  await page.click('#more');
  await page.waitForFunction(() => document.querySelectorAll('#results .card').length === 48);
  expect(Math.abs(await page.evaluate(() => window.scrollY) - y0), 'страница осталась на месте').toBeLessThan(4);
  expect(page.url()).toMatch(/[?&]n=48/);
  expect(await page.evaluate(() => [...document.querySelectorAll('#results .card')].indexOf(document.activeElement!.closest('.card')!))).toBe(24);
  expect(await page.textContent('#results .pager')).toMatch(/Показать ещё 12.*Показано 48 из 60/s);
  await page.click('#more');
  await page.waitForFunction(() => document.querySelectorAll('#results .card').length === 60);
  expect(await page.locator('#results .pager').count()).toBe(0);
  // открыть пластинку из второй порции и вернуться «Назад»
  const c40 = page.locator('#results .card').nth(39);
  await c40.scrollIntoViewIfNeeded();
  const y1 = await page.evaluate(() => window.scrollY);
  await c40.locator('a.card-link').click();
  await page.waitForSelector('.rec-info h1');
  expect(await page.evaluate(() => window.scrollY)).toBeLessThan(50);
  await page.goBack();
  await page.waitForFunction(() => document.querySelectorAll('#results .card').length === 60);
  await page.waitForFunction((y: number) => Math.abs(window.scrollY - y) < 4, y1, { timeout: 3000 });
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('SH-06 поисковикам — текст в HTML, покупателю — витрина; подборки «Мелодия» и «В подарок», контакты; Метрика: просмотры при переходах и цели', async () => {
  await demo.staff.post('/api/shop-settings', { telegram: 'kanavka_store', phone: '+7 900 123-45-67', address: 'Томск, пр. Ленина, 1', hours: 'Каждый день 12–20', others_min: '0', metrika: '12345678', gtag: '<script async src="https://www.googletagmanager.com/gtm.js?id=GTM-P7D2FGCM"></script>' });
  const sov = (await demo.staff.post('/api/records', { artist: 'Муслим Магомаев', album: 'Поёт Муслим Магомаев', country: 'USSR', genre: 'Pop', price: 700, qty: 1, condition: 'VG+/VG', media: 'LP', year: 1972 })).data;
  const { ctx, page, errors } = await open(DESK);
  // настоящую Метрику не грузим: вместо tag.js — пустой скрипт, вызовы остаются в очереди window.ym.a
  const tagJs: string[] = [];
  await ctx.route('https://mc.yandex.ru/**', (r: any) => { tagJs.push(r.request().url()); return r.fulfill({ status: 200, contentType: 'text/javascript', body: '/* stub */' }); });
  await ctx.route('https://www.googletagmanager.com/**', (r: any) => { tagJs.push(r.request().url()); return r.fulfill({ status: 200, contentType: 'text/javascript', body: '/* stub */' }); });
  const gEvents = () => page.evaluate(() => ((window as any).dataLayer || []).map((x: any) => x.event));
  const calls = () => page.evaluate(() => ((window as any).ym?.a || []).map((x: any) => Array.from(x)));
  // без скриптов (как робот): текст, адрес и ссылки — в HTML
  const raw = await (await page.request.get(demo.shop + '/kontakty')).text();
  expect(raw).toMatch('<h1 class="h-page">Контакты и самовывоз</h1>');
  expect(raw).toMatch('Томск, пр. Ленина, 1');
  const resp = await page.goto(demo.shop + '/kontakty');
  expect(resp.status()).toBe(200);
  await page.waitForSelector('.contacts .ct-card');
  expect(await page.locator('.ssr').count(), 'текст с сервера заменён витриной').toBe(0);
  expect(await page.title()).toBe('Контакты и самовывоз — магазин виниловых пластинок «Канавка», Томск');
  expect(await page.textContent('.ct-addr')).toBe('Томск, пр. Ленина, 1');
  expect(await page.getAttribute('.contacts a[data-goal="route"]', 'href')).toBe('https://yandex.ru/maps/?text=' + encodeURIComponent('Томск, пр. Ленина, 1'));
  expect(await page.locator('#genres a[aria-current="true"]').count(), 'ни один жанр не выбран').toBe(0);
  await page.screenshot({ path: path.join(OUT, 'desk-contacts.png'), fullPage: true });
  expect(tagJs).toEqual(['https://mc.yandex.ru/metrika/tag.js?id=12345678', 'https://www.googletagmanager.com/gtm.js?id=GTM-P7D2FGCM']);
  let c = await calls();
  expect(c[0]).toEqual([12345678, 'init', expect.objectContaining({ defer: true, webvisor: true, clickmap: true })]);
  expect(c[1]).toEqual([12345678, 'hit', demo.shop + '/kontakty', expect.objectContaining({ title: expect.stringMatching(/^Контакты/) })]);
  // «Как добраться» — цель (ссылку саму не открываем)
  await page.evaluate(() => document.addEventListener('click', e => { if ((e.target as Element).closest('a[data-goal], a[href^="tel:"], a[href^="https://t.me/"]')) e.preventDefault(); }, true));
  await page.click('.contacts a[data-goal="route"]');
  await page.click('.contacts a[href^="tel:"]');
  // подборка из подвала: только советские, свой заголовок и текст
  await page.click('.ft-links a:has-text("Пластинки СССР")');
  await page.waitForFunction(() => document.querySelector('#cat-h')?.textContent === 'Пластинки СССР и «Мелодия»');
  expect(new URL(page.url()).pathname).toBe('/melodiya');
  expect(await page.title()).toBe('Советские пластинки «Мелодия» — купить в Томске | Канавка');
  expect(await page.$$eval('#results .card-link', (as: any[]) => as.map(a => decodeURIComponent(a.getAttribute('href')))) ).toEqual(['/r/' + sov.id]);
  expect(await page.textContent('#catalog .intro')).toMatch(/главная фирма грамзаписи СССР/);
  await page.screenshot({ path: path.join(OUT, 'desk-melodiya.png'), fullPage: false });
  await page.click(`[data-add="${sov.id}"]`);
  c = await calls();
  expect(c).toContainEqual([12345678, 'hit', demo.shop + '/melodiya', expect.objectContaining({ referer: demo.shop + '/kontakty' })]);
  expect(c.filter((x: any[]) => x[1] === 'reachGoal').map((x: any[]) => x[2])).toEqual(['route', 'phone', 'cart']);
  expect(await gEvents(), 'Google Tag Manager: старт и те же цели событиями').toEqual(['gtm.js', 'route', 'phone', 'cart']);
  // «В подарок» и неизвестный адрес
  await page.goto(demo.shop + '/podarok');
  await page.waitForFunction(() => document.querySelector('#cat-h')?.textContent === 'Пластинка в подарок');
  expect(await page.locator('#results .card').count()).toBeGreaterThan(5);
  const nf = await page.goto(demo.shop + '/takoy-net');
  expect(nf.status()).toBe(404);
  await page.waitForSelector('h1:has-text("Страница не найдена")');
  // главная: заголовок для поисковиков; бронь — цель reserve
  await page.goto(demo.shop + '/');
  await page.waitForSelector('#results .card');
  expect(await page.textContent('#cat-h')).toBe('Виниловые пластинки в Томске');
  expect(await page.title()).toBe('Виниловые пластинки в Томске — купить в магазине «Канавка»');
  await page.goto(demo.shop + '/cart');
  await page.waitForSelector('#co');
  await page.fill('[name=name]', 'Пётр');
  await page.fill('[name=phone]', '+7 900 222-33-44');
  await page.check('#co-consent');
  await page.click('#co-go');
  await page.waitForSelector('.order .ok-note');
  expect((await calls()).filter((x: any[]) => x[1] === 'reachGoal').map((x: any[]) => x[2])).toEqual(['reserve']);
  expect(await gEvents()).toEqual(['gtm.js', 'reserve']);
  expect(errors, 'защита страницы не мешает Метрике').toEqual([]);
  await ctx.close();
  // как видит робот без скриптов: заголовок, текст, список пластинок и адрес
  const nojs = await browser.newContext({ ...DESK, javaScriptEnabled: false });
  const p2 = await nojs.newPage();
  await p2.goto(demo.shop + '/');
  expect(await p2.textContent('h1')).toBe('Виниловые пластинки в Томске');
  expect(await p2.locator('.ssr-list li').count()).toBeGreaterThan(5);
  await p2.screenshot({ path: path.join(OUT, 'desk-nojs-home.png'), fullPage: true });
  await p2.goto(demo.shop + '/r/KN000001');
  expect(await p2.locator('.ssr-tracks li').count()).toBe(8);
  await p2.screenshot({ path: path.join(OUT, 'desk-nojs-record.png'), fullPage: true });
  await nojs.close();
});

test.skipIf(skip)('SH-07 версия 3.0 на сайте: сертификат первым на всех фильтрах, закреплённые карточки, скидка за самовывоз от 3 штук, курьер, оплата по QR и «Я оплатил», код сертификата после оплаты', { timeout: 90000 }, async () => {
  const set = await demo.staff.post('/api/shop-settings', {
    telegram: 'kanavka_store', phone: '+7 900 123-45-67', address: 'Томск, пр. Ленина, 1', hours: 'Каждый день 12–20',
    pay_kn: 'https://qr.nspk.ru/KANAVKA', pins: 'KN000007 KN000004', courier_price: '300', skupka_text: 'Покупаем рок и джаз.', others_min: '0',
    on_pay: '1', on_courier: '1', on_ozon: '1', on_pickup_discount: '1', on_cert: '1', on_pins: '1', on_skupka: '1',
  });
  expect(set.status).toBe(200);
  await new Promise(r => setTimeout(r, 300));
  const { ctx, page, errors } = await open(PHONE);
  await page.addInitScript(() => { try { if (!sessionStorage.getItem('clean')) { localStorage.clear(); sessionStorage.setItem('clean', '1'); } } catch { /* */ } });
  // кэш каталога на сервере живёт минуту — в демо его сбрасывает сохранение настроек
  await page.goto(demo.shop + '/');
  await page.waitForSelector('#results .card');
  const first = () => page.$$eval('#results .card', (cs: any[]) => cs.slice(0, 3).map(c => (c.classList.contains('cert-card') ? 'CERT' : decodeURIComponent(c.querySelector('a').getAttribute('href')).split('/r/')[1])));
  expect(await first()).toEqual(['CERT', 'KN000007', 'KN000004']);
  expect(await page.locator('#results .pin-badge').count()).toBe(2);
  expect(await page.textContent('#results .cert-card .sticker')).toMatch(/от 2\s000\s₽/);
  await page.screenshot({ path: path.join(OUT, 'phone-v3-home.png'), fullPage: false });
  await page.click('#genres a:has-text("Jazz")');
  await page.waitForFunction(() => document.querySelector('#cat-h')?.textContent === 'Jazz');
  expect((await first())[0], 'сертификат — первым и в жанре').toBe('CERT');
  expect(await page.locator('.ft-links a:has-text("Покупаем пластинки")').count()).toBe(1);
  // три пластинки: при самовывозе скидка 10%
  for (const id of ['KN000002', 'KN000003', 'KN000005']) { await page.goto(demo.shop + '/r/' + id); await page.waitForSelector('#cta [data-add]'); await page.click('#cta [data-add]'); }
  await page.goto(demo.shop + '/cart');
  await page.waitForSelector('#co');
  const prices = await page.evaluate(async (ids: string[]) => { const d = await (await fetch('/api/shop/catalog')).json(); return ids.map(id => d.records.find((r: any) => r.id === id).price); }, ['KN000002', 'KN000003', 'KN000005']);
  const sum3 = prices.reduce((a: number, b: number) => a + Math.round(b * 0.9), 0), full3 = prices.reduce((a: number, b: number) => a + b, 0);
  const num = async (sel: string) => Number((await page.textContent(sel))!.replace(/[^\d]/g, ''));
  expect(await page.textContent('#sum-disc')).toMatch(/Скидка за самовывоз 10%/);
  expect(await num('#sum-total')).toBe(sum3);
  expect(await page.$$eval('[name=delivery]', (xs: any[]) => xs.map(x => x.value))).toEqual(['pickup', 'courier', 'ozon']);
  await page.screenshot({ path: path.join(OUT, 'phone-v3-cart.png'), fullPage: true });
  // курьер: от трёх — бесплатно, скидки нет
  await page.check('[name=delivery][value=courier]');
  await page.waitForFunction(() => !document.querySelector('#sum-disc'));
  expect(await num('#sum-total')).toBe(full3);
  expect(await page.textContent('#co')).toMatch(/Бесплатно: в заказе от 3 пластинок/);
  // две пластинки: курьер 300 ₽; самовывоз — без скидки, с подсказкой
  await page.click('[data-del="KN000005"]');
  await page.waitForFunction(() => document.querySelectorAll('.cart-row').length === 2);
  expect(await num('#sum-total')).toBe(prices[0] + prices[1] + 300);
  await page.check('[name=delivery][value=pickup]');
  await page.waitForFunction(() => /От 3 пластинок — скидка 10%/.test(document.querySelector('#co')?.textContent || ''));
  expect(await page.locator('#sum-disc').count()).toBe(0);
  expect(await num('#sum-total')).toBe(prices[0] + prices[1]);
  // оплата: в магазине или сейчас по QR
  expect(await page.$$eval('[name=pay]', (xs: any[]) => xs.map(x => x.value))).toEqual(['shop', 'online']);
  await page.check('[name=pay][value=online]');
  await page.fill('[name=name]', 'Анна');
  await page.fill('[name=phone]', '+7 900 444-55-66');
  await page.check('#co-consent');
  const before = demo.max.messages.length;
  await page.click('#co-go');
  await page.waitForSelector('.pay-qr');
  expect(await page.textContent('h1')).toBe('Осталось оплатить');
  expect(await num('.pay-qr .pay-sum')).toBe(prices[0] + prices[1]);
  expect(await page.getAttribute('.pay-qr a[href^="https://qr.nspk.ru/"]', 'href')).toBe('https://qr.nspk.ru/KANAVKA');
  expect(await page.locator('.pay-qr svg').count()).toBeGreaterThan(0);
  await page.screenshot({ path: path.join(OUT, 'phone-v3-pay.png'), fullPage: true });
  await page.click('#pay-claim');
  await page.waitForSelector('#claimed');
  expect(await page.textContent('h1')).toBe('Проверяем оплату');
  expect(demo.max.messages.slice(before).map(m => m.text).join('\n')).toMatch(/ждёт оплаты по QR[\s\S]*сообщил об оплате/);
  const orderId = new URL(page.url()).pathname.split('/').pop()!;
  expect((await demo.staff.post(`/api/orders/${orderId}/paid`, {})).status).toBe(200);
  await page.reload();
  await page.waitForFunction(() => document.querySelector('h1')?.textContent === 'Спасибо, заказ оплачен');
  expect(await page.locator('.pay-qr').count()).toBe(0);
  // сертификат: номинал выбирает покупатель, получение — электронно, оплата только по QR; код — после оплаты
  await page.goto(demo.shop + '/sertifikat');
  await page.waitForSelector('#ce-add');
  await page.click('#ce-inc');
  expect(await page.textContent('#ce-n')).toMatch(/2\s500\s₽/);
  await page.click('#ce-add');
  await page.waitForSelector('#co');
  expect(await page.locator('[name=delivery][value=pickup]').count(), 'сертификату доставка не нужна').toBe(0);
  expect(await num('#sum-total')).toBe(2500);
  await page.fill('[name=name]', 'Анна');
  await page.fill('[name=phone]', '+7 900 444-55-67');
  await page.check('#co-consent');
  await page.click('#co-go');
  await page.waitForSelector('.pay-qr');
  expect(await page.textContent('#main')).not.toMatch(/[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}/);
  const certOrder = new URL(page.url()).pathname.split('/').pop()!;
  await demo.staff.post(`/api/orders/${certOrder}/paid`, {});
  await page.reload();
  await page.waitForSelector('.cert-codes .cert-code b');
  expect(await page.textContent('.cert-codes .cert-code b')).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  await page.screenshot({ path: path.join(OUT, 'phone-v3-cert.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(392);
  // «Покупаем пластинки»
  await page.goto(demo.shop + '/skupka');
  await page.waitForFunction(() => document.querySelector('h1')?.textContent === 'Покупаем пластинки');
  expect(await page.textContent('#main')).toMatch(/Покупаем рок и джаз/);
  expect(errors).toEqual([]);
  await ctx.close();
});
