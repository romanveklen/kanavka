// Мелочи для экранов: выборка элементов, безопасная вставка текста в разметку, уведомления, звук.
export const $ = <E extends Element = HTMLElement>(s: string, el: ParentNode = document) => el.querySelector(s) as E | null;
export const $$ = <E extends Element = HTMLElement>(s: string, el: ParentNode = document) => [...el.querySelectorAll(s)] as E[];
/** элемент, который точно есть на экране (иначе — ошибка программы) */
export const el = <E extends Element = HTMLElement>(s: string, root: ParentNode = document) => {
  const x = root.querySelector(s);
  if (!x) throw new Error('Нет элемента ' + s);
  return x as E;
};

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, c => ESC[c]);
export class Raw { constructor(readonly s: string) {} toString() { return this.s; } }
export const raw = (s: string) => new Raw(s);
type V = unknown;
/** Шаблон разметки: всё, что подставляется, экранируется (кроме вложенных html``). */
export function html(strings: TemplateStringsArray, ...vals: V[]): Raw {
  let out = strings[0];
  vals.forEach((v, i) => {
    if (Array.isArray(v)) out += v.map(x => (x instanceof Raw ? x.s : esc(x))).join('');
    else if (v instanceof Raw) out += v.s;
    else if (v === false || v == null) out += '';
    else out += esc(v);
    out += strings[i + 1];
  });
  return raw(out);
}
export const setHtml = (node: Element | null, h: Raw | string) => { if (node) node.innerHTML = String(h); };

export const money = (n: number | null | undefined) => (n == null ? '—' : Number(n).toLocaleString('ru-RU') + ' ₽');
export const plural = (n: number, a: string, b: string, c: string) => {
  const m10 = n % 10, m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? a : m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20) ? b : c;
};
export const toDate = (s: string | number) => new Date(typeof s === 'number' ? s : /T/.test(s) ? s : String(s).replace(' ', 'T') + 'Z');
export const when = (s: string | number) => toDate(s).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
export const hhmm = (s: string) => toDate(s).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
export const dayTitle = (s: string) => toDate(s).toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric', month: 'long' });
export const debounce = <A extends unknown[]>(fn: (...a: A) => void, ms: number) => {
  let t: ReturnType<typeof setTimeout> | undefined;
  return (...a: A) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
};
export const digits = (s: unknown) => String(s ?? '').replace(/\D/g, '');

/** Хранилище на время вкладки (фильтры, черновики) */
export const sstore = {
  get<T>(k: string, d: T): T { try { const v = sessionStorage.getItem(k); return v == null ? d : (JSON.parse(v) as T); } catch { return d; } },
  set(k: string, v: unknown) { try { sessionStorage.setItem(k, JSON.stringify(v)); } catch { /* приватный режим */ } },
};
/** То, что должно пережить закрытие приложения: накопитель сканера, список этикеток, настройки печати */
export const lstore = {
  get<T>(k: string, d: T): T { try { const v = localStorage.getItem(k); return v == null ? d : (JSON.parse(v) as T); } catch { return d; } },
  set(k: string, v: unknown) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* приватный режим */ } },
};

let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function toast(msg: string, type: '' | 'error' = '') {
  const t = $('#toast');
  if (!t) return;
  t.textContent = msg;
  t.className = `toast show ${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = 'toast'), type === 'error' ? 5000 : 2500);
}

let audio: AudioContext | null = null;
/** Звук и вибрация сканера: высокий — найдено, два низких — ошибка */
export function beep(ok = true) {
  try {
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    audio = audio || new AC();
    const tones: [number, number][] = ok ? [[1046, 0]] : [[330, 0], [262, 0.14]];
    for (const [f, d] of tones) {
      const o = audio.createOscillator(), g = audio.createGain();
      o.frequency.value = f; o.type = 'square'; g.gain.value = 0.06;
      o.connect(g).connect(audio.destination);
      o.start(audio.currentTime + d); o.stop(audio.currentTime + d + 0.09);
    }
  } catch { /* без звука */ }
  if (navigator.vibrate) navigator.vibrate(ok ? 40 : [80, 60, 80]);
}

export const spinner = () => html`<div class="spinner" role="status" aria-label="Загрузка"></div>`;

/** Чипы-переключатели: отметить нажатый и сообщить значение */
export function bindChips(id: string, onPick: (v: string) => void) {
  $$(`#${id} [data-v]`).forEach(b => b.addEventListener('click', () => {
    $$(`#${id} [data-v]`).forEach(x => x.setAttribute('aria-pressed', String(x === b)));
    onPick(b.dataset.v || '');
  }));
}

export function hue(s: unknown) { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) % 360; return `hsl(${h} 62% 52%)`; }
