// Общее для экранов: текущий сотрудник, справочники, кусочки разметки, очистка при уходе с экрана.
import { $, $$, html, hue, lstore, money, raw, setHtml, type Raw } from './lib/dom.js';
import { MEDIA, OWNERS, SOURCES, compareBoxes, ownerOf, type Role } from '../shared/codes.js';
import { BOX_KINDS, MAIN_BOXES, boxKindsOf, boxesOf, type BoxKind } from '../shared/catalog.js';
import * as cat from './lib/catalog.js';

export interface Me {
  login: string; name: string; role: Role; role_name: string; discogs: boolean;
  sources: Record<string, string>; owners: Record<string, string>; roles: Record<string, string>; version: string; tz: string;
}
export const S: { me: Me | null; cleanup: (() => void) | null; offline: boolean } = { me: null, cleanup: null, offline: false };
export const isOwnerRole = () => S.me?.role === 'owner';
/** Продавец: только каталог и продажа через сканер — без правок, прихода, ревизии и отчётов. */
export const isCashier = () => S.me?.role === 'cashier';

export const view = () => $('#view')!;
export const SRC = () => S.me?.sources || SOURCES;
export const srcName = (k: string | null | undefined) => (SRC() as Record<string, string>)[k || 'shop'] || SRC().shop;
export const OWN = () => S.me?.owners || OWNERS;
export const ownName = (id: string) => (OWN() as Record<string, string>)[ownerOf(id)];
export const GRADES = ['M', 'NM', 'VG+', 'VG', 'G+', 'G', 'F'];
export const MEDIA_OPTS: readonly string[] = MEDIA;

