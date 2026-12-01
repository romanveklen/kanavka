// Сквозные проверки в настоящем браузере (Chromium, экран телефона 390×844): вход, USB-сканер в русской раскладке,
// продажа, чек, отчёт, этикетка, камера (поддельная видеокамера с этикеткой в кадре), XSS, ширина экрана,
// работа без сети (каталог из памяти телефона), диалоги вместо confirm/prompt, роль продавца, CSP.
// Нужен Playwright с Chromium; без него тесты пропускаются.
import { test, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { spawnServer, waitFor, tmpDir, Client, ROOT, type Spawned } from './helpers.js';
import { startMock } from './mock-discogs.js';

const require = createRequire(import.meta.url);
let pw: any = null;   // Playwright стоит глобально (в песочнице) или в devDependencies у разработчика
try { pw = require('playwright'); } catch { pw = null; }
const skip = !pw;

const PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, locale: 'ru-RU', timezoneId: 'Asia/Tomsk' };
const OUT = path.join(ROOT, 'tests/out/e2e');
let srv: Spawned, browser: any, mock: Awaited<ReturnType<typeof startMock>>;
const SHOP_PORT = 30000 + Math.floor(Math.random() * 20000) + 7;
const VAPID = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url');
/** подставная служба уведомлений (как web.push.apple.com): запоминает, что ей прислали */
async function startPushService() {
  const got: { path: string; body: Buffer; auth: string }[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => { got.push({ path: req.url || '', body: Buffer.concat(chunks), auth: String(req.headers.authorization || '') }); res.statusCode = 201; res.end(); });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, got, close: () => new Promise<void>(r => server.close(() => r())) };
}
let push: Awaited<ReturnType<typeof startPushService>>;

beforeAll(async () => {
  if (skip) return;
  fs.mkdirSync(OUT, { recursive: true });
  mock = await startMock();
  push = await startPushService();
  srv = spawnServer({ DATA_DIR: tmpDir(), ADMIN_LOGIN: 'roman', ADMIN_PASSWORD: 'secret123', ADMIN_NAME: 'Роман', DISCOGS_API: mock.url, DISCOGS_TOKEN: 'e2e-token', SHOP_PORT: String(SHOP_PORT), ITUNES_API: 'http://127.0.0.1:9',
    // уведомления: ключ сервера и подставная служба уведомлений на этом компьютере
    VAPID_KEY: VAPID, PUSH_ANY_HOST: '1' });
  await waitFor(async () => (await fetch(srv.base + '/healthz')).status === 200, { timeout: 15000 });
  const c = new Client(srv.base); await c.login('roman');
  const mk = async (b: Record<string, unknown>) => { const r = await c.post('/api/records', b); if (r.status !== 200) throw new Error(JSON.stringify(r.data)); };
  await mk({ id: 'KN000001', artist: 'Аквариум', album: 'Табу', year: 1982, price: 1500, box: '1', condition: 'VG+/VG', qty: 2 });
  await mk({ id: 'SD000001', artist: 'Кино', album: 'Звезда по имени Солнце', year: 1989, price: 3200, box: '2', qty: 1, condition: 'NM/NM' });
  await mk({ id: 'KN000002', artist: '<img src=x onerror="window.__xss=1">', album: '"><script>window.__xss=2</script>', price: 100, box: '1', qty: 1, condition: 'G/G' });
  expect((await c.post('/api/users', { login: 'masha', name: 'Маша', password: 'secret123' })).status).toBe(200);
  browser = await pw!.chromium.launch();
});
afterAll(async () => { await browser?.close(); await srv?.stop(); await mock?.close(); await push?.close(); });

async function loggedIn(opts: Record<string, unknown> = {}, login = 'roman', b = browser) {
  const ctx = await b.newContext({ ...PHONE, ...opts });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e: unknown) => errors.push(String(e)));
  page.on('console', (m: any) => { if (m.type() === 'error' && !/401|Failed to load resource/.test(m.text())) errors.push(m.text()); });
  await page.goto(srv.base + '/');
  await page.fill('#login [name=login]', login);
  await page.fill('#login [name=password]', 'secret123');
  await page.click('#login button');
  await page.waitForSelector('#list li');
  return { ctx, page, errors };
}

