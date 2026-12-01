// Уведомления на этом телефоне: поддерживает ли браузер, разрешение, подписка в службе уведомлений.
// iPhone: только iOS 16.4+ и только приложение, добавленное на экран «Домой» (в Safari уведомлений нет).

export type PushState = 'unsupported' | 'ios-browser' | 'denied' | 'off' | 'on';

export const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isStandalone = () => (navigator as Navigator & { standalone?: boolean }).standalone === true || matchMedia('(display-mode: standalone)').matches;
const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

export async function currentSub(): Promise<PushSubscription | null> {
  if (!supported()) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return (await reg?.pushManager.getSubscription()) || null;
}

export async function pushState(): Promise<PushState> {
  if (!supported()) return isIos() && !isStandalone() ? 'ios-browser' : 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  return (await currentSub()) && Notification.permission === 'granted' ? 'on' : 'off';
}

const keyBytes = (b64u: string) => {
  const s = atob(b64u.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64u.length + 3) % 4));
  return Uint8Array.from(s, c => c.charCodeAt(0));
};
/** Включить: спросить разрешение (только по нажатию кнопки — так требует iPhone) и подписаться ключом сервера. */
export async function enablePush(serverKey: string): Promise<PushSubscription> {
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error(perm === 'denied' ? 'Уведомления запрещены. Разрешите: Настройки iPhone → Уведомления → Канавка.' : 'Разрешение не дано.');
  const reg = await navigator.serviceWorker.ready;
  const old = await reg.pushManager.getSubscription();
  // ключ сервера сменился — старая подписка больше не подходит
  const want = keyBytes(serverKey);
  if (old) {
    const k = old.options.applicationServerKey ? new Uint8Array(old.options.applicationServerKey) : null;
    if (k && k.length === want.length && k.every((x, i) => x === want[i])) return old;
    await old.unsubscribe().catch(() => undefined);
  }
  return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: want });
}
export async function disablePush(): Promise<string | null> {
  const s = await currentSub();
  if (!s) return null;
  const ep = s.endpoint;
  await s.unsubscribe().catch(() => undefined);
  return ep;
}
export function deviceName(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Mac OS X/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows';
  return 'Телефон';
}
