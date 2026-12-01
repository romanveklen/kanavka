// Каталог: поиск и фильтры по копии каталога на телефоне — мгновенно и без сети.
import { $, $$, bindChips, debounce, html, plural, setHtml, sstore, toast } from '../lib/dom.js';
import { api, newOpId } from '../lib/api.js';
import * as cat from '../lib/catalog.js';
import { boxesOf, searchCatalog, type CatalogQuery } from '../../shared/catalog.js';
import { OWN, S, allBoxes, boxName, isCashier, isOwnerRole, recordItem, setTitle, view } from '../state.js';

export async function viewCatalog() {
  setTitle('Каталог', 'catalog');
  const st: CatalogQuery & { np?: boolean } = { q: '', stock: 'in', box: '', discogs: '', owner: '', ...sstore.get('catalog', {}) };
  const bx = boxesOf(cat.all());
  setHtml(view(), html`<div class="stack">
    <div class="lt-row"><h1>Каталог</h1>${isCashier() ? '' : html`<a class="nav-btn" id="add-rec" href="#/new" aria-label="Добавить пластинку"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></a>`}</div>
    <label class="search"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></svg>
      <input class="input" id="q" type="search" placeholder="Исполнитель, альбом, код или штрихкод" value="${st.q}" autocomplete="off" aria-label="Поиск"></label>
    <div class="chips" id="f-stock">
      ${[['in', 'В наличии'], ['out', 'Нет в наличии'], ['all', 'Все'], ['archived', 'Архив']].map(([v, l]) => html`<button class="chip" data-v="${v}" aria-pressed="${st.stock === v}">${l}</button>`)}
      <button class="chip" id="f-dg" aria-pressed="${st.discogs === 'none'}">Без Discogs</button>
      <button class="chip" id="f-np" aria-pressed="${!!st.np}">Без цены</button>
    </div>
    <div class="chips" id="f-own"><button class="chip" data-v="" aria-pressed="${!st.owner}">Все</button>
      ${Object.entries(OWN()).map(([k, v]) => html`<button class="chip" data-v="${k}" aria-pressed="${st.owner === k}">${v}</button>`)}</div>
    ${bx.length ? html`<div class="chips" id="f-box"><button class="chip" data-v="" aria-pressed="${!st.box}">Все ящики</button>
      ${bx.map(b => html`<button class="chip" data-v="${b.box}" aria-pressed="${st.box === b.box}">${boxName(b.box)}</button>`)}</div>` : ''}
    <div class="muted small" id="count"></div>
    <div class="panel flush"><ul class="list" id="list"></ul></div>
    <button class="btn block hidden" id="more">Показать ещё</button>
  </div>`);
  let shown = 60;
  const load = () => {
    sstore.set('catalog', st);
    const list = $('#list');
    if (!list) return;
    const data = searchCatalog(cat.all(), { ...st, price: st.np ? 'none' : '', limit: shown, offset: 0 });
    // у каждой пластинки — выпадающий список ящиков: переложить, не открывая карточку
    const boxes = allBoxes();
    const sel = (r: cat.Rec) => r.archived || isCashier() ? undefined : html`<select class="box-sel" data-id="${r.id}" aria-label="Ящик для ${r.id}">
      <option value="" ${!r.box ? 'selected' : ''}>Без ящика</option>
      ${boxes.map(b => html`<option value="${b.box}" ${b.box === r.box ? 'selected' : ''}>${boxName(b.box)}</option>`)}
      ${r.box && !boxes.some(b => b.box === r.box) ? html`<option value="${r.box}" selected>${boxName(r.box)}</option>` : ''}
    </select>`;
    setHtml(list, html`${data.items.map(r => recordItem(r, sel(r as cat.Rec)))}`);
    $$<HTMLSelectElement>('.box-sel', list).forEach(s => s.addEventListener('change', async () => {
      const id = s.dataset.id!, box = s.value;
      s.disabled = true;
      try {
        const res = await api<cat.Rec>('/records/' + encodeURIComponent(id), { method: 'PATCH', body: { box }, opId: newOpId() });
        toast(`${id}: ${box ? boxName(box) : 'без ящика'}`);
        cat.put(res);
      } catch (e) { toast((e as Error).message, 'error'); s.disabled = false; load(); }
    }));
    $('#count')!.textContent = data.total ? `${data.total} ${plural(data.total, 'позиция', 'позиции', 'позиций')}, ${data.copies} шт.` : '';
    $('#more')!.classList.toggle('hidden', shown >= data.total);
    if (!data.total) {
      const emptyDb = cat.size() === 0;
      setHtml(list, emptyDb
        ? (cat.ready() || !S.offline
          ? html`<li class="empty-state"><h2>Каталог пуст</h2><p>Загрузите таблицу с пластинками из Excel, лист «БД».</p>${isOwnerRole() ? html`<a class="btn primary" href="#/import">Импортировать из Excel</a>` : ''}</li>`
          : html`<li class="empty-state"><h2>Каталог ещё не загружен</h2><p>Нужна связь с сервером хотя бы один раз.</p></li>`)
        : html`<li class="empty-state"><h2>Ничего не нашлось</h2><p>Попробуйте другой запрос или снимите фильтры.</p></li>`);
    }
  };
  const reset = () => { shown = 60; load(); };
  $('#q')!.addEventListener('input', debounce((e: Event) => { st.q = (e.target as HTMLInputElement).value; reset(); }, 120));
  $$('#f-stock [data-v]').forEach(b => b.addEventListener('click', () => {
    st.stock = b.dataset.v; $$('#f-stock [data-v]').forEach(x => x.setAttribute('aria-pressed', String(x === b))); reset();
  }));
  $('#f-np')!.addEventListener('click', e => { st.np = !st.np; (e.currentTarget as HTMLElement).setAttribute('aria-pressed', String(st.np)); reset(); });
  $('#f-dg')!.addEventListener('click', e => { st.discogs = st.discogs ? '' : 'none'; (e.currentTarget as HTMLElement).setAttribute('aria-pressed', String(!!st.discogs)); reset(); });
  bindChips('f-box', v => { st.box = v; reset(); });
  bindChips('f-own', v => { st.owner = v; reset(); });
  $('#more')!.addEventListener('click', () => { shown += 60; load(); });
  load();
  const off = cat.onChange(load);    // пришли изменения с сервера — список обновится сам
  S.cleanup = () => off();
}
