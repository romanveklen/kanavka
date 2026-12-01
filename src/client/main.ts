// Канавка 2 — приложение для телефона. Каталог хранится в телефоне и синхронизируется с сервером;
// без сети работают каталог, поиск, карточки и накопитель сканера.
import { $, $$, el, html, lstore, setHtml, spinner } from './lib/dom.js';
import { api, ApiError, isOnline, onNet, setUnauthorizedHandler } from './lib/api.js';
import * as cat from './lib/catalog.js';
import { closeDialogs } from './lib/dialog.js';
import { S, isCashier, type Me, view } from './state.js';
import { viewCatalog } from './views/catalog.js';
import { viewEdit, viewRecord, act } from './views/record.js';
import { viewScan } from './views/scan.js';
import { viewReport, viewStocktake, viewStocktakes } from './views/stocktake.js';
import { viewDiscogsPick, viewDiscogsQueue } from './views/discogs.js';
import { viewImport, viewJournal, viewMore, viewPassword, viewUsers } from './views/more.js';
import { viewMoves, viewSales } from './views/reports.js';
import { viewLabels } from './views/labels.js';
import { viewReceipt } from './views/receipt.js';
import { viewBoxes } from './views/boxes.js';
import { viewShopSettings } from './views/shopsettings.js';
import { viewCerts } from './views/certs.js';
import { viewNotify } from './views/notify.js';
import { viewTransfer } from './views/transfer.js';
import { loadOrders, viewOrder, viewOrders } from './views/orders.js';

const ID = '([^/]+)';
// продавцу открыты только каталог, карточка, сканер, чек, «Ещё» и смена пароля
const CASHIER_ROUTES = [/^\/?$/, new RegExp(`^/r/${ID}$`), /^\/scan$/, /^\/more$/, /^\/password$/, /^\/certs$/, /^\/notify$/, new RegExp(`^/receipt/${ID}$`), /^\/orders$/, new RegExp(`^/orders/${ID}$`)];
const routes: [RegExp, (...a: string[]) => unknown][] = [
  [/^\/?$/, viewCatalog],
  [new RegExp(`^/r/${ID}$`), viewRecord],
  [new RegExp(`^/r/${ID}/edit$`), id => viewEdit(id)],
  [new RegExp(`^/r/${ID}/discogs$`), viewDiscogsPick],
  [/^\/new$/, () => viewEdit(null)],
  [/^\/scan$/, viewScan],
  [/^\/stock$/, viewStocktakes],
  [new RegExp(`^/stock/${ID}$`), viewStocktake],
  [new RegExp(`^/stock/${ID}/report$`), viewReport],
  [/^\/discogs$/, viewDiscogsQueue],
  [/^\/more$/, () => viewMore(logout)],
  [/^\/journal$/, viewJournal],
  [/^\/import$/, viewImport],
  [/^\/users$/, viewUsers],
  [/^\/password$/, viewPassword],
  [/^\/sales$/, viewSales],
  [/^\/moves$/, viewMoves],
  [/^\/labels$/, viewLabels],
  [/^\/boxes$/, viewBoxes],
  [/^\/shop$/, viewShopSettings],
  [/^\/certs$/, viewCerts],
  [/^\/notify$/, viewNotify],
  [/^\/transfer$/, viewTransfer],
  [/^\/orders$/, viewOrders],
  [new RegExp(`^/orders/${ID}$`), viewOrder],
  [new RegExp(`^/receipt/${ID}$`), viewReceipt],
];

function runCleanup() {
  if (S.cleanup) { try { S.cleanup(); } catch { /* ignore */ } S.cleanup = null; }
  closeDialogs();
}