// корневые экраны вкладок: на остальных в навигационной панели — «назад»
const ROOTS = new Set(['', '#', '#/', '#/orders', '#/scan', '#/more']);
/** Навигационная панель (как в iOS): маленький заголовок появляется, когда большой уехал вверх; справа — действие экрана. */
export function setTitle(t: string, tab: string, action: Raw | '' = '') {
  $('#title')!.textContent = t || '';
  document.title = t ? `${t} · Канавка` : 'Канавка · склад';
  $$('#tabs a').forEach(a => (a.dataset.tab === tab ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
  $('#nav-back')?.classList.toggle('hidden', ROOTS.has(location.hash));
  const act = $('#nav-act');
  if (act) setHtml(act, action || html``);
}

/** Обложка: картинка Discogs или цветной квадрат. Битая картинка заменяется квадратом (обработчик в main.ts). */
export function cover(r: { cover?: string | null; thumb?: string | null; artist?: string }, lg = false): Raw {
  const src = lg ? r.cover || r.thumb : r.thumb || r.cover;
  return src
    ? html`<div class="cover${lg ? ' lg' : ''}"><img src="${src}" alt="" loading="lazy" referrerpolicy="no-referrer"></div>`
    : html`<div class="cover empty${lg ? ' lg' : ''}" style="--hue:${hue(r.artist)}" aria-hidden="true"></div>`;
}
export function sticker(r: { qty: number; price: number | null }, lg = false): Raw {
  if (!r.qty) return html`<span class="sticker none${lg ? ' lg' : ''}">нет</span>`;
  return html`<span class="sticker${lg ? ' lg' : ''}">${money(r.price)}<small>${r.qty} шт.</small></span>`;
}
export function recordItem(r: { id: string; artist: string; album: string; year: number | null; label: string; genre: string; box: string; qty: number; price: number | null; archived: boolean; cover?: string | null; thumb?: string | null }, extra?: Raw): Raw {
  const meta = [r.archived && 'в архиве', r.year, r.label || r.genre, !extra && r.box && boxName(r.box), r.id].filter(Boolean).join(', ');   // ящик в выпадающем списке — в строке не повторяем
  return html`<li><a class="item${r.qty ? '' : ' out'}" href="#/r/${encodeURIComponent(r.id)}">
    ${cover(r)}
    <div class="t"><div class="artist">${r.artist}</div><div class="album">${r.album}</div><div class="meta">${meta}</div></div>
    ${sticker(r)}
  </a>${extra || ''}</li>`;
}
export const receiptLink = (key: string | null | undefined) => (key ? html`<a class="rc-link" href="#/receipt/${key}">чек</a>` : '');
export const srcChips = (id: string, cur: string) =>
  html`<div class="chips" id="${id}" role="group" aria-label="Где продали">${Object.entries(SRC()).map(([k, v]) => html`<button type="button" class="chip" data-v="${k}" aria-pressed="${k === cur}">${v}</button>`)}</div>`;
/** У ящика одно название: «Рок, нижняя полка», «Витрина»; ящик с номером без названия — «Ящик 12».
 *  (Названия из прежней версии, заданные отдельно от номера, показываются вместо номера.) */
export const boxName = (b: string) => {
  const n = cat.boxNames().get(b);
  return n || (/^\d+$/.test(b) ? 'Ящик ' + b : b);
};
/** Все ящики: из карточек и заведённые вручную (в том числе пустые), с типом. */
export function allBoxes() {
  const recs = cat.all();
  const by = new Map(boxesOf(recs).map(b => [b.box, { ...b, name: '' }]));
  for (const [box, name] of cat.boxNames()) by.set(box, { ...(by.get(box) || { box, titles: 0, copies: 0 }), name });
  const kinds = boxKindsOf(recs, cat.boxKindsSet());
  return [...by.values()].map(b => ({ ...b, kind: kinds.get(b.box) || 'foreign' as BoxKind })).sort((a, b) => compareBoxes(a.box, b.box));
}
/** Тип ящика: Мелодия, Зарубежные или Оценка (Оценка — на сайт не попадает). */
export const boxKind = (b: string): BoxKind | null => (b ? allBoxes().find(x => x.box === b)?.kind || null : null);
/** Последний выбранный ящик при приходе: при разборе ящика не выбирать его каждый раз. */
export const lastBox = () => lstore.get<string>('last-box', '');
export const rememberBox = (b: string) => lstore.set('last-box', b);

/** Выпадающий список ящиков: три ящика магазина; старые (до перехода на три) — отдельной группой. Значение — readBox(form). */
export function boxSelect(current: string): Raw {
  const old = allBoxes().filter(b => !MAIN_BOXES.includes(b.box));
  const known = !current || MAIN_BOXES.includes(current) || old.some(b => b.box === current);
  return html`<label class="field"><span>Ящик</span><select class="input" name="box" data-box-select>
      <option value="">Без ящика</option>
      ${MAIN_BOXES.map(b => html`<option value="${b}" ${b === current ? 'selected' : ''}>${b === BOX_KINDS.appraisal ? 'Оценка — не на сайте' : b}</option>`)}
      ${old.length ? html`<optgroup label="Старые ящики">${old.map(b => html`<option value="${b.box}" ${b.box === current ? 'selected' : ''}>${boxName(b.box)}</option>`)}</optgroup>` : ''}
      ${known ? '' : html`<option value="${current}" selected>${boxName(current)}</option>`}
    </select></label>`;
}
export function bindBoxSelect(root: ParentNode) {
  const sel = root.querySelector<HTMLSelectElement>('[data-box-select]');
  const nw = root.querySelector<HTMLElement>('[data-box-new]');
  if (!sel || !nw) return;
  const upd = () => { nw.classList.toggle('hidden', sel.value !== '__new'); if (sel.value === '__new') nw.querySelector('input')?.focus(); };
  sel.addEventListener('change', upd); upd();
}
export function readBox(f: FormData): string {
  const v = String(f.get('box') || '');
  return (v === '__new' ? String(f.get('box_new') || '') : v).trim();
}

export function addToLabels(ids: string[]) {
  const list = lstore.get<string[]>('labels', []);
  for (const id of ids) if (!list.includes(id)) list.push(id);
  lstore.set('labels', list);
}
export const offlineNote = () => html`<div class="panel warn small">Нет связи с сервером. Каталог и поиск работают по сохранённой копии; продажи, приход и отчёты — когда связь вернётся.</div>`;

/** Переключатель в стиле iOS: один вариант из нескольких. Повторное нажатие снимает выбор (если allowEmpty). */
export function segmented(id: string, label: string, options: readonly string[], value: string, short: Record<string, string> = {}): Raw {
  const i = options.indexOf(value);
  const req = label.endsWith(' *');
  const text = req ? label.slice(0, -2) : label;
  return html`<div class="field"><span id="${id}-l">${text}${req ? html`<span class="bad" aria-hidden="true"> *</span>` : ''}</span>
    <div class="seg" id="${id}" role="radiogroup" aria-labelledby="${id}-l" style="--n:${options.length};--i:${Math.max(0, i)}" data-empty="${i < 0}">
      <span class="seg-thumb" aria-hidden="true"></span>
      ${options.map(o => html`<button type="button" role="radio" aria-checked="${o === value}" data-v="${o}" ${short[o] ? raw(`aria-label="${o}"`) : ''}>${short[o] || o}</button>`)}
    </div></div>`;
}
export function bindSegmented(root: ParentNode, id: string, onChange: (v: string) => void, allowEmpty = true) {
  const seg = root.querySelector<HTMLElement>('#' + id);
  if (!seg) return;
  const btns = [...seg.querySelectorAll<HTMLButtonElement>('button[data-v]')];
  btns.forEach((b, i) => b.addEventListener('click', () => {
    const was = b.getAttribute('aria-checked') === 'true';
    const on = !(was && allowEmpty);
    btns.forEach(x => x.setAttribute('aria-checked', String(on && x === b)));
    seg.style.setProperty('--i', String(i));
    seg.dataset.empty = String(!on);
    onChange(on ? b.dataset.v! : '');
  }));
}
/** «NM/VG+» → ['NM', 'VG+']; нестандартное значение — как есть в первой части. */
export function splitGrades(c: string): [string, string] {
  const [a = '', b = ''] = String(c || '').split('/').map(x => x.trim());
  return [a, b];
}
/** Выставить значение переключателя из кода (например, формат из Discogs). */
export function setSegmented(root: ParentNode, id: string, value: string) {
  const seg = root.querySelector<HTMLElement>('#' + id);
  if (!seg) return;
  const btns = [...seg.querySelectorAll<HTMLButtonElement>('button[data-v]')];
  const i = btns.findIndex(b => b.dataset.v === value);
  btns.forEach((b, j) => b.setAttribute('aria-checked', String(j === i)));
  if (i >= 0) seg.style.setProperty('--i', String(i));
  seg.dataset.empty = String(i < 0);
}
/** Ящик — последнее поле перед «Добавить»: мигает, чтобы не забыть проверить, пока его не тронули. */
export function bindBoxRemind(root: ParentNode) {
  const w = root.querySelector<HTMLElement>('.box-pick.remind');
  if (!w) return;
  const stop = () => w.classList.remove('remind');
  w.querySelectorAll('select, input').forEach(x => { x.addEventListener('focus', stop); x.addEventListener('change', stop); });
}
