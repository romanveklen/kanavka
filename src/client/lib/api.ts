// Запросы к серверу.
//  • каждая операция записи уходит с номером (Idempotency-Key): если связь оборвалась и запрос повторился,
//    сервер не выполнит операцию второй раз;
//  • один автоматический повтор с тем же номером при обрыве связи или «сервер запускается»;
//  • ошибки — по-русски, без «Failed to fetch».
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly data?: Record<string, unknown>) { super(message); }
}
export const NET_MSG = 'Нет связи с сервером. Проверьте интернет и повторите — операция не задвоится.';

export function newOpId(): string {
  try { return crypto.randomUUID(); } catch {
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
}

type Listener = (online: boolean) => void;
const listeners = new Set<Listener>();
let online = typeof navigator === 'undefined' ? true : navigator.onLine;
export const isOnline = () => online;
export const onNet = (f: Listener) => { listeners.add(f); return () => listeners.delete(f); };
function setOnline(v: boolean) { if (v !== online) { online = v; listeners.forEach(f => f(v)); } }
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => setOnline(true));
  window.addEventListener('offline', () => setOnline(false));
}

let onUnauthorized: () => void = () => undefined;
export const setUnauthorizedHandler = (f: () => void) => { onUnauthorized = f; };

export interface ApiOpts {
  method?: string;
  body?: unknown;
  form?: FormData;
  /** номер операции; если не указан, для записи создаётся новый */
  opId?: string;
  timeoutMs?: number;
  retry?: boolean;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export async function api<T = any>(path: string, o: ApiOpts = {}): Promise<T> {
  const method = (o.method || (o.body !== undefined || o.form ? 'POST' : 'GET')).toUpperCase();
  const write = method !== 'GET' && method !== 'HEAD';
  const headers: Record<string, string> = { Accept: 'application/json' };
  let body: BodyInit | undefined;
  if (o.form) body = o.form;
  else if (o.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(o.body); }
  if (write) headers['Idempotency-Key'] = o.opId || newOpId();
  const tries = o.retry === false ? 1 : 2;
  let lastErr: ApiError | null = null;
  for (let attempt = 0; attempt < tries; attempt++) {
    if (attempt) await sleep(1500);
    let res: Response;
    try {
      res = await fetch('api' + path, { method, headers, body, credentials: 'same-origin', signal: AbortSignal.timeout(o.timeoutMs || 30000) });
    } catch (e) {
      const name = (e as Error)?.name;
      lastErr = new ApiError(name === 'TimeoutError' ? 'Сервер долго не отвечает. Проверьте интернет и повторите — операция не задвоится.' : NET_MSG, 0);
      setOnline(false);
      continue;
    }
    setOnline(true);
    let data: any = null;
    const type = res.headers.get('content-type') || '';
    if (type.includes('json')) { try { data = await res.json(); } catch { data = null; } }
    if (res.status === 401 && path !== '/login') {
      onUnauthorized();
      throw new ApiError('Нужно войти', 401, data);
    }
    if (res.status === 503 || res.status === 502 || res.status === 504) {
      lastErr = new ApiError((data && data.error) || 'Сервер запускается или база не отвечает. Повторите через несколько секунд.', res.status, data);
      if (res.status !== 504 || !write) continue;
      throw lastErr;
    }
    if (!res.ok) throw new ApiError((data && data.error) || `Сервер ответил ошибкой ${res.status}`, res.status, data);
    return data as T;
  }
  throw lastErr || new ApiError(NET_MSG, 0);
}