let routeSeq = 0, doneSeq = 0;
async function route() {
  runCleanup();
  if (!S.me) return;
  el('#tabs').classList.remove('hidden'); el('#top').classList.remove('hidden');
  document.body.classList.toggle('cashier', isCashier());
  const path = decodeURIComponent(location.hash.replace(/^#/, '') || '/');
  if (isCashier() && !CASHIER_ROUTES.some(re => re.test(path))) { location.hash = '#/'; return; }
  const seq = ++routeSeq;
  for (const [re, fn] of routes) {
    const m = path.match(re);
    if (!m) continue;
    setHtml(view(), spinner());
    try { await fn(...m.slice(1)); }
    catch (e) {
      if (seq !== routeSeq || !S.me) return;
      const offline = e instanceof ApiError && e.status === 0;
      setHtml(view(), html`<div class="empty-state"><h2>${offline ? 'Нет связи' : 'Не получилось открыть'}</h2><p>${(e as Error).message}</p>
        <div class="row" style="justify-content:center"><a class="btn" href="#/">В каталог</a>${offline ? html`<button class="btn primary" id="retry">Повторить</button>` : ''}</div></div>`);
      $('#retry')?.addEventListener('click', route);
    }
    if (seq === routeSeq) { doneSeq = seq; window.scrollTo(0, 0); }
    // этот экран грузился дольше и нарисовался поверх следующего, уже готового, — вернуть на место текущий
    else if (doneSeq === routeSeq) route();
    return;
  }
  location.hash = '#/';
}
window.addEventListener('hashchange', route);
// «назад» в навигационной панели; если истории нет (открыли по ссылке) — на вкладку
el('#nav-back').addEventListener('click', () => { if (history.length > 1) history.back(); else location.hash = '#/'; });
// маленький заголовок в панели появляется, когда большой заголовок экрана ушёл под неё
const onScroll = () => document.body.classList.toggle('scrolled', window.scrollY > 44);
window.addEventListener('scroll', onScroll, { passive: true });

// ---------- вход ----------
function renderLogin(message = '') {
  runCleanup();
  S.me = null;
  el('#tabs').classList.add('hidden'); el('#top').classList.add('hidden');
  setHtml(view(), html`<form class="login stack" id="login">
    <svg class="disc" viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="15" fill="var(--ink)"/><circle cx="16" cy="16" r="10.5" fill="none" stroke="var(--bg)" stroke-width=".5" opacity=".4"/><circle cx="16" cy="16" r="8" fill="none" stroke="var(--bg)" stroke-width=".5" opacity=".4"/><circle cx="16" cy="16" r="5" fill="var(--sticker)"/><circle cx="16" cy="16" r="1.1" fill="var(--bg)"/></svg>
    <h1>Канавка</h1>
    <p class="muted">Склад пластинок. Войдите под своим логином.</p>
    ${message ? html`<div class="warn small">${message}</div>` : ''}
    <label class="field"><span>Логин</span><input class="input" name="login" autocomplete="username" autocapitalize="none" required></label>
    <label class="field"><span>Пароль</span><input class="input" name="password" type="password" autocomplete="current-password" required></label>
    <button class="btn primary block big" id="login-go">Войти</button>
  </form>`);
  el<HTMLFormElement>('#login').addEventListener('submit', async e => {
    e.preventDefault();
    const f = new FormData(e.target as HTMLFormElement);
    await act(() => api('/login', { body: { login: f.get('login'), password: f.get('password') }, retry: false }), undefined, $('#login-go') as HTMLButtonElement);
    await start();
  });
}
setUnauthorizedHandler(() => { if (S.me) { lstore.set('me', null); renderLogin('Вход истёк или доступ закрыт. Войдите снова.'); } });

async function logout() {
  await cat.clearLocal();
  lstore.set('me', null);
  renderLogin();
}

// ---------- запуск ----------
async function start() {
  let me: Me | null = null;
  try {
    me = await api<Me>('/me', { retry: false });
    S.offline = false;
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return renderLogin();
    me = lstore.get<Me | null>('me', null);
    if (!me) {
      setHtml(view(), html`<div class="empty-state"><h2>Нет связи</h2><p>${(e as Error).message}</p><button class="btn primary" id="retry">Повторить</button></div>`);
      $('#retry')!.addEventListener('click', start);
      return;
    }
    S.offline = true;
  }
  S.me = me;
  lstore.set('me', me);
  await cat.loadLocal(me.login);
  if (!S.offline) {
    const first = cat.sync().catch(() => false);
    if (!cat.size()) { setHtml(view(), html`<div class="stack"><p class="muted">Загружаю каталог…</p>${spinner()}</div>`); await first; }
  }
  netBar();
  route();
  if (!S.offline) loadOrders();
}

// ---------- сеть, синхронизация, обновления ----------
function netBar() {
  const bar = $('#netbar');
  if (!bar) return;
  bar.classList.toggle('hidden', isOnline() && !S.offline);
}
onNet(on => {
  if (on) S.offline = false;
  netBar();
  if (on && S.me) cat.sync().catch(() => undefined);
});
setInterval(() => { if (S.me && document.visibilityState === 'visible' && isOnline()) cat.sync().catch(() => undefined); }, 60000);
document.addEventListener('visibilitychange', () => { if (S.me && document.visibilityState === 'visible') cat.sync().catch(() => undefined); });

// битая обложка — цветной квадрат вместо картинки (без обработчиков в разметке: так требует CSP)
document.addEventListener('error', e => {
  const t = e.target;
  if (!(t instanceof HTMLImageElement)) return;
  const c = t.closest('.cover');
  if (c) { c.classList.add('empty'); t.remove(); return; }
  if (t.closest('.cand')) { const d = document.createElement('div'); d.className = 'noimg'; t.replaceWith(d); }
}, true);

// офлайн-оболочка: service worker хранит файлы приложения; новая версия — плашка «Обновить»
const swOk = 'serviceWorker' in navigator && (location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname));
if (swOk) {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').catch(() => undefined);
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) return;
    const b = $('#updbar');
    if (b) b.classList.remove('hidden');
  });
  // нажали на уведомление, а склад уже открыт: переходим на чек или заказ
  navigator.serviceWorker.addEventListener('message', e => {
    const d = e.data as { type?: string; hash?: string } | null;
    if (d?.type === 'open' && typeof d.hash === 'string' && d.hash.startsWith('#/')) location.hash = d.hash;
  });
}
$('#updbar button')?.addEventListener('click', () => location.reload());
$$('#tabs a').forEach(a => a.addEventListener('click', () => { if (a.getAttribute('href') === location.hash) route(); }));

start();
