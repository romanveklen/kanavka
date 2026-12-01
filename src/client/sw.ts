// Service worker: файлы приложения хранятся в телефоне, поэтому приложение открывается и без сети.
// Запросы к API всегда идут в сеть (данные — в IndexedDB, этим занимается само приложение).
/// <reference lib="webworker" />
declare const __PRECACHE__: string[];
declare const __VERSION__: string;
const sw = self as unknown as ServiceWorkerGlobalScope;
const CACHE = 'kanavka-' + __VERSION__;
// папка приложения: «/» на адресе шлюза, «/sklad/» на kanavka.store
const BASE = new URL('./', sw.location.href).pathname;
const SHELL = new URL('./', sw.location.href).href;

sw.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(__PRECACHE__)).then(() => sw.skipWaiting()));
});
sw.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('kanavka-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => sw.clients.claim()));
});

async function networkFirst(req: Request): Promise<Response> {
  try {
    const res = await fetch(req, { signal: AbortSignal.timeout(5000) });
    if (res.ok) { const c = await caches.open(CACHE); c.put(SHELL, res.clone()).catch(() => undefined); }
    return res;
  } catch {
    return (await caches.match(SHELL)) || new Response('Нет связи', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
}
async function cacheFirst(req: Request): Promise<Response> {
  const hit = await caches.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) { const c = await caches.open(CACHE); c.put(req, res.clone()).catch(() => undefined); }
  return res;
}

sw.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== sw.location.origin) return;
  if (!url.pathname.startsWith(BASE)) return;
  const rel = url.pathname.slice(BASE.length);
  if (rel.startsWith('api/') || rel === 'healthz' || rel === 'sw.js') return;
  if (req.mode === 'navigate') { e.respondWith(networkFirst(req)); return; }
  e.respondWith(cacheFirst(req));
});

// ---------- уведомления (веб-пуш): продажа в магазине, на Авито, заказ с сайта ----------
interface PushData { title?: string; body?: string; url?: string; tag?: string }
sw.addEventListener('push', e => {
  let d: PushData = {};
  try { d = e.data ? (e.data.json() as PushData) : {}; } catch { d = { body: e.data?.text() || '' }; }
  e.waitUntil(sw.registration.showNotification(d.title || 'Канавка', {
    body: d.body || '', tag: d.tag || undefined, icon: BASE + 'icon-192.png', badge: BASE + 'icon-192.png',
    data: { url: d.url || '' },
  }));
});
sw.addEventListener('notificationclick', e => {
  e.notification.close();
  const hash = String((e.notification.data as { url?: string } | null)?.url || '');
  const target = SHELL + (hash.startsWith('#') ? hash : '');
  e.waitUntil((async () => {
    const wins = await sw.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const w = wins.find(c => c.url.startsWith(SHELL)) as WindowClient | undefined;
    if (w) {
      // приложение уже открыто: переходим на чек или заказ без перезагрузки
      w.postMessage({ type: 'open', hash });
      await w.focus().catch(() => undefined);
      return;
    }
    await sw.clients.openWindow(target);
  })());
});