test.skipIf(skip)('E-01 вход → скан (USB-сканер в русской раскладке) → продажа → чек → отчёт', async () => {
  const { ctx, page, errors } = await loggedIn();
  await page.goto(srv.base + '/#/scan');
  const input = page.locator('form input[name=code]');
  await input.fill('ЛТ000001'); await input.press('Enter');          // так «печатает» USB-сканер в русской раскладке
  await page.waitForSelector('.bk-item');
  await input.fill('SD000001'); await input.press('Enter');
  await page.waitForFunction(() => document.querySelectorAll('.bk-item').length === 2);
  await page.fill('[data-price="1"]', '1400');                          // скидка на первую отсканированную
  expect(await page.textContent('#bk-go')).toMatch(/Продать 2 шт\. на 4\s600 ₽/);
  await page.click('#bk-src [data-v=avito]');
  await page.click('#bk-go');
  await page.waitForSelector('.last-rc');
  expect(await page.locator('.bk-item').count()).toBe(0);
  await page.click('.last-rc');
  await page.waitForSelector('h1:has-text("Чек от")');
  const receipt = await page.textContent('#view');
  expect(receipt).toMatch(/Авито/); expect(receipt).toMatch(/4\s600 ₽/);
  await page.goto(srv.base + '/#/sales');
  await page.click('#sp [data-v=week]');
  await page.waitForSelector('.mv');
  const rep = await page.textContent('#rp');
  expect(rep).toMatch(/Аквариум/); expect(rep).toMatch(/Кино/); expect(rep).toMatch(/4\s600 ₽/);
  await page.screenshot({ path: path.join(OUT, 'e01-sales.png'), fullPage: true });
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('E-02 этикетка 58×40: размер 203 dpi, страница печати 58×40 мм, штрихкод читается', async () => {
  const { ctx, page } = await loggedIn();
  await page.evaluate(() => localStorage.setItem('labels', JSON.stringify(['KN000001'])));
  await page.goto(srv.base + '/#/labels');
  await page.waitForSelector('#lb-prev img');
  const src = (await page.getAttribute('#lb-prev img', 'src'))!;
  const png = Buffer.from(src.split(',')[1], 'base64');
  fs.writeFileSync(path.join(OUT, 'label.png'), png);
  expect(png.readUInt32BE(16)).toBe(464);
  expect(png.readUInt32BE(20)).toBe(320);
  const decoded = execFileSync('python3', ['-c', 'import sys,zxingcpp;from PIL import Image;r=zxingcpp.read_barcodes(Image.open(sys.argv[1]));print(r[0].text if r else "")', path.join(OUT, 'label.png')]).toString().trim();
  expect(decoded).toBe('KN000001');
  await page.evaluate(() => { window.print = () => { (window as any).__printed = true; }; });
  await page.click('#lb-print');
  await page.waitForFunction(() => (window as any).__printed === true);
  await page.emulateMedia({ media: 'print' });
  const pdf = await page.pdf({ preferCSSPageSize: true });
  const boxes = [...pdf.toString('latin1').matchAll(/\/MediaBox\s*\[\s*0 0 ([\d.]+) ([\d.]+)\s*\]/g)].map(m => [Number(m[1]), Number(m[2])]);
  expect(boxes.length).toBe(1);
  const [w, h] = boxes[0];
  expect(Math.abs(w - 164.4) < 1.5 && Math.abs(h - 113.4) < 1.5, `страница ${w}×${h} pt`).toBe(true);
  await ctx.close();
});

test.skipIf(skip)('E-12 ящики: в новой пластинке — три ящика (Мелодия, Зарубежные, Оценка), выбор запоминается; «Новый ящик» больше нет', async () => {
  const { ctx, page, errors } = await loggedIn();
  await page.goto(srv.base + '/#/new');
  const sel = page.locator('#edit select[name=box]');
  await sel.waitFor();
  const opts = await sel.locator('option').evaluateAll((os: any[]) => os.map(o => o.value));
  expect(opts.slice(0, 4)).toEqual(['', 'Мелодия', 'Зарубежные', 'Оценка']);
  expect(opts).not.toContain('__new');
  await sel.selectOption('Зарубежные');
  await page.fill('#edit [name=artist]', 'Тест ящиков');
  await page.click('#ed-go');
  expect(await page.textContent('#toast'), 'без альбома и цены карточка не создаётся').toMatch(/альбом/i);
  await page.fill('#edit [name=album]', 'Без Discogs');
  await page.click('#ed-go');
  await page.waitForFunction(() => /цену/i.test(document.querySelector('#toast')?.textContent || ''));
  await page.fill('#edit [name=price]', '700');
  await page.click('#ed-go');
  await page.waitForFunction(() => /состояние/i.test(document.querySelector('#toast')?.textContent || ''));
  await page.click('#ed-rec [data-v="VG+"]'); await page.click('#ed-slv [data-v="VG"]');
  await page.click('#ed-go');
  await page.waitForSelector('#created #cr-more');
  await page.click('#cr-more');
  await page.waitForSelector('#edit select[name=box]');
  expect(await page.locator('#edit select[name=box]').inputValue(), 'последний выбранный ящик').toBe('Зарубежные');
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('E-13 новая пластинка: поиск на Discogs по исполнителю и альбому прямо в форме, данные подставляются', async () => {
  const { ctx, page, errors } = await loggedIn();
  await page.goto(srv.base + '/#/new');
  await page.fill('#edit [name=artist]', 'Björk');
  await page.fill('#edit [name=album]', 'Debut');
  await page.waitForSelector('#nd-res .cand', { timeout: 8000 });   // поиск сам, после паузы в наборе
  await page.click('#nd-res .cand[data-id="222"]');
  await page.waitForSelector('#nd-linked .result');
  expect(await page.inputValue('#edit [name=year]')).toBe('1993');
  expect(await page.inputValue('#edit [name=genre]')).toBe('Electronic');
  expect(await page.inputValue('#edit [name=barcodes]')).toContain('5016958997021');
  expect(await page.inputValue('#edit [name=releaseId]')).toBe('222');
  await page.fill('#edit [name=price]', '2500');
  await page.click('#ed-rec [data-v="NM"]'); await page.click('#ed-slv [data-v="NM"]');
  await page.click('#ed-go');
  await page.waitForFunction(() => /#\/r\//.test(location.hash));
  const id = decodeURIComponent((await page.evaluate(() => location.hash)).split('/')[2]);
  const c = new Client(srv.base); await c.login('roman');
  const card = (await c.get('/api/records/' + id)).data;
  expect(card).toMatchObject({ discogs_id: 222, price: 2500, album: 'Debut' });
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('E-14 та же пластинка в другом состоянии: из карточки — новая карточка с новым кодом и тем же релизом', async () => {
  const c = new Client(srv.base); await c.login('roman');
  const orig = (await c.post('/api/records/from-discogs', { releaseId: 222, price: 3000, condition: 'M/M', series: 'KN' })).data;
  const { ctx, page, errors } = await loggedIn();
  await page.goto(srv.base + '/#/r/' + orig.id);
  await page.click('#b-copy');
  await page.waitForSelector('#edit');
  expect(await page.inputValue('#edit [name=artist]')).toBe('Björk');
  expect(await page.inputValue('#edit [name=releaseId]')).toBe('222');
  await page.click('#ed-rec [data-v="NM"]'); await page.click('#ed-slv [data-v="VG+"]');
  await page.fill('#edit [name=price]', '2400');
  await page.click('#ed-go');
  await page.waitForSelector('#created');
  const id = decodeURIComponent((await page.evaluate(() => location.hash)).split('/')[2]);
  expect(id).not.toBe(orig.id);
  const card = (await c.get('/api/records/' + id)).data;
  expect(card).toMatchObject({ discogs_id: 222, condition: 'NM/VG+', price: 2400, qty: 1 });
  expect((await c.get('/api/records/' + orig.id)).data.qty, 'исходная карточка не тронута').toBe(orig.qty);
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('E-15 приход по штрихкоду уже внесённой пластинки: спрашивает, другое состояние — новая карточка', async () => {
  const c = new Client(srv.base); await c.login('roman');
  const before = (await c.get('/api/catalog?since=0')).data.records.filter((r: any) => r.discogs_id === 222).length;
  const { ctx, page, errors } = await loggedIn();
  await page.evaluate(() => { localStorage.setItem('basket-op', JSON.stringify('receipt')); localStorage.removeItem('basket'); });
  await page.goto(srv.base + '/#/scan');
  const input = page.locator('form input[name=code]');
  await input.fill('5016958997021'); await input.press('Enter');
  await page.waitForSelector('#pk-new');
  expect(await page.locator('.bk-item').count(), 'в накопитель сразу не попала').toBe(0);
  expect(await page.locator('#pk-rel').textContent()).toBe('Другой релиз');
  // «Оприходовать» — +1 в имеющуюся карточку через накопитель прихода
  await page.locator('.pick-rec').first().click();
  await page.waitForSelector('.bk-item');
  expect(await page.textContent('#bk-go')).toMatch(/Оприходовать 1 шт/);
  // «Другой релиз» — издания Discogs по штрихкоду, кроме уже заведённого (повтор того же кода — через секунду: защита от двойного скана)
  await page.waitForTimeout(1100);
  await input.fill('5016958997021'); await input.press('Enter');
  await page.click('#pk-rel');
  await page.waitForSelector('.rel');
  expect(await page.locator('.rel[data-id="222"]').count()).toBe(0);
  await page.click('#pk-close');
  await page.waitForTimeout(1100);
  await input.fill('5016958997021'); await input.press('Enter');
  await page.click('#pk-new');
  await page.waitForSelector('#qf .warn');
  await page.click('#qf-media [data-v="VG"]'); await page.click('#qf-sleeve [data-v="VG"]');
  await page.fill('#qf [name=price]', '1500');
  await page.click('#qf-go');
  await page.waitForSelector('.pick.done');
  const after = (await c.get('/api/catalog?since=0')).data.records.filter((r: any) => r.discogs_id === 222);
  expect(after.length).toBe(before + 1);
  expect(after.some((r: any) => r.condition === 'VG/VG' && r.price === 1500)).toBe(true);
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('E-16 этикетки: поиск по названию с выпадающим списком; каталог: ящик меняется прямо в списке', async () => {
  const { ctx, page, errors } = await loggedIn();
  await page.evaluate(() => localStorage.setItem('labels', '[]'));
  await page.goto(srv.base + '/#/labels');
  expect(await page.locator('#o-orient').count(), 'выбора страницы больше нет').toBe(0);
  await page.fill('#lb-q', 'табу');
  await page.waitForSelector('#lb-ac li');
  expect(await page.textContent('#lb-ac')).toMatch(/Аквариум/);
  await page.click('#lb-ac li');
  await page.waitForSelector('#lb-prev img');
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('labels') || '[]'))).toEqual(['KN000001']);
  // каталог: у пластинки выпадающий список ящиков
  await page.goto(srv.base + '/#/');
  await page.fill('#q', 'табу');
  const sel = page.locator('.box-sel[data-id="KN000001"]');
  await sel.waitFor();
  await sel.selectOption('2');
  const c = new Client(srv.base); await c.login('roman');
  await expect.poll(async () => (await c.get('/api/records/KN000001')).data.box).toBe('2');
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('E-17 витрина: каталог, поиск, карточка с кнопкой Telegram и готовым текстом; на телефоне без прокрутки вбок', async () => {
  const c = new Client(srv.base); await c.login('roman');
  expect((await c.post('/api/shop-settings', { telegram: 'kanavka_store', address: 'Томск, пр. Ленина, 1' })).status).toBe(200);
  const shopBase = `http://127.0.0.1:${SHOP_PORT}`;
  const ctx = await browser.newContext({ ...PHONE });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e: unknown) => errors.push(String(e)));
  page.on('console', (m: any) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  await page.goto(shopBase + '/');
  await page.waitForSelector('.card');
  expect(await page.textContent('#main')).toMatch(/Аквариум/);
  await page.fill('#q', 'табу');
  await page.waitForFunction(() => location.search.includes('q='));
  await page.waitForFunction(() => document.querySelectorAll('#results .card').length === 1);
  await page.click('#results .card');
  await page.waitForSelector('.rec-info h1');
  expect(await page.textContent('.rec-info h1')).toBe('Табу');
  const tg = await page.getAttribute('.rec-info a[href^="https://t.me/"]', 'href');
  const text = new URL(tg!).searchParams.get('text')!;
  expect(text).toMatch(/Аквариум — Табу \(KN000001\), 1\s500\s₽/);
  expect(await page.title()).toMatch(/^Аквариум — Табу.*, виниловая пластинка — купить в Томске \| Канавка$/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(392);
  await page.screenshot({ path: path.join(OUT, 'e17-shop-record.png'), fullPage: true });
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('E-18 перевод в Стереодело из карточки: новый код, этикетка в очереди, старая наклейка в сканере ведёт на новую', async () => {
  const c = new Client(srv.base); await c.login('roman');
  const r = (await c.post('/api/records', { artist: 'Перевод', album: 'Тест', price: 900, qty: 2, condition: 'VG/VG' })).data;
  const { ctx, page, errors } = await loggedIn();
  await page.evaluate(() => { localStorage.setItem('labels', '[]'); localStorage.setItem('basket', '[]'); localStorage.setItem('basket-op', JSON.stringify('sale')); });
  await page.goto(srv.base + '/#/r/' + r.id);
  await page.click('#b-transfer');
  await page.click('.dlg button[type=submit]');
  await page.waitForFunction((old: string) => /#\/r\/SD/.test(location.hash) && !location.hash.includes(old), r.id);
  const to = decodeURIComponent((await page.evaluate(() => location.hash)).split('/')[2]);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('labels') || '[]'))).toEqual([to]);
  expect((await c.get('/api/records/' + to)).data.qty).toBe(2);
  await page.goto(srv.base + '/#/r/' + r.id);
  await page.waitForSelector('.warn a[href="#/r/' + to + '"]');
  await page.goto(srv.base + '/#/scan');
  const input = page.locator('form input[name=code]');
  await input.fill(r.id); await input.press('Enter');
  await page.waitForSelector('.bk-item');
  expect(await page.textContent('.bk-item')).toContain(to);
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('E-19 «+ Мелодия» в сканере: строки с ценой без кода, продажа одним чеком', async () => {
  const c = new Client(srv.base); await c.login('roman');
  const r = (await c.post('/api/records', { artist: 'С Мелодией', album: 'Тест', price: 1000, qty: 1, condition: 'VG/VG' })).data;
  const { ctx, page, errors } = await loggedIn();
  await page.evaluate(() => { localStorage.setItem('basket', '[]'); localStorage.setItem('basket-op', JSON.stringify('receipt')); });
  await page.goto(srv.base + '/#/scan');
  const input = page.locator('form input[name=code]');
  await input.fill(r.id); await input.press('Enter');
  await page.waitForSelector('.bk-item');
  await page.click('#mel-add');   // режим сам переключается на продажу, курсор в цене
  await page.keyboard.type('300');
  await page.click('#mel-add');
  await page.keyboard.type('450');
  expect(await page.locator('.bk-item.free').count()).toBe(2);
  await page.waitForFunction(() => /на 1\s?750/.test(document.querySelector('#bk-go')?.textContent || ''));
  await page.screenshot({ path: path.join(OUT, 'scan-melodiya.png'), fullPage: true });
  await page.click('#bk-go');
  await page.waitForSelector('.last-rc');
  const lr = await page.evaluate(() => JSON.parse(localStorage.getItem('last-receipt') || 'null'));
  const rc = (await c.get('/api/receipts/' + lr.key)).data;
  expect(rc.total.sum).toBe(1750);
  expect(rc.items.filter((x: any) => x.artist === 'Мелодия').map((x: any) => x.price).sort()).toEqual([300, 450]);
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('E-20 продавец: каталог и сканер, без прихода, правок, Discogs и ревизии', async () => {
  const c = new Client(srv.base); await c.login('roman');
  await c.post('/api/users', { login: 'katya', name: 'Катя', password: 'secret123', role: 'cashier' });
  const r = (await c.post('/api/records', { artist: 'Для продавца', album: 'Тест', price: 800, qty: 2, condition: 'VG/VG' })).data;
  const { ctx, page, errors } = await loggedIn({}, 'katya');
  await page.goto(srv.base + '/#/r/' + r.id);
  await page.waitForSelector('#b-sale');
  expect(await page.locator('#b-in, #more-act, a[href$="/edit"], #b-copy, #b-label').count()).toBe(0);
  expect(await page.isVisible('#tabs [data-tab=stock]')).toBe(false);
  expect(await page.isVisible('#tabs [data-tab=discogs]')).toBe(false);
  await page.goto(srv.base + '/#/stock');
  await page.waitForFunction(() => location.hash === '#/');
  await page.goto(srv.base + '/#/scan');
  await page.waitForSelector('#mel-add');
  const input = page.locator('form input[name=code]');
  await input.fill(r.id); await input.press('Enter');
  await page.waitForSelector('.bk-item');
  expect(await page.locator('#bk-op, #bk-labels').count()).toBe(0);
  await page.screenshot({ path: path.join(OUT, 'scan-cashier.png'), fullPage: true });
  await page.click('#bk-go');
  await page.waitForSelector('.last-rc');
  expect((await c.get('/api/records/' + r.id)).data.qty).toBe(1);
  await page.goto(srv.base + '/#/more');
  await page.waitForSelector('#logout');
  const menu = await page.textContent('#view');
  expect(menu).toMatch(/Продавец/); expect(menu).not.toMatch(/Отчёты|Журнал|Ящики|Добавить пластинку/);
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('E-21 бронь с сайта: значок на вкладке «Заказы», карточка заказа с ящиком, «Выдать» записывает продажу', async () => {
  const c = new Client(srv.base); await c.login('roman');
  const r = (await c.post('/api/records', { artist: 'Заказ', album: 'С сайта', price: 2100, qty: 1, box: '1', condition: 'NM/NM' })).data;
  const shopBase = `http://127.0.0.1:${SHOP_PORT}`;
  const id = crypto.randomUUID();
  const res = await fetch(shopBase + '/api/shop/orders', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({
    id, items: [{ id: r.id }], name: 'Покупатель', phone: '+79001112233', contact: 'telegram', consent: true,
  }) });
  expect(res.status).toBe(200);
  const { ctx, page, errors } = await loggedIn();
  await page.waitForFunction(() => document.getElementById('orders-badge')?.textContent === '1');
  expect(await page.isVisible('#tabs [data-tab=discogs]')).toBe(false);
  await page.click('#tabs [data-tab=orders]');
  await page.waitForSelector('.ord-list a');
  await page.click('.ord-list a');
  await page.waitForSelector('#o-done');
  const text = await page.textContent('#view');
  expect(text).toMatch(/Самовывоз из магазина/); expect(text).toMatch(/Ящик 1|, 1,/); expect(text).toMatch(/Отложен, ждёт покупателя/); expect(text).toMatch(/Оплата — в магазине при выдаче/);
  expect(text).not.toMatch(/не оплат/i);
  await page.screenshot({ path: path.join(OUT, 'e21-order.png'), fullPage: true });
  await page.click('#o-done');
  await page.click('.dlg button[type=submit]');
  await page.waitForSelector('.ord-st.done');
  expect((await c.get('/api/records/' + r.id)).data.qty).toBe(0);
  const sale = (await c.get('/api/records/' + r.id)).data.movements.find((m: any) => m.kind === 'sale');
  expect(sale).toMatchObject({ source: 'site', price: 2100 });
  await page.waitForFunction(() => document.getElementById('orders-badge')?.classList.contains('hidden'));
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('E-22 интерфейс iOS: 4 вкладки, «+» в навигационной панели, ревизия в «Ещё», без «Привязки Discogs»; снимки', async () => {
  const c = new Client(srv.base); await c.login('roman');
  for (const [artist, album, price] of [['Кино', 'Группа крови', 4200], ['Аквариум', 'Радио Африка', 2500], ['Miles Davis', 'Kind of Blue', 5600]] as const)
    await c.post('/api/records', { artist, album, price, qty: 1, box: '1', condition: 'VG+/VG' });
  for (const scheme of ['light', 'dark'] as const) {
    const { ctx, page, errors } = await loggedIn({ colorScheme: scheme });
    expect(await page.locator('#tabs a').count()).toBe(4);
    expect(await page.locator('#tabs a span').allTextContents()).toEqual(['Каталог', 'Заказы', 'Сканер', 'Ещё']);
    // «+» — на одной строке с заголовком «Каталог», с отступом до поиска
    const plus = (await page.locator('#add-rec').boundingBox())!;
    const title = (await page.locator('.lt-row h1').boundingBox())!;
    const search = (await page.locator('#q').boundingBox())!;
    expect(Math.abs((plus.y + plus.height / 2) - (title.y + title.height / 2))).toBeLessThan(6);
    expect(plus.x).toBeGreaterThan(title.x + title.width);
    expect(search.y - (plus.y + plus.height)).toBeGreaterThanOrEqual(16);
    expect(await page.locator('#nav-back.hidden').count()).toBe(1);
    await page.screenshot({ path: path.join(OUT, `ios-${scheme}-catalog.png`) });
    await page.click('#list li a.item');
    await page.waitForSelector('#nav-back:not(.hidden)');
    await page.screenshot({ path: path.join(OUT, `ios-${scheme}-record.png`), fullPage: true });
    await page.click('#nav-back');
    await page.waitForSelector('#q');
    await page.click('#tabs [data-tab=more]');
    await page.waitForSelector('a[href="#/stock"]');
    expect(await page.locator('a[href="#/discogs"]').count()).toBe(0);
    await page.screenshot({ path: path.join(OUT, `ios-${scheme}-more.png`), fullPage: true });
    await page.click('a[href="#/stock"]');
    await page.waitForFunction(() => location.hash === '#/stock');
    await page.click('#tabs [data-tab=scan]');
    await page.waitForSelector('#mel-add');
    await page.screenshot({ path: path.join(OUT, `ios-${scheme}-scan.png`) });
    await page.goto(srv.base + '/#/new');
    await page.waitForSelector('form');
    await page.screenshot({ path: path.join(OUT, `ios-${scheme}-new.png`), fullPage: true });
    expect(errors).toEqual([]);
    await ctx.close();
  }
});

function fakeVideo() {
  const y4m = path.join(OUT, 'label.y4m');
  if (!fs.existsSync(y4m)) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-loop', '1', '-i', path.join(OUT, 'label.png'), '-t', '3', '-r', '15',
    '-vf', 'scale=900:-1,pad=1280:720:(ow-iw)/2:(oh-ih)/2:white', '-pix_fmt', 'yuv420p', y4m]);
  return y4m;
}

test.skipIf(skip)('E-03 камера: этикетка в кадре распознаётся (ZXing, как на iPhone), время до попадания в накопитель', async () => {
  const cam = await pw!.chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${fakeVideo()}`] });
  try {
    const { page } = await loggedIn({ permissions: ['camera'] }, 'roman', cam);
    await page.evaluate(() => localStorage.removeItem('basket'));
    const t0 = Date.now();
    await page.goto(srv.base + '/#/scan');
    await page.waitForSelector('.bk-item', { timeout: 20000 });
    const ms = Date.now() - t0;
    console.log(`E-03: от открытия сканера до пластинки в накопителе ${ms} мс`);
    expect(await page.textContent('.bk-item')).toMatch(/Аквариум/);
    expect(ms).toBeLessThan(10000);
  } finally { await cam.close(); }
});

test.skipIf(skip)('E-08 ZXing с настройками приложения читает живые кадры камеры', async () => {
  const cam = await pw!.chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${fakeVideo()}`] });
  try {
    const { page } = await loggedIn({ permissions: ['camera'] }, 'roman', cam);
    await page.evaluate(() => { location.hash = '#/scan'; });
    await page.waitForFunction(() => { const v = document.querySelector('#cam video') as HTMLVideoElement | null; return !!v && v.videoWidth > 0 && !v.paused && !!(window as any).ZXing; }, null, { timeout: 15000 });
    const r = await page.evaluate(() => {
      const Z = (window as any).ZXing, v = document.querySelector('#cam video');
      const h = new Map(); h.set(Z.DecodeHintType.POSSIBLE_FORMATS, ['CODE_128', 'EAN_13', 'EAN_8', 'UPC_A', 'UPC_E'].map(f => Z.BarcodeFormat[f]));
      const rd = new Z.BrowserMultiFormatReader(h, 150); let ok = 0; const t0 = performance.now();
      for (let i = 0; i < 6; i++) { try { if (rd.decode(v).getText() === 'KN000001') ok++; } catch { /* нет кода в кадре */ } }
      return { ok, msPerFrame: Math.round((performance.now() - t0) / 6) };
    });
    console.log(`E-08: распознано ${r.ok}/6 кадров, ${r.msPerFrame} мс на кадр`);
    expect(r.ok).toBeGreaterThanOrEqual(1);
  } finally { await cam.close(); }
});

test.skipIf(skip)('E-04 XSS: данные из базы выводятся как текст', async () => {
  const { ctx, page } = await loggedIn();
  await page.fill('#q', 'onerror');
  await page.waitForFunction(() => document.querySelector('#list')!.textContent!.includes('onerror'));
  await page.goto(srv.base + '/#/r/KN000002');
  await page.waitForSelector('h1');
  expect(await page.evaluate(() => (window as any).__xss)).toBeUndefined();
  expect(await page.textContent('h1')).toMatch(/<img src=x/);
  await ctx.close();
});

test.skipIf(skip)('E-05 экраны помещаются в ширину телефона 390 px; нарушений CSP нет', async () => {
  const { ctx, page, errors } = await loggedIn();
  const csp: string[] = [];
  page.on('console', (m: any) => { if (/Content Security Policy|Refused to/.test(m.text())) csp.push(m.text()); });
  const wide: string[] = [];
  for (const r of ['/', '/scan', '/r/KN000001', '/r/KN000001/edit', '/stock', '/discogs', '/more', '/journal', '/sales', '/moves', '/labels', '/import', '/users', '/new', '/password', '/boxes', '/transfer', '/shop']) {
    await page.goto(srv.base + '/#' + r);
    await page.waitForTimeout(400);
    const w = await page.evaluate(() => document.documentElement.scrollWidth);
    if (w > 392) wide.push(`${r}: ${w}px`);
  }
  expect(wide).toEqual([]);
  expect(csp).toEqual([]);
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('E-06 нет сети: продавец видит понятную ошибку по-русски, накопитель не теряется', async () => {
  const { ctx, page } = await loggedIn();
  await page.goto(srv.base + '/#/scan');
  const input = page.locator('form input[name=code]');
  await input.fill('KN000001'); await input.press('Enter');
  await page.waitForSelector('.bk-item');
  await ctx.setOffline(true);
  await page.click('#bk-go');
  await page.waitForSelector('#toast.show', { timeout: 10000 });
  const msg = await page.textContent('#toast');
  expect(await page.locator('.bk-item').count()).toBe(1);
  expect(msg).toMatch(/Нет связи с сервером.*не задвоится/);
  expect(await page.isVisible('#netbar')).toBe(true);
  await ctx.setOffline(false);
  await ctx.close();
});

test.skipIf(skip)('E-09 без сети приложение открывается заново, каталог и поиск работают из памяти телефона', async () => {
  const { ctx, page, errors } = await loggedIn();
  await page.waitForFunction(async () => !!(await navigator.serviceWorker?.getRegistration())?.active, null, { timeout: 10000 });
  await page.reload();
  await page.waitForSelector('#list li');
  await ctx.setOffline(true);
  await page.reload();
  await page.waitForSelector('#list li', { timeout: 10000 });
  await page.fill('#q', 'табу');
  await page.waitForFunction(() => document.querySelector('#list')!.textContent!.includes('Аквариум'), null, { timeout: 5000 });
  expect(errors).toEqual([]);
  expect(await page.isVisible('#netbar')).toBe(true);
  await page.goto(srv.base + '/#/r/KN000001');
  await page.waitForSelector('h1');
  expect(await page.textContent('#view')).toMatch(/Нет связи с сервером/);
  expect(await page.textContent('h1')).toBe('Аквариум');
  await ctx.setOffline(false);
  await ctx.close();
});

test.skipIf(skip)('E-10 диалоги вместо confirm/prompt: исправление количества', async () => {
  const { ctx, page } = await loggedIn();
  let nativeDialog = false;
  page.on('dialog', (d: any) => { nativeDialog = true; d.dismiss(); });
  await page.goto(srv.base + '/#/r/SD000001');
  await page.click('#b-fix');
  await page.waitForSelector('.dlg input');
  await page.fill('.dlg input', '4');
  await page.click('.dlg button[type=submit]');
  await page.waitForFunction(() => document.querySelector('.qty-num')?.textContent === '4');
  expect(nativeDialog).toBe(false);
  await ctx.close();
});

test.skipIf(skip)('E-11 продавец не видит импорта и сотрудников; применить ревизию может только владелец', async () => {
  const { ctx, page } = await loggedIn({}, 'masha');
  await page.goto(srv.base + '/#/more');
  await page.waitForSelector('#logout');
  const menu = await page.textContent('#view');
  expect(menu).not.toMatch(/Импорт из Excel/); expect(menu).not.toMatch(/Сотрудники/);
  expect(menu).toMatch(/Сотрудник/);
  await page.goto(srv.base + '/#/stock');
  await page.click('#st-go');
  await page.waitForSelector('#cam');
  const url = page.url();
  await page.goto(url.replace(/#\/stock\/(.+)$/, '#/stock/$1/report'));
  await page.waitForSelector('.stats');
  expect(await page.textContent('#view')).toMatch(/Применить или отменить ревизию может владелец/);
  expect(await page.locator('#apply').count()).toBe(0);
  await ctx.close();
});

test.skipIf(skip)('E-07 без камеры — подсказка вводить код вручную', async () => {
  const { ctx, page } = await loggedIn();
  await page.goto(srv.base + '/#/scan');
  await page.waitForSelector('#cam .msg:not(.hidden)', { timeout: 10000 });
  expect(await page.textContent('#cam .msg')).toMatch(/Введите код вручную/);
  await ctx.close();
});

test.skipIf(skip)('E-23 склад на домене витрины: /sklad/ — вход, продажа, Excel, офлайн; витрина в корне не затронута', async () => {
  const shop = `http://127.0.0.1:${SHOP_PORT}`;
  const ctx = await browser.newContext(PHONE);
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e: unknown) => errors.push(String(e)));
  page.on('console', (m: any) => { if (m.type() === 'error' && !/401|Failed to load resource/.test(m.text())) errors.push(m.text()); });
  await page.goto(shop + '/sklad');                                   // без косой черты — переадресация
  expect(new URL(page.url()).pathname).toBe('/sklad/');
  await page.fill('#login [name=login]', 'roman');
  await page.fill('#login [name=password]', 'secret123');
  await page.click('#login button');
  await page.waitForSelector('#list li');
  // продажа через сканер
  await page.goto(shop + '/sklad/#/scan');
  const input = page.locator('form input[name=code]');
  await input.fill('KN000001'); await input.press('Enter');
  await page.waitForSelector('.bk-item');
  // ссылки на выгрузку — внутри /sklad/
  await page.goto(shop + '/sklad/#/more');
  const xl = await page.locator('a[download]').first().evaluate((a: HTMLAnchorElement) => a.href);
  expect(new URL(xl).pathname).toBe('/sklad/api/export.xlsx');
  expect((await page.request.get(xl)).status()).toBe(200);
  // офлайн-оболочка: service worker только для /sklad/
  await page.waitForFunction(async () => !!(await navigator.serviceWorker?.getRegistration())?.active, null, { timeout: 10000 });
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())!.scope)).toBe(shop + '/sklad/');
  await page.goto(shop + '/sklad/');
  await page.waitForSelector('#list li');
  await ctx.setOffline(true);
  await page.reload();
  await page.waitForSelector('#list li', { timeout: 10000 });
  await ctx.setOffline(false);
  // витрина в корне — своя страница, service worker склада её не обслуживает
  await page.goto(shop + '/');
  await page.waitForSelector('.ks, #app *', { timeout: 10000 });
  expect(await page.title()).toMatch(/Канавка/);
  expect(await page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(false);
  expect(await page.locator('#login').count()).toBe(0);
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('E-24 «Мелодия» — в обычном добавлении: каталожный номер латиницей → издание → ориентир цены и Мешок → карточка; в «Ещё» отдельного пункта нет', { timeout: 60000 }, async () => {
  const { ctx, page, errors } = await loggedIn();
  await page.click('#tabs [data-tab=more]');
  await page.waitForSelector('a[href="#/password"]');   // экран «Ещё» нарисован целиком
  expect(await page.locator('a[href="#/mel"]').count()).toBe(0);
  await page.goto(srv.base + '/#/new');
  // как набирают на телефоне: латинская C и обычный дефис
  await page.fill('#nd-cat', 'c60-12345-6');
  // под нагрузкой (все проверки сразу) Discogs-клиент сервера может попросить подождать — как человек, жмём ещё раз
  for (let i = 0; i < 4; i++) {
    await page.press('#nd-cat', 'Enter');
    await page.waitForSelector('#nd-res .cand, #nd-res .bad', { timeout: 10000 });
    if (await page.locator('#nd-res .cand').count()) break;
    await page.waitForTimeout(2000);
  }
  expect(await page.$$eval('#nd-res .cand', (bs: any[]) => bs.map(b => b.dataset.id))).toEqual(['556', '555']);
  await page.click('#nd-res .cand[data-id="555"]');
  await page.waitForSelector('#nd-linked .result');
  expect(await page.textContent('#nd-price')).toMatch(/Discogs: от \$3\.20, 41 в продаже · в коллекциях 310, хотят 12/);
  expect(await page.getAttribute('#nd-linked a[href*="meshok.net"]', 'href')).toBe('https://meshok.net/listing?search=c60-12345-6');
  expect(await page.inputValue('#edit [name=releaseId]')).toBe('555');
  await page.fill('#edit [name=price]', '700');
  await page.click('#ed-rec [data-v="VG+"]'); await page.click('#ed-slv [data-v="VG"]');
  await page.screenshot({ path: path.join(OUT, 'new-melodiya.png'), fullPage: true });
  await page.click('#ed-go');
  await page.waitForFunction(() => /#\/r\//.test(location.hash));
  const id = decodeURIComponent((await page.evaluate(() => location.hash)).split('/')[2]);
  const c = new Client(srv.base); await c.login('roman');
  expect((await c.get('/api/records/' + id)).data).toMatchObject({ discogs_id: 555, price: 700, artist: 'Муслим Магомаев', condition: 'VG+/VG' });
  // старый адрес экрана — просто каталог
  await page.goto(srv.base + '/#/mel');
  await page.waitForTimeout(300);
  expect(await page.locator('#mel-catno').count()).toBe(0);
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('E-25 закупка в карточке и форме, «+ Кассета», скидка на чек, прибыль в отчёте; продавец закупку не видит', async () => {
  const c = new Client(srv.base); await c.login('roman');
  const { ctx, page, errors } = await loggedIn();
  // новая пластинка с закупкой через форму
  await page.goto(srv.base + '/#/new');
  await page.waitForSelector('#edit');
  await page.fill('#edit [name=artist]', 'Наценка');
  await page.fill('#edit [name=album]', 'Тест');
  await page.click('#ed-rec [data-v="NM"]'); await page.click('#ed-slv [data-v="VG+"]');
  await page.fill('#edit [name=price]', '2000');
  await page.fill('#edit [name=cost]', 'дорого');
  await page.click('#ed-go');
  expect(await page.getAttribute('#edit [name=cost]', 'class')).toMatch(/invalid/);
  await page.fill('#edit [name=cost]', '700');
  await page.click('#ed-go');
  await page.waitForSelector('dl.kv');
  expect(await page.textContent('dl.kv')).toMatch(/Закупка700 ₽, с продажи 1\s300 ₽/);
  const id = decodeURIComponent(page.url().split('#/r/')[1]);
  // сканер: пластинка, кассета, скидка 10%
  await page.goto(srv.base + '/#/scan');
  const input = page.locator('form input[name=code]');
  await input.fill(id); await input.press('Enter');
  await page.waitForSelector('.bk-item');
  await page.click('#cas-add');
  await page.waitForFunction(() => document.querySelectorAll('.bk-item').length === 2);
  expect(await page.textContent('.bk-item.free')).toMatch(/Кассета/);
  expect(await page.textContent('.bk-item.free .cover')).toBe('К');
  expect(await page.evaluate(() => (document.activeElement as HTMLElement)?.dataset.price)).toBe('0');
  await page.fill('[data-price="0"]', '300');
  expect(await page.textContent('#bk-go')).toMatch(/Продать 2 шт\. на 2\s300 ₽/);
  await page.fill('#bk-disc', '10');
  expect(await page.textContent('#bk-go')).toMatch(/Продать 2 шт\. на 2\s070 ₽ \(скидка 10%\)/);
  expect(await page.textContent('#bk-disc-line')).toMatch(/2\s300 ₽ − 10% = 2\s070 ₽, скидка 230 ₽/);
  await page.fill('#bk-disc', '5%');
  expect(await page.inputValue('#bk-disc')).toBe('5');
  await page.fill('#bk-disc', '10');
  await page.screenshot({ path: path.join(OUT, 'e25-discount.png'), fullPage: true });
  await page.click('#bk-go');
  await page.waitForSelector('.last-rc');
  expect(await page.textContent('.last-rc')).toMatch(/скидка 10%/);
  await page.click('.last-rc');
  await page.waitForSelector('h1:has-text("Чек от")');
  const rc = await page.textContent('#view');
  expect(rc).toMatch(/Скидка на чек 10%/); expect(rc).toMatch(/без скидки было бы 2\s300 ₽/); expect(rc).toMatch(/Кассета/); expect(rc).toMatch(/2\s070 ₽/);
  expect((await page.$$eval('s.muted', (xs: any[]) => xs.map(x => x.textContent))).join(' | ')).toMatch(/^300 ₽ \| 2\s000 ₽$|^2\s000 ₽ \| 300 ₽$/);
  await page.screenshot({ path: path.join(OUT, 'e25-receipt.png'), fullPage: true });
  // скидка после продажи сбрасывается
  await page.goto(srv.base + '/#/scan');
  await page.click('#mel-add');
  await page.waitForSelector('#bk-disc');
  expect(await page.inputValue('#bk-disc')).toBe('');
  await page.click('#bk-reset');
  // отчёт: прибыль по пластинке с закупкой (1800 − 700), кассета — без закупки
  await page.goto(srv.base + '/#/sales');
  await page.click('#sp [data-v=week]');
  await page.waitForSelector('.mv');
  const rep = await page.textContent('#rp');
  expect(rep).toMatch(/Прибыль1\s100 ₽/);
  expect(rep).toMatch(/Без цены закупки — \d+ шт\./);
  expect(errors).toEqual([]);
  await ctx.close();
  // продавец: карточка без закупки
  await c.post('/api/users', { login: 'olya', name: 'Оля', password: 'secret123', role: 'cashier' });
  const k = await loggedIn({}, 'olya');
  await k.page.goto(srv.base + '/#/r/' + encodeURIComponent(id));
  await k.page.waitForSelector('dl.kv');
  expect(await k.page.textContent('dl.kv')).not.toMatch(/Закупка/);
  expect(await k.page.textContent('#view')).not.toMatch(/700 ₽/);
  await k.page.goto(srv.base + '/#/scan');
  expect(await k.page.locator('#cas-add').count()).toBe(1);
  await k.ctx.close();
});

test.skipIf(skip)('E-26 «Витрина для покупателей»: код Метрики целиком, файл Яндекс Вебмастера, тег Google → сохраняются коды; сайт отдаёт файл и теги', async () => {
  const { ctx, page, errors } = await loggedIn();
  await page.goto(srv.base + '/#/shop');
  await page.waitForSelector('#ss-sum');
  // разделы свёрнуты: открываем из сводки
  await page.click('#ss-sum [data-go="shop"]');
  await page.fill('#ss [name=url]', 'https://kanavka.store');
  await page.click('#ss-sum [data-go="seo"]');
  await page.fill('#ss [name=metrika]', `<script type="text/javascript">(function(m,e,t,r,i,k,a){})(window, document,'script','https://mc.yandex.ru/metrika/tag.js?id=114146086', 'ym'); ym(114146086, 'init', {ssr:true, webvisor:true});</script>`);
  await page.fill('#ss [name=ya_verify]', 'yandex_9f3f134bdd34b7b4.html');
  await page.fill('#ss [name=g_verify]', '<meta name="google-site-verification" content="Gq1-AbCdEfGh_123" />');
  await page.click('#ss-go');
  await page.waitForFunction(() => (document.querySelector('#ss [name=metrika]') as HTMLInputElement)?.value === '114146086');
  expect(await page.locator('#ss-seo[open]').count(), 'открытый раздел остаётся открытым после сохранения').toBe(1);
  expect(await page.inputValue('#ss [name=ya_verify]')).toBe('9f3f134bdd34b7b4');
  expect(await page.inputValue('#ss [name=g_verify]')).toBe('Gq1-AbCdEfGh_123');
  expect(await page.getAttribute('#ss a[href$="yandex_9f3f134bdd34b7b4.html"]', 'href')).toBe('https://kanavka.store/yandex_9f3f134bdd34b7b4.html');
  await page.screenshot({ path: path.join(OUT, 'shop-settings-seo.png'), fullPage: true });
  const shopBase = `http://127.0.0.1:${SHOP_PORT}`;
  const file = await fetch(shopBase + '/yandex_9f3f134bdd34b7b4.html');
  expect(file.status).toBe(200);
  expect(await file.text()).toMatch('Verification: 9f3f134bdd34b7b4');
  const home = await (await fetch(shopBase + '/')).text();
  expect(home).toMatch('<meta name="yandex-verification" content="9f3f134bdd34b7b4">');
  expect(home).toMatch('<meta name="google-site-verification" content="Gq1-AbCdEfGh_123">');
  expect(errors).toEqual([]);
  await ctx.close();
});

/** картинка PNG «с камеры» для проверки загрузки фото: телефон сам уменьшит её до JPEG */
function png(w: number, h: number): Buffer {
  const zlib = require('node:zlib');
  const chunk = (type: string, data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0); return Buffer.concat([len, td, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * (w * 3 + 1) + 1 + x * 3; raw[i] = (x * 7 + y * 3) & 255; raw[i + 1] = (x ^ y) & 255; raw[i + 2] = (y * 5) & 255; }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const shopPost = async (url: string, body: unknown) => {
  const r = await fetch(`http://127.0.0.1:${SHOP_PORT}${url}`, { method: 'POST', headers: { 'content-type': 'text/plain;charset=UTF-8' }, body: JSON.stringify(body) });
  return { status: r.status, data: await r.json() as any };
};

test.skipIf(skip)('E-27 настройки витрины: сводка по разделам, переключатели функций, подсказка чего не хватает; всё помещается в ширину телефона', { timeout: 60000 }, async () => {
  const { ctx, page, errors } = await loggedIn();
  await page.goto(srv.base + '/#/shop');
  await page.waitForSelector('#ss-sum');
  expect(await page.$$eval('#ss-sum li a > span:first-child', (xs: any[]) => xs.map(x => x.textContent))).toEqual(['Магазин', 'Каталог', 'Отзывы из 2ГИС', 'Заказы и оплата', 'Доставка', 'Подарочный сертификат', 'Письма покупателю', 'Покупаем пластинки', 'Авито', 'Поисковики и статистика']);
  expect(await page.textContent('#ss-sum [data-go="pay"] .ss-st')).toBe('Выключено');
  expect(await page.locator('.ss-sec[open]').count(), 'после входа разделы свёрнуты (кроме открытых раньше)').toBeLessThanOrEqual(2);
  expect(await page.textContent('#ss')).not.toMatch(/Тильд/);
  // оплата без ссылки QR — понятная ошибка, ничего не сохранилось
  await page.click('#ss-sum [data-go="pay"]');
  await page.check('#ss [name=on_pay]');
  await page.click('#ss-go');
  await page.waitForSelector('.toast.show');
  expect(await page.textContent('.toast')).toMatch(/вставьте ссылку QR Канавки/);
  await page.fill('#ss [name=pay_kn]', 'https://qr.nspk.ru/KANAVKA');
  await page.fill('#ss [name=pay_sd]', 'https://qr.nspk.ru/STEREODELO');
  await page.check('#ss [name=on_pickup_discount]');
  await page.click('#ss-sum [data-go="delivery"]');
  await page.check('#ss [name=on_courier]');
  await page.check('#ss [name=on_ozon]');
  await page.fill('#ss [name=courier_price]', '350');
  await page.click('#ss-sum [data-go="cert"]');
  await page.check('#ss [name=on_cert]');
  await page.click('#ss-sum [data-go="catalog"]');
  await page.check('#ss [name=on_pins]');
  await page.fill('#ss [name=pins]', 'kn000001');
  await page.dispatchEvent('#ss [name=pins]', 'change');
  expect(await page.inputValue('#ss [name=pins]')).toBe('KN000001');
  await page.check('#ss [name=on_photos]');
  await page.click('#ss-go');
  await page.waitForFunction(() => document.querySelector('#ss-sum [data-go="pay"] .ss-st')?.textContent === 'Включено');
  expect(await page.$$eval('#ss-sum .ss-st', (xs: any[]) => xs.map(x => x.textContent))).toEqual(expect.arrayContaining(['Включено', 'Выключено']));
  expect(await page.textContent('#ss-sum [data-go="delivery"] .ss-st')).toBe('Включено');
  expect(await page.textContent('.ss-pins')).toMatch(/KN000001 — /);
  expect(await page.inputValue('#ss [name=courier_price]')).toBe('350');
  expect(await page.inputValue('#ss [name=free_from]')).toBe('3');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(392);
  await page.screenshot({ path: path.join(OUT, 'shop-settings-v3.png'), fullPage: true });
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('E-28 заказ с оплатой по QR на складе: «Оплата получена» → трек-номер → «Отправлен»; сертификат — код после оплаты; оплата сертификатом в сканере', { timeout: 90000 }, async () => {
  const c = new Client(srv.base); await c.login('roman');
  const a = (await c.post('/api/records', { artist: 'Оплата', album: 'По QR', price: 1000, qty: 3, condition: 'VG/VG' })).data;
  const id1 = crypto.randomUUID(), id2 = crypto.randomUUID();
  const o1 = await shopPost('/api/shop/orders', { id: id1, items: [{ id: a.id, qty: 2 }], name: 'Ольга', phone: '+7 900 700-10-10', contact: 'phone', delivery: 'courier', address: 'Томск, Кирова 5', consent: true });
  expect(o1.data).toMatchObject({ pay_mode: 'qr', total: 2350, delivery_cost: 350 });
  await shopPost(`/api/shop/orders/${id1}/claim`, {});
  const o2 = await shopPost('/api/shop/orders', { id: id2, items: [{ id: 'CERT:2500' }], name: 'Пётр', phone: '+7 900 700-20-20', contact: 'phone', consent: true });
  expect(o2.data).toMatchObject({ pay_mode: 'qr', total: 2500, delivery: 'digital' });
  const { ctx, page, errors } = await loggedIn();
  await page.goto(srv.base + '/#/orders/' + id1);
  await page.waitForSelector('#o-paid');
  expect(await page.textContent('.ord-st')).toBe('Покупатель сообщил об оплате');
  expect(await page.textContent('#o-note')).toMatch(/нажал «Я оплатил».*Проверьте поступление в банке/s);
  expect(await page.textContent('#o-sum')).toMatch(/Доставка\s*350\s₽.*Итого\s*2\s350\s₽/s);
  expect(await page.locator('#o-done').count(), 'доставку не отправляют до оплаты').toBe(0);
  await page.screenshot({ path: path.join(OUT, 'order-qr-claimed.png'), fullPage: true });
  await page.click('#o-paid');
  await page.click('.dlg button[type=submit]');
  await page.waitForSelector('#o-track');
  expect(await page.textContent('.ord-st')).toBe('Оплачен');
  await page.fill('#o-track', 'OZ-555');
  expect(await page.textContent('#o-done')).toMatch(/^Отправлен и записать продажу/);
  await page.click('#o-done');
  await page.click('.dlg button[type=submit]');
  await page.waitForFunction(() => /Трек-номер:\s*OZ-555/.test(document.querySelector('#view')?.textContent || ''));
  expect((await c.get('/api/records/' + a.id)).data.qty).toBe(1);
  // сертификат: код появляется после подтверждения оплаты, заказ закрывается сам
  await page.goto(srv.base + '/#/orders/' + id2);
  await page.waitForSelector('#o-paid');
  expect(await page.textContent('.ord-items')).toMatch(/Код появится после «Оплата получена»/);
  await page.click('#o-paid');
  await page.click('.dlg button[type=submit]');
  await page.waitForFunction(() => /Код:\s*[A-Z2-9]{4}-/.test(document.querySelector('.ord-items')?.textContent || ''));
  const code = /Код:\s*([A-Z2-9-]{14})/.exec(await page.textContent('.ord-items'))![1];
  expect(await page.locator('#o-paid, #o-done').count()).toBe(0);
  // «Сертификаты»: проверка кода и продажа в магазине
  await page.goto(srv.base + '/#/certs');
  await page.waitForSelector('#ce-code');
  await page.fill('#ce-code', code.replace(/-/g, '').toLowerCase());
  await page.press('#ce-code', 'Enter');
  await page.waitForSelector('#ce-found');
  expect(await page.textContent('#ce-found')).toMatch(/не использован.*Номинал 2\s500\s₽/s);
  await page.click('#ce-new [data-step="1"]');
  expect(await page.inputValue('#ce-nom')).toBe('2500');
  await page.click('#ce-issue');
  await page.click('.dlg button[type=submit]');
  await page.waitForFunction(() => /Всего выпущено: 2/.test(document.querySelector('#ce-total')?.textContent || ''));
  await page.screenshot({ path: path.join(OUT, 'certs.png'), fullPage: true });
  // сканер: продажа «Мелодии» за 700 ₽, оплата сертификатом
  await page.evaluate(() => { localStorage.setItem('basket', '[]'); localStorage.setItem('basket-op', JSON.stringify('sale')); });
  await page.goto(srv.base + '/#/scan');
  await page.waitForSelector('#mel-add');
  await page.click('#mel-add');
  await page.fill('[data-price="0"]', '700');
  await page.click('#bk-cert-box summary');
  await page.fill('#bk-cert', 'AAAABBBBCCCC');
  await page.waitForFunction(() => /не найден/.test(document.querySelector('#bk-cert-line')?.textContent || ''));
  expect(await page.isDisabled('#bk-go'), 'с неверным кодом продать нельзя').toBe(true);
  await page.fill('#bk-cert', code);
  await page.waitForFunction(() => /Остаток 2\s500\s₽: спишем 700\s₽, доплата не нужна/.test(document.querySelector('#bk-cert-line')?.textContent || ''));
  await page.screenshot({ path: path.join(OUT, 'scan-cert.png'), fullPage: true });
  await page.click('#bk-go');
  // ждём именно сообщение о продаже: раньше могло ещё висеть «Сертификат выпущен»
  await page.waitForFunction(() => /Сертификатом/.test(document.querySelector('.toast.show')?.textContent || ''));
  expect(await page.textContent('.toast')).toMatch(/Сертификатом 700\s₽, к доплате 0\s₽; на сертификате осталось 1\s800\s₽/);
  expect((await c.get('/api/certs/' + code.replace(/-/g, ''))).data.balance).toBe(1800);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(392);
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('E-29 свои фото в карточке: снимок уменьшается на телефоне, до трёх штук, удаление; на сайте — вместо обложки', { timeout: 60000 }, async () => {
  const c = new Client(srv.base); await c.login('roman');
  const r = (await c.post('/api/records', { artist: 'Фото', album: 'Экземпляр', price: 900, qty: 1, condition: 'VG/VG' })).data;
  const { ctx, page, errors } = await loggedIn();
  await page.goto(srv.base + '/#/r/' + r.id);
  await page.waitForSelector('#ph-add');
  await page.setInputFiles('#ph-file', { name: 'камера.png', mimeType: 'image/png', buffer: png(2400, 1800) });
  await page.waitForSelector('#ph .ph-grid figure img');
  const card = (await c.get('/api/records/' + r.id)).data;
  expect(card.photos).toHaveLength(1);
  // миниатюра открывается на складе; большой файл — JPEG не шире 1600 px и не больше 600 КБ
  const dims = await page.evaluate(async (n: string) => {
    const b = await (await fetch(`api/photo/${n}.jpg`)).blob(); const img = await createImageBitmap(b);
    return { w: img.width, h: img.height, size: b.size, type: b.type };
  }, card.photos[0]);
  expect(dims).toMatchObject({ w: 1600, h: 1200, type: 'image/jpeg' });
  expect(dims.size).toBeLessThanOrEqual(600 * 1024);
  expect(await page.textContent('#ph')).toMatch(/1 из 3/);
  await page.screenshot({ path: path.join(OUT, 'record-photos.png'), fullPage: true });
  // на сайте — своё фото первым (функция «Свои фото» включена в E-27)
  const pub = await (await fetch(`http://127.0.0.1:${SHOP_PORT}/api/shop/r/${r.id}`)).json() as any;
  expect(pub.record.photos).toHaveLength(1);
  expect(pub.record.cover).toBe(`/photo/${card.photos[0]}.jpg`);
  expect((await fetch(`http://127.0.0.1:${SHOP_PORT}${pub.record.thumb}`)).status).toBe(200);
  await page.click('[data-ph-del]');
  await page.click('.dlg button[type=submit]');
  await page.waitForFunction(() => /0 из 3/.test(document.querySelector('#ph')?.textContent || ''));
  expect(errors).toEqual([]);
  await ctx.close();
});


test.skipIf(skip)('E-30 «Уведомления»: iPhone без экрана «Домой» — подсказка; включить на телефоне → продажа на Авито приходит зашифрованной; «Проверить»; правила владельца', { timeout: 60000 }, async () => {
  // iPhone в обычной вкладке Safari: веб-пуша нет — показываем, как добавить на экран «Домой»
  const ios = await browser.newContext({ ...PHONE, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1' });
  await ios.addInitScript(() => { delete (window as any).PushManager; });
  const ip = await ios.newPage();
  await ip.goto(srv.base + '/');
  await ip.fill('#login [name=login]', 'roman'); await ip.fill('#login [name=password]', 'secret123'); await ip.click('#login button');
  await ip.waitForSelector('#list li');
  await ip.goto(srv.base + '/#/notify');
  await ip.waitForSelector('.steps');
  expect(await ip.textContent('#view')).toMatch(/На экран „Домой“/);
  await ip.screenshot({ path: path.join(OUT, 'notify-ios-safari.png'), fullPage: true });
  await ios.close();

  // «телефон» с поддержкой пуша: подписку браузера подменяем — ключи наши, адрес — подставная служба
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const authSecret = crypto.randomBytes(16);
  const sub = { endpoint: push.url + '/owner-phone', keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: authSecret.toString('base64url') } };
  const { ctx, page, errors } = await loggedIn();
  await ctx.addInitScript((s: typeof sub) => {
    let perm: NotificationPermission = 'default';
    Object.defineProperty(Notification, 'permission', { get: () => perm });
    (Notification as any).requestPermission = async () => (perm = 'granted');
    let cur: any = null;
    const make = (key: ArrayBuffer) => ({ endpoint: s.endpoint, options: { applicationServerKey: key }, toJSON: () => s, unsubscribe: async () => { cur = null; return true; } });
    (PushManager.prototype as any).subscribe = async (o: { applicationServerKey: Uint8Array }) => (cur = make(o.applicationServerKey.buffer as ArrayBuffer));
    (PushManager.prototype as any).getSubscription = async () => cur;
  }, sub);
  await page.reload();
  await page.waitForSelector('#list li');
  await page.click('#tabs [data-tab=more]');
  await page.click('a[href="#/notify"]');
  await page.waitForSelector('#nt-form');
  expect(await page.textContent('#nt-form .ord-st')).toBe('выключены');
  // заказы с сайта — не нужны на этом телефоне
  await page.click('#nt-form label:has-text("Заказ с сайта")');
  await page.click('#nt-on');
  await page.waitForFunction(() => document.querySelector('#nt-form .ord-st')?.textContent === 'включены');
  const me = (await (await page.request.get(srv.base + '/api/push')).json()) as any;
  expect(me.devices).toEqual([expect.objectContaining({ events: ['shop', 'avito'], endpoint: sub.endpoint })]);
  await page.screenshot({ path: path.join(OUT, 'notify-on.png'), fullPage: true });

  // продажа на Авито другим сотрудником → уведомление владельцу
  const c = new Client(srv.base); await c.login('roman');
  await c.post('/api/users', { login: 'pusha', name: 'Аня', password: 'secret123', role: 'seller' });
  const anya = new Client(srv.base); await anya.login('pusha');
  const rec = (await c.post('/api/records', { artist: 'Пуш', album: 'Авито', price: 2500, qty: 2, condition: 'VG/VG' })).data;
  push.got.length = 0;
  const sold = await anya.post('/api/moves', { kind: 'sale', items: [{ id: rec.id }], source: 'avito' });
  expect(sold.status, JSON.stringify(sold.data) + JSON.stringify(rec)).toBe(200);
  await waitFor(() => push.got.length === 1, { timeout: 5000 });
  const decrypt = (body: Buffer) => {
    const hmac = (k: Buffer, d: Buffer) => crypto.createHmac('sha256', k).update(d).digest();
    const salt = body.subarray(0, 16), asPub = body.subarray(21, 21 + body[20]), ct = body.subarray(21 + body[20]);
    const prk = hmac(salt, hmac(hmac(authSecret, ecdh.computeSecret(asPub)), Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), asPub, Buffer.from([1])])));
    const d = crypto.createDecipheriv('aes-128-gcm', hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16), hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12));
    d.setAuthTag(ct.subarray(ct.length - 16));
    const pt = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
    return JSON.parse(pt.subarray(0, pt.length - 1).toString());
  };
  expect(push.got[0].path).toBe('/owner-phone');
  expect(push.got[0].auth).toMatch(/^vapid t=.+, k=[\w-]{87}$/);
  expect(decrypt(push.got[0].body)).toMatchObject({ title: expect.stringMatching(/^Продажа на Авито — 2\s500\s₽$/), body: 'Пуш — Авито · Аня', url: expect.stringMatching(/^#\/receipt\//) });
  // своя продажа владельцу не приходит
  push.got.length = 0;
  await c.post('/api/moves', { kind: 'sale', items: [{ id: rec.id }], source: 'shop' });
  await new Promise(r => setTimeout(r, 300));
  expect(push.got).toHaveLength(0);

  // «Проверить»
  await page.click('#nt-test');
  await waitFor(() => push.got.length === 1, { timeout: 5000 });
  expect(decrypt(push.got[0].body).title).toBe('Канавка: проверка');

  // правила: продавцу (кассиру) разрешить продажи в магазине
  await page.check('#nt-policy input[name="shop"][value="cashier"]');
  await page.click('#nt-policy button');
  await page.waitForSelector('.toast.show');
  expect((await (await page.request.get(srv.base + '/api/push')).json() as any).policy.shop).toEqual(['owner', 'seller', 'cashier']);
  expect(await page.textContent('#nt-policy')).toMatch(/Включили: Роман/);
  await page.screenshot({ path: path.join(OUT, 'notify-owner.png'), fullPage: true });
  // выключить на этом телефоне
  await page.click('#nt-off');
  await page.waitForFunction(() => document.querySelector('#nt-form .ord-st')?.textContent === 'выключены');
  expect((await (await page.request.get(srv.base + '/api/push')).json() as any).devices).toEqual([]);
  expect(page.url()).toMatch(/#\/notify$/);
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('E-31 «Ещё»: порядок пунктов, без «Перевода» и «Добавить пластинку»; отчёты — этот месяц; отзывы 2ГИС: добавить в настройках → на сайте', { timeout: 60000 }, async () => {
  const { ctx, page, errors } = await loggedIn();
  await page.click('#tabs [data-tab=more]');
  await page.waitForSelector('.menu');
  const items = await page.$$eval('.menu li', (ls: any[]) => ls.map(l => l.textContent.replace(/[›↓]/g, '').trim()));
  expect(items).toEqual(['Отчёты: продажи и движение товара', 'Журнал операций', 'Печать этикеток', 'Ящики', 'Ревизия', 'Импорт Excel', 'Экспорт Excel',
    'Сотрудники', 'Витрина', 'Сертификаты', 'Уведомления', 'Сменить пароль', 'Выйти']);
  await page.screenshot({ path: path.join(OUT, 'more-menu.png'), fullPage: true });
  // отчёты: по умолчанию — этот месяц
  await page.evaluate(() => sessionStorage.clear());
  await page.click('a[href="#/sales"]');
  await page.waitForSelector('[aria-pressed="true"]');
  expect(await page.$$eval('[aria-pressed="true"]', (b: any[]) => b.map(x => x.textContent.trim()))).toContain('Этот месяц');

  // отзывы: включить, ссылка, рейтинг, один отзыв
  await page.goto(srv.base + '/#/shop');
  await page.click('#ss-sum [data-go="reviews"]');
  await page.check('#ss [name=on_reviews]');
  await page.fill('#ss [name=gis_url]', 'https://2gis.ru/tomsk/firm/70000001012345678');
  await page.fill('#ss [name=gis_rating]', '4,9');
  await page.fill('#ss [name=gis_count]', '37');
  await page.click('#rv-add');
  await page.fill('.rv-row [data-rv=name]', 'Ольга');
  await page.selectOption('.rv-row [data-rv=rate]', '5');
  await page.fill('.rv-row [data-rv=date]', '2026-10-05');
  await page.fill('.rv-row [data-rv=text]', 'Отличный выбор советских пластинок, всё честно описано. Проигрыватель дали послушать прямо в магазине.');
  await page.click('#rv-add');
  await page.click('.rv-row:nth-child(2) [data-rv-del]');
  await page.click('#ss-go');
  await page.waitForSelector('.toast.show');
  const t = await page.textContent('.toast');
  expect(t, t || '').toMatch(/Сохранено/);
  await page.waitForFunction(() => document.querySelectorAll('.rv-row').length === 1 && /Включено/.test(document.querySelector('#ss-reviews .ss-st')?.textContent || ''));
  await page.screenshot({ path: path.join(OUT, 'shop-settings-reviews.png'), fullPage: true });
  await ctx.close();

  const shop = await browser.newContext({ ...PHONE });
  const sp = await shop.newPage();
  await sp.goto(`http://127.0.0.1:${SHOP_PORT}/`);
  await sp.waitForSelector('.reviews .rv');
  expect(await sp.textContent('.rv-sum')).toMatch(/4,9\s*★★★★★\s*37 отзывов/);
  expect(await sp.textContent('.rv figcaption')).toMatch(/Ольга\s*5 октября 2026/);
  expect(await sp.getAttribute('.rv-links a', 'href')).toBe('https://2gis.ru/tomsk/firm/70000001012345678/tab/reviews');
  await sp.locator('.reviews').screenshot({ path: path.join(OUT, 'site-reviews.png') });
  await shop.close();
  expect(errors).toEqual([]);
});

test.skipIf(skip)('E-32 «Ящики»: три ящика; переход — план, подтверждение, перенос всех пластинок, старые ящики удалены; «Оценка» — пометка в карточке', { timeout: 60000 }, async () => {
  const c = new Client(srv.base); await c.login('roman');
  const sov = (await c.post('/api/records', { artist: 'Магомаев', album: 'Песни', country: 'СССР', box: 'M-1', price: 500, qty: 1, condition: 'VG/VG' })).data;
  const qn = (await c.post('/api/records', { artist: 'Queen', album: 'Jazz', country: 'UK', box: 'M-1', price: 3000, qty: 1, condition: 'VG/VG' })).data;
  const ap = (await c.post('/api/records', { artist: 'Кто-то', album: 'Не оценено', box: 'O-1', price: 100, qty: 1, condition: 'VG/VG' })).data;
  await c.post('/api/boxes/update', { box: 'O-1', kind: 'appraisal' });
  const { ctx, page, errors } = await loggedIn();
  await page.goto(srv.base + '/#/boxes');
  await page.waitForSelector('#bx-merge');
  expect(await page.$$eval('.bx-main .bx-t b', (h: any[]) => h.map(x => x.textContent))).toEqual(['Мелодия', 'Зарубежные', 'Оценка']);
  expect(await page.textContent('#bx-merge')).toMatch(/Старые ящики, которые удалятся: \d+/);
  await page.screenshot({ path: path.join(OUT, 'boxes-merge-plan.png'), fullPage: true });
  for (const st of (await c.get('/api/stocktakes')).data.filter((x: any) => x.status === 'open')) {
    await page.goto(srv.base + '/#/boxes'); await page.waitForSelector('#bx-merge');
    expect(await page.textContent('#bx-merge'), 'во время ревизии кнопки нет').toMatch(/Идёт ревизия/);
    expect(await page.$('#bx-merge-go')).toBeNull();
    expect((await c.post(`/api/stocktakes/${st.id}/cancel`, {})).status).toBe(200);
    await page.reload();
  }
  await page.waitForSelector('#bx-merge-go');
  await page.click('#bx-merge-go');
  await page.waitForSelector('.dlg');
  expect(await page.textContent('.dlg')).toMatch(/Отменить это нельзя/);
  await page.click('.dlg button[type=submit]');
  await page.waitForFunction(() => !document.querySelector('#bx-merge') && document.querySelectorAll('.bx-main').length === 3);
  await page.screenshot({ path: path.join(OUT, 'boxes-three.png'), fullPage: true });
  const box = async (id: string) => (await c.get('/api/records/' + id)).data.box;
  expect([await box(sov.id), await box(qn.id), await box(ap.id)]).toEqual(['Мелодия', 'Зарубежные', 'Оценка']);
  expect((await c.get('/api/boxes')).data.map((b: any) => b.box).sort()).toEqual(['Зарубежные', 'Мелодия', 'Оценка']);
  await page.goto(srv.base + '/#/r/' + ap.id);
  await page.waitForSelector('.appr-note');
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('E-33 витрина: поиск не уводит фокус (клавиатура не закрывается); «Мелодия» — своя кнопка и свои стили, не в «Новых поступлениях» и не в жанрах Discogs', { timeout: 60000 }, async () => {
  const c = new Client(srv.base); await c.login('roman');
  const mk = async (f: Record<string, unknown>) => (await c.post('/api/records', { price: 900, qty: 1, condition: 'VG/VG', genre: 'Pop', ...f })).data;
  const mel = await mk({ artist: 'Пугачёва', album: 'Зеркало души', country: 'СССР', box: 'Мелодия', style: 'Эстрада' });
  await mk({ artist: 'Хор', album: 'Сказки', country: 'СССР', box: 'Мелодия', style: 'Детские' });
  const sovInForeign = await mk({ artist: 'Ансамбль', album: 'Экспорт', country: 'СССР', box: 'Зарубежные' });
  for (let i = 0; i < 17; i++) await mk({ artist: 'Band ' + i, album: 'LP ' + i, country: 'UK', box: 'Зарубежные' });
  // витрина держит каталог минуту; сохранение настроек сбрасывает копию
  expect((await c.post('/api/shop-settings', {})).status).toBe(200);
  const shopBase = `http://127.0.0.1:${SHOP_PORT}`;
  const ctx = await browser.newContext({ ...PHONE });
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e: unknown) => errors.push(String(e)));
  await page.goto(shopBase + '/');
  await page.waitForSelector('#new-h');
  // «Новые поступления» — без «Мелодии»
  const newRow = await page.textContent('section[aria-labelledby="new-h"]');
  expect(newRow).not.toMatch(/Зеркало души|Сказки/);
  expect(newRow).toMatch(/LP 16/);
  // поиск: печатаем по букве медленнее задержки — фокус остаётся в поле
  await page.click('#q');
  await page.keyboard.type('пугач', { delay: 450 });
  await page.waitForFunction(() => location.search.includes('q='));
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => document.activeElement?.id), 'фокус в поиске').toBe('q');
  expect(await page.inputValue('#q')).toBe('пугач');
  await page.waitForFunction(() => document.querySelectorAll('#results .card').length === 1);
  // кнопка «Мелодия» — сразу после «Все пластинки»; в жанре Pop советских нет (кроме лежащей в «Зарубежных»)
  await page.goto(shopBase + '/');
  await page.waitForSelector('#genres a.g-mel');
  expect(await page.$$eval('#genres a', (a: any[]) => a.slice(0, 2).map(x => x.textContent))).toEqual(['Все пластинки', 'Мелодия']);
  await page.goto(shopBase + '/?g=Pop');
  await page.waitForSelector('#results .card');
  const pop = await page.textContent('#results');
  expect(pop).not.toMatch(/Зеркало души/);
  expect(pop, 'ящик «Зарубежные» решает').toMatch(/Экспорт/);
  await page.click('#genres a.g-mel');
  await page.waitForFunction(() => location.pathname === '/melodiya');
  await page.waitForSelector('#styles:not(.hidden) a');
  const st = await page.$$eval('#styles a', (a: any[]) => a.map(x => x.textContent));
  expect(st).toEqual(expect.arrayContaining(['Все стили', 'Эстрада', 'Детские']));
  await page.click('#styles a:has-text("Эстрада")');
  await page.waitForFunction(() => location.search.includes('st='));
  await page.waitForFunction(() => document.querySelectorAll('#results .card').length === 1);
  expect(await page.textContent('#results')).toMatch(/Зеркало души/);
  expect(await page.textContent('#cat-h')).toMatch(/Эстрада/);
  await page.screenshot({ path: path.join(OUT, 'shop-melodiya-styles.png') });
  // цепочка в карточке ведёт в «Мелодию»
  await page.goto(shopBase + '/r/' + mel.id);
  await page.waitForSelector('.crumbs');
  expect(await page.getAttribute('.crumbs a:nth-child(2)', 'href')).toMatch(/\/melodiya$/);
  expect(sovInForeign.id).toBeTruthy();
  expect(errors).toEqual([]);
  await ctx.close();
});

test.skipIf(skip)('E-34 виджет 2ГИС: вставить код конструктора на складе → на сайте «Мы в 2ГИС» с фреймом без доступа к сайту; на телефоне виджет уменьшен целиком', { timeout: 60000 }, async () => {
  const { ctx, page, errors } = await loggedIn();
  await page.goto(srv.base + '/#/shop');
  await page.click('#ss-sum [data-go="reviews"]');
  await page.check('#ss [name=on_reviews]');
  await page.fill('#ss [name=gis_widget]', `<div class="gis-section"></div><script>(function () {\n  var BRANCH_ID = '70000001115755320';\n  var ORG_ID    = '70000001115755319';\n})();</script>`);
  await page.fill('#ss [name=gis_url]', 'https://2gis.ru/tomsk/firm/70000001115755320');
  await page.fill('#ss [name=gis_rating]', '5');
  await page.fill('#ss [name=gis_count]', '14');
  await page.click('#ss-go');
  await page.waitForSelector('.toast.show');
  expect(await page.textContent('.toast')).toMatch(/Сохранено/);
  await page.waitForFunction(() => (document.querySelector('#ss [name=gis_widget]') as HTMLTextAreaElement)?.value === '70000001115755320:70000001115755319');
  await ctx.close();
  expect(errors).toEqual([]);

  const shop = await browser.newContext({ ...PHONE });
  const sp = await shop.newPage();
  const perr: string[] = [];
  sp.on('pageerror', (e: unknown) => perr.push(String(e)));
  await sp.goto(`http://127.0.0.1:${SHOP_PORT}/kontakty`);
  await sp.waitForSelector('#gis-frame');
  expect(await sp.textContent('.gis-band h2')).toBe('Мы в 2ГИС');
  expect(await sp.textContent('.gis-band .rv-sum')).toMatch(/5,0\s*★★★★★\s*14 отзывов/);
  const sandbox = await sp.getAttribute('#gis-frame', 'sandbox');
  expect(sandbox).toMatch('allow-scripts');
  expect(sandbox, 'без доступа к странице магазина и складу').not.toMatch('allow-same-origin');
  expect(await sp.getAttribute('#gis-frame', 'src')).toBe('/widget/2gis');
  // телефон: виджет шириной 528 px, уменьшен до ширины колонки; высота рамки — пропорционально
  const fit = await sp.evaluate(() => { const w = document.querySelector('#gis-wrap') as HTMLElement, f = document.querySelector('#gis-frame') as HTMLElement; return { ww: w.clientWidth, wh: w.clientHeight, fw: f.style.width, tr: f.style.transform }; });
  expect(fit.fw).toBe('528px');
  expect(fit.tr).toMatch(/^scale\(0\.\d+\)$/);
  expect(Math.abs(fit.wh - Math.round(824 * fit.ww / 528))).toBeLessThanOrEqual(1);
  expect(await sp.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'без прокрутки вбок').toBe(true);
  await sp.locator('.gis-band').screenshot({ path: path.join(OUT, 'site-gis-widget.png') });
  // компьютер: рядом с текстом, во всю ширину колонки
  await sp.setViewportSize({ width: 1280, height: 900 });
  await sp.waitForFunction(() => (document.querySelector('#gis-frame') as HTMLElement).style.transform === 'none');
  expect(perr).toEqual([]);
  await shop.close();
});
